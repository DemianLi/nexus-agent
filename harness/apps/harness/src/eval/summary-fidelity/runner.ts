/**
 * 交接保真度評估的跑者。
 *
 * 一個變體跑兩步：
 *
 * 1. **強制摘要**。每一段對話接到訊息串後面，叫一次出貨的摘要器（`createSummarizer`，prompt、切點、重試都是它自己的），
 *    門檻調小到這一段一定越過。主模型那一格用罐頭回覆頂替，不打模型；打模型的只有摘要器：每段兩次（索引條目一次、
 *    現況一次；條目不成立或現況超過上限時各多叫一次）。摘要後這份請求仍到門檻時，摘要器照出貨設定（`compactionRetries` 1）
 *    換成不留尾巴再摘一次。
 * 2. **問題目**。摘要器交下去的那一串（摘要加逐字留下的尾巴）後面接一題，不帶讀回工具時一題一次模型呼叫（帶的時候見下面那段），答案交給 `../scorers.ts` 的
 *    `scoreMentions`。
 *
 * 門檻與保留量照出貨在預設模型上的實際比例（保留量封在 token 門檻的兩成），絕對值縮小：題庫要的是「事實被摘掉」，不是把窗口塞滿。
 * 只留 token 門檻，出貨的 60 則訊息數門檻不設。
 *
 * **帶讀回工具的量法**（`answerStep`）：每一段對話先寫進日誌，摘要的前言
 * 指向 `history_read`／`history_search`，問題目那一步變成工具迴圈，模型叫工具就從日誌讀回被摘掉的原文。系統提示與題目不變，
 * 所以量到的是模型拿到讀回前言和兩個工具的定義之後，會不會自己去讀。
 *
 * **成對的量法**（`paired`）：同一份摘要、同一題問兩次，一次不帶工具、
 * 一次帶。兩次的訊息逐則相同，差別只有請求上有沒有工具定義；不帶工具那一次的前言仍然指向讀回工具（摘要只生一次）。
 *
 * **探針量法**（`probe`，見 [`probe.ts`](./probe.ts)）：不問題目，第二次起每次摘要之後送一對探針量前綴快取命中。
 * 摘要一律走重播形狀，舊索引才會先隨摘要呼叫進到端點的快取。
 */

import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import {
  createSummarizer,
  DEFAULT_SUMMARIZATION,
  noteSentRequest,
  parseSummaryHead,
  SessionLog,
  summaryBodyOf,
  TokenAnchorBook,
  toLoggedMessage,
} from '@nexus/core';
import type { StreamRetryOptions } from '@nexus/core';
import type { NexusTool, ToolExec } from '@nexus/tools';
import { createHistoryReadTool, createHistorySearchTool } from '../../history-recall-tools.js';
import { scoreMentions } from '../scorers.js';
import type { FidelityQuestion, FidelityVariant } from './dataset.js';
import { PROBE_PROMPT, probePair, recordSummaryCalls } from './probe.js';
import type { ProbeSend, SummaryCallReading, SummaryProbe } from './probe.js';

/** 評估用的摘要門檻（token）。每一段對話都要比它長，由 `summary-fidelity.test.ts` 釘住。 */
export const FIDELITY_TRIGGER_TOKENS = 8_000;
/** 摘要之後逐字留下的量（token）：門檻的兩成，等於出貨在預設模型上的封頂比例。 */
export const FIDELITY_RETAIN_TOKENS = 1_600;

/**
 * 問題目時的系統提示。最後一句只說「找不到就說不知道」，不說去哪裡找：帶讀回工具時，摘要前言要模型缺細節就去讀回，
 * 這裡不能先叫它看對話裡沒有就放棄。
 */
const ANSWER_SYSTEM_PROMPT =
  'You are an assistant continuing an ongoing conversation. Answer the next question from this conversation. ' +
  'Reply in the language of the question, in one short sentence. If you cannot find the answer, say you do not know.';

/** 帶讀回工具答一題最多送幾次請求。到了這個數還在叫工具，最後那一則的文字就是答案，它的工具呼叫不執行、不算進 `recallCalls`。 */
export const FIDELITY_RECALL_MAX_REQUESTS = 4;

/** 主模型那一格的罐頭回覆。 */
const CANNED_REPLY = 'Understood.';

/** 這次評估用到的模型。 */
export interface FidelityModels {
  /** 交給摘要器的那顆：摘要器讀它的 `profile`、叫它的 `invoke`。 */
  readonly summaryModel: unknown;
  /** 問一題，回答案的文字。 */
  ask(messages: readonly BaseMessage[]): Promise<string>;
  /** 摘要器那一次呼叫的重試政策。省略就不重試。 */
  readonly retry?: StreamRetryOptions;
  /**
   * 生摘要的請求形狀。`template`（預設）把要摘的那段攤成一個字串；
   * `replay` 照 `history-source: log` 的出貨路徑：系統訊息、原訊息到切點為止、最後接摘要指令。這裡沒有日誌推導，
   * 「送出去的那一串」就用摘要器手上的有效訊息串頂替；主模型那一格是罐頭，沒有主請求送出去，所以光靠這個形狀只量保真度；前綴快取由 `probe` 量。
   */
  readonly summaryCall?: 'template' | 'replay';
  /**
   * 帶讀回工具答題。給了就不叫 `ask`（型別上仍要給）：每次呼叫送一次請求，帶上 `tools`（`history_read`／`history_search`）的定義、回模型的那一則；有工具呼叫就由跑者執行、
   * 接回去再送，一題最多 {@link FIDELITY_RECALL_MAX_REQUESTS} 次請求。
   */
  answerStep?(messages: readonly BaseMessage[], tools: readonly NexusTool[]): Promise<AIMessage>;
  /**
   * 成對：每一題在帶工具那一次之前，先用 `ask` 不帶工具問一次，結果記在 {@link FidelityQuestionResult.withoutTools}。
   * 沒給 `answerStep` 時不起作用。
   */
  readonly paired?: boolean;
  /**
   * 給了就是探針量法：不叫 `ask`／`answerStep`（型別上仍要給 `ask`），摘要走重播形狀（`summaryCall` 不看）。
   * `sample` 是第幾輪（從 0 起），用來讓每一對的對照字元不重複。
   */
  readonly probe?: { readonly send: ProbeSend; readonly sample: number };
}

/** 一題的結果。 */
export interface FidelityQuestionResult {
  readonly questionId: string;
  readonly kind: FidelityQuestion['kind'];
  /** 這個事實經過幾次摘要。 */
  readonly summariesCrossed: number;
  /** `scoreMentions` 的分數，0 到 1。比對不看空白與連字號的寫法（見 `squash`）。 */
  readonly score: number;
  /** 答案裡出現了被推翻的舊結論。題目沒列 `stale` 時恆為假。 */
  readonly staleHit: boolean;
  /** 該提到的字串是否全都在最後那則摘要裡（比對不看空白與連字號的寫法）。答錯時用它分辨是摘要丟了，還是摘要有、模型沒答出來。 */
  readonly inSummary: boolean;
  /** 該提到的字串有任何一個出現在逐字留下的尾巴裡：這題量不到摘要，不進平均。 */
  readonly leaked: boolean;
  readonly answer: string;
  /** 這一題送了幾次答題請求，不含傳輸重試。不帶讀回工具時恆為 1。 */
  readonly requests: number;
  /** 跑者執行了幾次工具呼叫（名字不認得的也算；到上限那一則回覆裡的呼叫不執行、不算）。不帶讀回工具時恆為 0。 */
  readonly recallCalls: number;
  /** 成對時不帶工具那一次的結果；不成對時沒有這一格。 */
  readonly withoutTools?: {
    readonly answer: string;
    readonly score: number;
    readonly staleHit: boolean;
  };
}

/** 一個變體跑一次的結果。 */
export interface FidelityVariantResult {
  readonly variantId: FidelityVariant['id'];
  readonly title: string;
  /** 每一段：摘要器那一步花了幾毫秒（含它自己的重試與重摘）、摘要幾個字元、摘要之後逐字留下幾則訊息。 */
  readonly summaries: readonly {
    readonly summarizeMs: number;
    readonly summaryChars: number;
    readonly retainedMessages: number;
    /** 這一段新加的條目是不是只剩指標；摘要沒有索引時是 `undefined`。 */
    readonly newEntryPointerOnly: boolean | undefined;
    /** 探針量法才有：這一段摘要裡每一次有回覆的模型呼叫，照順序；拋錯的嘗試不記。 */
    readonly calls?: readonly SummaryCallReading[];
  }[];
  /** 探針量法才有：第二次起每次摘要之後一對。 */
  readonly probes?: readonly SummaryProbe[];
  readonly questions: readonly FidelityQuestionResult[];
  /** 沒洩漏的題目的平均分；全洩漏或沒問題目（探針量法）時是 `undefined`。 */
  readonly score: number | undefined;
  /** 成對時，同一批題目不帶工具那一次的平均分；不成對或全洩漏時是 `undefined`。 */
  readonly scoreWithoutTools: number | undefined;
  /** 過時命中的題數。 */
  readonly staleHits: number;
}

/** 摘要沒有照預期發生：這一輪量不到東西，不是零分。 */
export class SummaryDidNotHappenError extends Error {
  constructor(variantId: string, segment: number, detail: string) {
    super(`變體 ${variantId} 第 ${segment + 1} 段沒有剛好生出一則摘要：${detail}`);
    this.name = 'SummaryDidNotHappenError';
  }
}

function textOf(message: BaseMessage): string {
  return typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
}

/**
 * 比對前拿掉所有空白，U+2010 到 U+2015 的連字號與破折號、U+2212 減號換成 `-`。模型寫的字裡空白與連字號的寫法不固定
 * （「4月23日」與「4 月 23 日」、`INC-20417` 與用不斷行連字號的同一串），那不是摘要丟了東西。
 */
function squash(text: string): string {
  return text.replace(/\s+/g, '').replace(/[\u2010-\u2015\u2212]/g, '-');
}

function isSummary(message: BaseMessage): boolean {
  return (
    (message.additional_kwargs as { lc_source?: unknown } | undefined)?.lc_source ===
    'summarization'
  );
}

/**
 * 用出貨的事件種類與欄位把一則訊息寫進日誌，讀回工具才推得回原文。只認題庫用到的三種訊息：工具結果一律記成功，
 * 其餘非 AI 的訊息都記成使用者開的一輪；輪尾的 `turn/end` 由呼叫端補。
 */
function logMessage(log: SessionLog, message: BaseMessage): void {
  if (message instanceof ToolMessage) {
    log.append('tool/result', {
      callId: message.tool_call_id,
      isError: false,
      message: toLoggedMessage(message),
    });
  } else if (AIMessage.isInstance(message)) {
    log.append('assistant/message', { message: toLoggedMessage(message) });
    for (const call of message.tool_calls ?? []) {
      log.append('tool/call', {
        callId: call.id ?? '',
        name: call.name,
        arguments: JSON.stringify(call.args),
      });
    }
  } else {
    log.append('turn/start', { kind: 'message', text: textOf(message) });
  }
}

/** 摘要之後的下一個主請求：系統提示、摘要器交下去的那一串、罐頭回覆、使用者的下一句。 */
function followUp(seen: readonly BaseMessage[], prompt: string): BaseMessage[] {
  return [
    new SystemMessage(ANSWER_SYSTEM_PROMPT),
    ...seen,
    new AIMessage(CANNED_REPLY),
    new HumanMessage(prompt),
  ];
}

/** 帶讀回工具答一題：模型叫工具就執行、接回去再問，直到它不叫或請求數用完。 */
async function answerWithRecall(
  step: NonNullable<FidelityModels['answerStep']>,
  tools: readonly NexusTool[],
  messages: readonly BaseMessage[],
): Promise<{ answer: string; requests: number; recallCalls: number }> {
  const thread = [...messages];
  let recallCalls = 0;
  for (let requests = 1; ; requests += 1) {
    const reply = await step(thread, tools);
    const calls = reply.tool_calls ?? [];
    if (calls.length === 0 || requests === FIDELITY_RECALL_MAX_REQUESTS) {
      return { answer: reply.text, requests, recallCalls };
    }
    thread.push(reply);
    for (const call of calls) {
      recallCalls += 1;
      const tool = tools.find((each) => each.name === call.name);
      const result =
        tool === undefined
          ? { content: `Unknown tool ${call.name}.` }
          : await tool.execute(call.args, { agent: { kind: 'root' } } as unknown as ToolExec);
      thread.push(
        new ToolMessage({
          content:
            typeof result.content === 'string' ? result.content : JSON.stringify(result.content),
          tool_call_id: call.id ?? '',
          name: call.name,
        }),
      );
    }
  }
}

/**
 * 跑一個變體一次。
 *
 * @param variant - 變體。
 * @param models - 摘要模型與答題模型。
 * @returns 每一題的結果與這個變體的平均分。
 * @throws {SummaryDidNotHappenError} 任何一段沒有剛好生出一則摘要（門檻沒到、摘要模型失敗或摘要被拒收）。答題模型
 *   （`models.ask`／`models.answerStep`）與讀回工具的錯誤原樣拋。
 */
export async function runFidelityVariant(
  variant: FidelityVariant,
  models: FidelityModels,
): Promise<FidelityVariantResult> {
  const log = new SessionLog(`summary-fidelity-${variant.id}`);
  const { probe } = models;
  const replay = probe !== undefined || models.summaryCall === 'replay';
  const summaryCalls: SummaryCallReading[] = [];
  const summaryModel =
    probe === undefined
      ? models.summaryModel
      : recordSummaryCalls(models.summaryModel, summaryCalls);
  const probes: SummaryProbe[] = [];
  let previousIndexText = '';
  const recallTools =
    models.answerStep === undefined
      ? undefined
      : [
          createHistoryReadTool(() => ({ kind: 'ok', address: { kind: 'root' }, log })),
          createHistorySearchTool(() => ({ kind: 'ok', address: { kind: 'root' }, log })),
        ];
  const systemMessage = new SystemMessage(ANSWER_SYSTEM_PROMPT);
  // 摘要器這一步看到的有效訊息串：第一段是整串 state，之後是「上一次交下去的那一串、罐頭回覆、新的一段」。
  let effective: BaseMessage[] = [];
  const middleware = createSummarizer(
    // 歷史檔寫進空的替身，不落盤。
    { readFile: async () => null, write: async (path: string) => ({ path }) } as never,
    {
      ...DEFAULT_SUMMARIZATION,
      trigger: [{ type: 'tokens', value: FIDELITY_TRIGGER_TOKENS }],
      retainRatio: undefined,
      retainTokens: FIDELITY_RETAIN_TOKENS,
    },
    new TokenAnchorBook(),
    { forCall: () => ({ kind: 'ok', address: { kind: 'root' }, log }) },
    // 工具結果修剪關掉：它會在摘要之前先動到訊息，這裡只量摘要。
    false,
    undefined,
    undefined,
    undefined,
    models.retry,
    undefined,
    replay ? () => effective : undefined,
    // 原文讀得回來：前言指向讀回工具、不寫歷史檔。
    recallTools !== undefined,
  );
  // 兩格都要給：摘要器靠它們認出是同一條對話的呼叫，下一段才會接著上一次的切點摘，而不是從原文重摘。
  const runtime = {
    configurable: {
      thread_id: `summary-fidelity-${variant.id}`,
      checkpoint_ns: 'model_request:summary-fidelity',
    },
  };
  const summaryCount = () =>
    log.events.filter((event) => event.type === 'compaction/summary').length;

  const state: BaseMessage[] = [];
  let seen: readonly BaseMessage[] = [];
  const summaries: FidelityVariantResult['summaries'][number][] = [];
  for (const [index, segment] of variant.segments.entries()) {
    state.push(...segment);
    effective = [...effective, ...segment];
    if (recallTools !== undefined) for (const message of segment) logMessage(log, message);
    if (replay) noteSentRequest(log, [[systemMessage]], {});
    const before = summaryCount();
    const startedAt = performance.now();
    await middleware.wrapModelCall?.(
      {
        messages: [...state],
        state: { messages: [...state] },
        runtime,
        model: summaryModel,
        systemMessage,
        tools: [],
      } as never,
      ((request: { messages: readonly BaseMessage[] }) => {
        seen = request.messages;
        return new AIMessage(CANNED_REPLY);
      }) as never,
    );
    const summarizeMs = Math.round(performance.now() - startedAt);
    const summary = seen.find(isSummary);
    if (summaryCount() !== before + 1 || summary === undefined) {
      throw new SummaryDidNotHappenError(
        variant.id,
        index,
        `日誌多了 ${summaryCount() - before} 顆 compaction/summary，交下去 ${seen.length} 則`,
      );
    }
    const head = parseSummaryHead(summaryBodyOf(summary));
    summaries.push({
      summarizeMs,
      summaryChars: textOf(summary).length,
      retainedMessages: seen.length - 1,
      newEntryPointerOnly: head.lastEntryPointerOnly,
      ...(probe !== undefined && { calls: summaryCalls.splice(0) }),
    });
    if (probe !== undefined && index > 0) {
      probes.push(
        await probePair(probe.send, followUp(seen, PROBE_PROMPT), {
          summary: index + 1,
          pair: probe.sample * (variant.segments.length - 1) + index - 1,
          previousIndexText,
        }),
      );
    }
    previousIndexText = head.indexText;
    const canned = new AIMessage(CANNED_REPLY);
    state.push(canned);
    effective = [...seen, canned];
    if (recallTools !== undefined) {
      logMessage(log, canned);
      log.append('turn/end', {});
    }
  }

  const summaryText = squash(seen.filter(isSummary).map(textOf).join('\n'));
  const tail = seen.filter((message) => !isSummary(message));
  const tailText = tail
    .map((message) =>
      message instanceof ToolMessage || !AIMessage.isInstance(message)
        ? textOf(message)
        : `${textOf(message)}\n${JSON.stringify(message.tool_calls ?? [])}`,
    )
    .join('\n');
  const squashedTail = squash(tailText);

  const questions: FidelityQuestionResult[] = [];
  for (const question of probe === undefined ? variant.questions : []) {
    const asked = followUp(seen, question.prompt);
    const graded = (answer: string) => ({
      answer,
      score:
        scoreMentions(
          {
            id: question.id,
            prompt: question.prompt,
            expected: { toolCalls: [], mentions: question.mentions.map(squash) },
          },
          { caseId: question.id, toolCalls: [], finalText: squash(answer) },
        ) ?? 0,
      staleHit: (question.stale ?? []).some((needle) => squash(answer).includes(squash(needle))),
    });
    const recall = models.answerStep !== undefined && recallTools !== undefined;
    const withoutTools = recall && models.paired === true ? await models.ask(asked) : undefined;
    const { answer, requests, recallCalls } =
      models.answerStep === undefined || recallTools === undefined
        ? { answer: await models.ask(asked), requests: 1, recallCalls: 0 }
        : await answerWithRecall(models.answerStep.bind(models), recallTools, asked);
    questions.push({
      questionId: question.id,
      kind: question.kind,
      summariesCrossed: variant.segments.length - question.segment,
      ...graded(answer),
      inSummary: question.mentions.every((needle) => summaryText.includes(squash(needle))),
      leaked: question.mentions.some((needle) => squashedTail.includes(squash(needle))),
      requests,
      recallCalls,
      ...(withoutTools !== undefined && { withoutTools: graded(withoutTools) }),
    });
  }

  const counted = questions.filter((result) => !result.leaked);
  const paired = counted.flatMap((result) =>
    result.withoutTools === undefined ? [] : [result.withoutTools.score],
  );
  return {
    variantId: variant.id,
    title: variant.title,
    summaries,
    questions,
    score:
      counted.length === 0
        ? undefined
        : counted.reduce((sum, result) => sum + result.score, 0) / counted.length,
    scoreWithoutTools:
      paired.length === 0
        ? undefined
        : paired.reduce((sum, score) => sum + score, 0) / paired.length,
    staleHits: questions.filter((result) => result.staleHit).length,
    ...(probe !== undefined && { probes }),
  };
}
