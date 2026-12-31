/**
 * 每輪結束後由旁路模型貼上**主題**與**答了沒**（[#3950](https://github.com/DemianLi/nexus-agent/issues/3950)）。設定見 `../settings/turn-label-llm.ts`，
 * 紀錄的形狀見 `./turn-label-events.ts`。
 *
 * ## 什麼時候跑
 *
 * 一題（root 的 `turn/start {kind:'message'}`）收尾時排一次：收尾是那一題最後一輪的 `turn/end` 或 `turn/failed`。
 * 停在核准點的那一輪不算收尾（`interrupt/raised` 之後同一題會以 `resume` 輪續跑）；被下一題拋下的停頓題不在線上貼，留給補標；重啟不算拋下，續跑收尾時照常貼。
 * `goal`、`agent-message`、`subagent-settled` 輪背後沒有人，不貼；它們的回覆也不算進任何一題的回答。子代理的日誌不接（只接 root）。
 *
 * **不拖慢主回覆**：分類在收尾之後才送；不佔主模型的請求名額（組裝端建模型時不給 `requestGate`），所以下一題的第一個字不用等它。
 * 同時在飛的分類請求數由全機名額（`./label-slots.ts`）管，排不到就等，等過 `timeoutMs` 就跳過、那一題留成未標記。
 *
 * ## 送什麼
 *
 * 一則 user 訊息，包成 JSON：使用中的主題（加上 `other`）、問題、回答。回答是最終回答：那一題最後一則有文字的 root 助手訊息
 * （只取文字區塊，去掉頭尾空白後還有字），停在核准點又續跑的整題只取最後那一則。`maxInputBytes` 只管問題加回答：超過時先替回答保留
 * 四分之一，問題拿剩下的，問題或回答用不完的給另一邊，兩個都從結尾截，並在 `turn/label-request` 記 `answerTruncated`、`questionTruncated`。
 * **不進主模型的上下文**：不開一輪、不寫任何會進模型的紀錄。
 *
 * 失敗了的回答（`turn/failed`，或 `turn/end` 帶 `aborted`、`blocked`、`interrupted`）與沒有正常收尾的題目（停在核准點時被下一題拋下、跑到一半時重啟）
 * 以空回答送：主題照問題判，答了沒交給模型（空的就是沒答）。
 * `max-tokens`、`max-turns` 收尾的照樣有回答，取最後一則有文字的。
 *
 * ## 寫什麼
 *
 * 送出前記 `turn/label-request`，成功後記 `turn/label`。兩顆都寫在一輪之外、標 `ignorable`。模型呼叫照 {@link TurnLabelLlmOptions.retry} 重試；
 * 最後仍失敗只講一聲，不另排重送，那一題留成未標記，可以補標。
 * 送之前與寫之前都查一次那一題要不要貼（`./turn-label-events.ts` 的 `needsLabel`），不要就不送、不寫，所以重跑（補標）是冪等的。
 *
 * ## 補貼（[#4657](https://github.com/DemianLi/nexus-agent/issues/4657)）
 *
 * 補貼的名單在按下的那一刻就定了（`./label-backfill-job.ts`），這裡照給的 `turnSeq` 一題一題做：
 *
 * - **新題先走**：同一份日誌裡一題排一格，新題收尾時把正在做的那一題中止（{@link TurnLabelAttachment.backfill}）；
 *   別的對話的新題在等名額時也一樣（`./label-slots.ts`）。中止的那一題排到新題後面重做，不算失敗。
 * - 排名額不設時限：讓路讓多久都等。送出之後的時限照 `timeoutMs`。
 *
 * ## 重貼
 *
 * 模型貼的 `other`、沒有人工更正、貼完之後清單新增或恢復過主題的題目，補標時再送一次，寫第二顆 `turn/label`。「答了沒」沿用原來的。
 * 重貼失敗不寫，下次補標還會送。
 *
 * 跟標題一樣：寫入延到微任務（訂閱者的回呼裡不能 `append`），在接上那一刻的 context 跑（`AsyncResource.bind`，不在任何一輪的 context 裡）。
 *
 * @module
 */

import { AsyncResource } from 'node:async_hooks';

import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import {
  foldTurn,
  initialTurnFold,
  isTurnCloser,
  nexusContent,
  retryModelCall,
  startsLogicalTurn,
  startsSegment,
} from '@nexus/core';
import type {
  SessionEvent,
  SessionLog,
  SessionTitleLlmMessage,
  SessionTitleModelIdentity,
  StreamRetryOptions,
} from '@nexus/core';
import { deadline } from '@nexus/timeout';
import {
  isActiveTopic,
  MAX_LABELS_PER_TURN,
  OTHER_TOPIC_ID,
  TURN_LABEL_STATUSES,
} from '@nexus/wire';
import type { TurnLabelStatus, TurnTopicList } from '@nexus/wire';

import type { TitleModel } from '../session-title-llm.js';
import { TURN_LABEL_LLM_PLUGIN_NAME } from '../settings/turn-label-llm.js';
import type { TurnLabelLlmConfig } from '../settings/turn-label-llm.js';
import { acquireLabelSlot, whenLiveWaits } from './label-slots.js';
import type { LabelSlot } from './label-slots.js';
import { readTurnTopics } from './topic-list.js';
import { effectiveTurnLabels, needsLabel, topicFields } from './turn-label-events.js';

/** 分類模型：只用 `invoke`，同標題。 */
export type LabelModel = TitleModel;

/** 一題問答：問題、回答、怎麼收尾的。 */
export interface LabelableTurn {
  /** 那一題的 `turn/start {kind:'message'}` 的 `seq`。 */
  readonly turnSeq: number;
  /** 那一顆 `turn/start` 的 `time`（epoch 毫秒），補標按它篩時間範圍。 */
  readonly time: number;
  readonly question: string;
  /** 回答的文字；失敗收尾與 `abandoned` 的是空字串。 */
  readonly answer: string;
  /** 讓這一題收尾的那一顆的 `seq`；停頓之後被拋下的題目是拋下它的那一顆。 */
  readonly closedAt: number;
  /** `closed`：正常收尾；`abandoned`：停在核准點時被下一題拋下，或跑到一半時重啟（只給補標）。 */
  readonly how: 'closed' | 'abandoned';
}

const FAILED_END_KINDS: ReadonlySet<string> = new Set(['aborted', 'blocked', 'interrupted']);

/**
 * 從一份 root 日誌讀出所有已收尾的題目，依 `turnSeq` 排。行為見檔頭「什麼時候跑」。
 *
 * @param events - root 日誌，依 `seq` 排好。
 */
export function labelableTurns(events: readonly SessionEvent[]): readonly LabelableTurn[] {
  const turns: LabelableTurn[] = [];
  let open:
    { seq: number; time: number; question: string; answer: string; paused: boolean } | undefined;
  // 這一輪是不是有人的那一題（message 或 resume）；其他種類的輪裡的回覆不算進回答。
  let human = false;
  const abandon = (at: number): void => {
    if (open !== undefined) {
      turns.push({
        turnSeq: open.seq,
        time: open.time,
        question: open.question,
        answer: '',
        closedAt: at,
        how: 'abandoned',
      });
    }
    open = undefined;
  };
  // 輪的開、收、跨生命週期問 `foldTurn`；這裡只按內容（`kind`、收尾的 `reason`）分派自己的記帳。
  let fold = initialTurnFold();
  for (const event of events) {
    fold = foldTurn(fold, event);
    const transition = fold.last;
    if (transition.kind === 'open') {
      const kind = (event.data as { readonly kind?: unknown }).kind;
      if (!startsLogicalTurn(event)) {
        human = open !== undefined;
        if (open !== undefined) open.paused = false;
      } else if (kind === 'message') {
        abandon(event.seq);
        open = {
          seq: event.seq,
          time: event.time,
          question: (event.data as { readonly text: string }).text,
          answer: '',
          paused: false,
        };
        human = true;
      } else {
        human = false;
      }
    } else if (transition.kind === 'close') {
      if (!human || open === undefined) continue;
      human = false;
      if (open.paused) continue;
      const reason = (event.data as { readonly reason?: { readonly kind?: string } } | undefined)
        ?.reason;
      const failed = transition.by === 'failed' || FAILED_END_KINDS.has(reason?.kind ?? '');
      turns.push({
        turnSeq: open.seq,
        time: open.time,
        question: open.question,
        answer: failed ? '' : open.answer,
        closedAt: event.seq,
        how: 'closed',
      });
      open = undefined;
    } else if (startsSegment(event)) {
      // 停在核准點的那一題重啟後還能續跑（`resume` 接的是重啟前那一輪），留著等它收尾；別的開著的題收掉。
      if (open?.paused !== true) abandon(event.seq);
      human = false;
    } else if (event.type === 'interrupt/raised') {
      if (human && open !== undefined) open.paused = true;
    } else if (event.type === 'assistant/message' && human && open !== undefined) {
      const text = textOf((event as SessionEvent<'assistant/message'>).data.message);
      if (text !== '') open.answer = text;
    }
  }
  return turns;
}

function textOf(message: Parameters<typeof nexusContent>[0]): string {
  const content = nexusContent(message);
  if (typeof content === 'string') return content.trim();
  return content
    .flatMap((block) => {
      const typed = block as { readonly type?: unknown; readonly text?: unknown };
      return typed.type === 'text' && typeof typed.text === 'string' ? [typed.text] : [];
    })
    .join('')
    .trim();
}

/** 系統提示。 */
export function labelSystemPrompt(): string {
  return [
    'You classify one question-and-answer turn between a user and an AI assistant.',
    'The user message is JSON with "topics" (allowed topic ids and their labels), "question", and "answer".',
    `Pick every topic id that fits the question, best first, at most ${String(MAX_LABELS_PER_TURN)}; use ["other"] only when none fits.`,
    'Judge whether the answer resolves the question: "answered" (fully), "partial" (only some of it, or with a hedge that leaves the user without what they asked), or "unanswered" (refused, failed, empty, or off-topic).',
    'Return only one line of JSON: {"topics":["<id>"],"status":"answered|partial|unanswered"}. No explanation, no Markdown.',
  ].join('\n');
}

/** 一次分類送出去的 user 訊息與截掉了什麼。 */
export interface FramedTurn {
  readonly content: string;
  readonly answerTruncated: boolean;
  readonly questionTruncated: boolean;
}

/**
 * 包成 JSON。問題加回答超過 `maxInputBytes` 時先替回答保留四分之一，問題截到跟保留的回答放得下的最長，回答再截到跟那段問題
 * 放得下的最長。兩個都截結尾、不切斷代理對；主題清單不算。
 *
 * @returns `undefined`：上限小到問題一個字都留不下。
 */
export function frameTurn(
  topics: TurnTopicList,
  question: string,
  answer: string,
  maxInputBytes: number,
): FramedTurn | undefined {
  const list = [
    ...topics.topics.filter(isActiveTopic).map((topic) => ({ id: topic.id, label: topic.label })),
    { id: OTHER_TOPIC_ID, label: 'None of the above' },
  ];
  const fits = (q: string, a: string): boolean =>
    Buffer.byteLength(JSON.stringify({ question: q, answer: a }), 'utf8') <= maxInputBytes;
  const reserve = Math.floor(maxInputBytes / 4);
  const [first = ''] = question;
  // 保留量算的是 JSON 字串裡的位元組，不含兩個引號。上限小到兩邊擠不下時，保留讓給問題的第一個字。
  const reserved = longestPrefix(
    answer,
    (prefix) =>
      Buffer.byteLength(JSON.stringify(prefix), 'utf8') - 2 <= reserve && fits(first, prefix),
  );
  const sentQuestion = longestPrefix(question, (prefix) => fits(prefix, reserved));
  const sentAnswer = longestPrefix(answer, (prefix) => fits(sentQuestion, prefix));
  if (!fits(sentQuestion, sentAnswer) || (sentQuestion === '' && question !== '')) return undefined;
  return {
    content: `Classify this turn:\n${JSON.stringify({ topics: list, question: sentQuestion, answer: sentAnswer })}`,
    answerTruncated: sentAnswer !== answer,
    questionTruncated: sentQuestion !== question,
  };
}

/** `fits` 得過的最長前綴；整串過就是整串，都不過就是空字串。 */
function longestPrefix(text: string, fits: (prefix: string) => boolean): string {
  if (fits(text)) return text;
  // fits(cut(low)) 成立（或 low 是 0）、fits(cut(high)) 不成立。
  let low = 0;
  let high = text.length;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (fits(cut(text, mid))) low = mid;
    else high = mid;
  }
  return cut(text, low);
}

function cut(text: string, end: number): string {
  const code = text.charCodeAt(end - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? end - 1 : end);
}

/**
 * 從模型輸出取標籤：第一個 `{` 到最後一個 `}` 之間當 JSON 讀。`topics` 裡不是使用中主題的丟掉、重複的只留一個、超過
 * {@link MAX_LABELS_PER_TURN} 個取前面的；一個都不剩是 `other`。答了沒不在三種之內就是失敗。
 *
 * @throws 讀不出 JSON、`topics` 不是陣列，或 `status` 不認得。
 */
export function labelFromOutput(
  text: string,
  topics: TurnTopicList,
): { readonly topics: readonly string[]; readonly status: TurnLabelStatus } {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('分類模型沒有回 JSON');
  const parsed = JSON.parse(text.slice(start, end + 1)) as { topics?: unknown; status?: unknown };
  const status = TURN_LABEL_STATUSES.find((each) => each === parsed.status);
  if (status === undefined) throw new Error(`分類模型回的 status 不認得：${String(parsed.status)}`);
  if (!Array.isArray(parsed.topics)) throw new Error('分類模型回的 topics 不是陣列');
  const active = new Set(topics.topics.filter(isActiveTopic).map((topic) => topic.id));
  const known = [...new Set(parsed.topics as unknown[])]
    .filter((id): id is string => typeof id === 'string' && active.has(id))
    .slice(0, MAX_LABELS_PER_TURN);
  return { topics: known.length === 0 ? [OTHER_TOPIC_ID] : known, status };
}

/** {@link labelTurn} 要的東西：一個組裝一份。 */
export interface TurnLabelLlmOptions {
  readonly model: LabelModel;
  readonly route: SessionTitleModelIdentity;
  readonly config: TurnLabelLlmConfig;
  /** {@link model} 這一顆的 `max_tokens`，原樣記進 `turn/label-request`。 */
  readonly maxTokens: number;
  /** {@link model} 這一顆的推理強度，只記進 `turn/label-request`。 */
  readonly reasoningEffort?: string;
  /** 重試政策；省略或 `maxRetries` 為 0 就只打一次。 */
  readonly retry?: StreamRetryOptions;
  /** harness home（`resolveHarnessHome`）：主題清單與全機名額都在它底下。 */
  readonly home: string;
}

/** 一次分類的結果。 */
export type LabelOutcome = 'labeled' | 'skipped' | 'failed';

/** 補貼的一題。 */
export interface BackfillTurn {
  /** 按下那一刻的 `addedVersion`：之後清單又多了主題也不多送。 */
  readonly addedVersion: number | undefined;
  /** 同一份日誌有新題要貼時中止。 */
  readonly preempt: AbortSignal;
}

/**
 * 替一題貼標籤：排名額、讀主題清單、送、寫。行為見檔頭。
 *
 * @param log - root 那一份。
 * @param turn - {@link labelableTurns} 讀出來的一題。
 * @param signal - 拆掉時中止。
 * @param backfill - 給了就是補貼：不設排隊時限，讓新題先走。
 * @returns `yielded`：讓給新題了，要重做（只有補貼會有）。`skipped`：不用貼、`maxInputBytes` 小到問題留不下、或排不到名額；`failed`：模型失敗或回的東西不收。
 */
export async function labelTurn(
  options: TurnLabelLlmOptions,
  log: SessionLog,
  turn: LabelableTurn,
  signal: AbortSignal,
  warn: (message: string) => void,
): Promise<LabelOutcome>;
export async function labelTurn(
  options: TurnLabelLlmOptions,
  log: SessionLog,
  turn: LabelableTurn,
  signal: AbortSignal,
  warn: (message: string) => void,
  backfill: BackfillTurn,
): Promise<LabelOutcome | 'yielded'>;
export async function labelTurn(
  options: TurnLabelLlmOptions,
  log: SessionLog,
  turn: LabelableTurn,
  outer: AbortSignal,
  warn: (message: string) => void,
  backfill?: BackfillTurn,
): Promise<LabelOutcome | 'yielded'> {
  // 不看清單就知道不用貼的（有人工更正、或貼到了主題），不必排名額。
  if (!needsLabel(log.events, turn.turnSeq, Number.MAX_SAFE_INTEGER)) return 'skipped';
  const { maxConcurrent, timeoutMs } = options.config;
  if (backfill === undefined) {
    const queue = deadline(outer, timeoutMs, 'TURN_LABEL_QUEUE_TIMEOUT');
    let slot;
    try {
      slot = await acquireLabelSlot(options.home, maxConcurrent, queue.signal);
    } catch (error) {
      if (!outer.aborted)
        warn(`第 ${String(turn.turnSeq)} 顆的分類排不到名額，跳過：${String(error)}`);
      return 'skipped';
    } finally {
      queue[Symbol.dispose]();
    }
    return classify(options, log, turn, slot, outer, warn);
  }
  const crowded = new AbortController();
  const signal = AbortSignal.any([outer, backfill.preempt, crowded.signal]);
  const yielded = (): boolean => signal.aborted && !outer.aborted;
  let slot;
  try {
    slot = await acquireLabelSlot(options.home, maxConcurrent, signal, undefined, 'background');
  } catch (error) {
    if (yielded()) return 'yielded';
    if (!outer.aborted) warn(`第 ${String(turn.turnSeq)} 顆的分類排不到名額：${String(error)}`);
    return 'failed';
  }
  const unwatch = whenLiveWaits(options.home, () => crowded.abort());
  try {
    const outcome = await classify(options, log, turn, slot, signal, warn, backfill);
    return outcome !== 'labeled' && yielded() ? 'yielded' : outcome;
  } finally {
    unwatch();
  }
}

/** 拿到名額之後：讀清單、送、寫。`slot` 由這裡還。 */
async function classify(
  options: TurnLabelLlmOptions,
  log: SessionLog,
  turn: LabelableTurn,
  slot: LabelSlot,
  signal: AbortSignal,
  warn: (message: string) => void,
  backfill?: BackfillTurn,
): Promise<LabelOutcome> {
  const bound = deadline(signal, options.config.timeoutMs, 'TURN_LABEL_TIMEOUT');
  try {
    const topics = await readTurnTopics(options.home);
    const addedVersion = backfill === undefined ? topics.addedVersion : backfill.addedVersion;
    if (!needsLabel(log.events, turn.turnSeq, addedVersion)) return 'skipped';
    const framed = frameTurn(topics, turn.question, turn.answer, options.config.maxInputBytes);
    if (framed === undefined) {
      warn(`第 ${String(turn.turnSeq)} 顆的問題在 maxInputBytes 內一個字都留不下，不分類`);
      return 'skipped';
    }
    const system = labelSystemPrompt();
    const messages: SessionTitleLlmMessage[] = [{ role: 'user', content: framed.content }];
    log.append(
      'turn/label-request',
      {
        labeler: TURN_LABEL_LLM_PLUGIN_NAME,
        turnSeq: turn.turnSeq,
        route: options.route,
        system,
        messages,
        maxTokens: options.maxTokens,
        ...(options.reasoningEffort !== undefined && { reasoningEffort: options.reasoningEffort }),
        topicsVersion: topics.version,
        ...(framed.answerTruncated && { answerTruncated: true as const }),
        ...(framed.questionTruncated && { questionTruncated: true as const }),
      },
      { ignorable: true },
    );
    const invoke = (): Promise<Awaited<ReturnType<LabelModel['invoke']>>> =>
      options.model.invoke([new SystemMessage(system), new HumanMessage(framed.content)], {
        signal: bound.signal,
      });
    const reply =
      options.retry === undefined || options.retry.maxRetries <= 0
        ? await invoke()
        : await retryModelCall(options.retry, { signal: bound.signal }, invoke);
    bound.signal.throwIfAborted();
    const finish = (reply.response_metadata as { finish_reason?: unknown } | undefined)
      ?.finish_reason;
    if (finish !== 'stop')
      throw new Error(`分類模型沒有正常收尾：finish_reason 是 ${String(finish)}`);
    if ((reply.tool_calls?.length ?? 0) > 0) throw new Error('分類模型要求呼叫工具，只收文字');
    const label = labelFromOutput(reply.text, topics);
    if (signal.aborted || !needsLabel(log.events, turn.turnSeq, addedVersion)) return 'skipped';
    const previous = effectiveTurnLabels(log.events).get(turn.turnSeq);
    log.append(
      'turn/label',
      {
        turnSeq: turn.turnSeq,
        ...topicFields(label.topics),
        status: previous?.status ?? label.status,
        topicsVersion: topics.version,
      },
      { ignorable: true },
    );
    return 'labeled';
  } catch (error) {
    if (!signal.aborted)
      warn(`第 ${String(turn.turnSeq)} 顆的分類沒寫成，留成未標記：${String(error)}`);
    return 'failed';
  } finally {
    bound[Symbol.dispose]();
    await slot.release();
  }
}

/** 交給一份日誌補貼的題目：按下那一刻定的，這裡只會少做、不會多做。 */
export interface BackfillOrder {
  readonly turnSeqs: readonly number[];
  /** 按下那一刻清單的 `addedVersion`；從沒新增過就沒有。 */
  readonly addedVersion?: number;
}

/**
 * 接上一份 root 日誌之後拿到的東西：拆掉（同標題，上面掛著 `busy` 給閒置逐出讀），與補標。
 */
export interface TurnLabelAttachment {
  readonly detach: (() => Promise<void>) & { readonly busy: () => boolean };
  /**
   * serve 收尾一開始叫：同步停下這份日誌所有的分類，即時與補標都算。在飛的與在排名額的一起中止，留成未標記、不講話，之後的不再排。
   * 不等手上那一題收完：之後的 `detach` 才等。排在同一條 `chain` 上的補標因此不必等前面那題即時分類逾時。
   */
  readonly halt: () => void;
  /**
   * 補貼：照 `order` 一題一題做，一題有了結果就叫 `onTurn`。新題收尾時手上那一題中止、排到新題後面重做。
   *
   * @param signal - 中止時手上那一題的分類跟著中止、不叫 `onTurn`，之後的不送。
   */
  readonly backfill: (
    order: BackfillOrder,
    onTurn: (turnSeq: number, outcome: LabelOutcome) => void,
    signal: AbortSignal,
  ) => Promise<void>;
}

/** 把每輪標籤接到一份日誌上的接法（{@link attachTurnLabels} 綁好設定之後的樣子）。 */
export type AttachTurnLabels = (
  log: SessionLog,
  warn: (message: string) => void,
) => TurnLabelAttachment;

/**
 * serve 收尾一開始要一次停下這台所有的分類：包住接法，記下接上、還沒拆的掛件，`haltAll` 對每一份叫 {@link TurnLabelAttachment.halt}。
 */
export function turnLabelRegistry(): {
  readonly wrap: (attach: AttachTurnLabels) => AttachTurnLabels;
  readonly haltAll: () => void;
} {
  const live = new Set<TurnLabelAttachment>();
  return {
    wrap: (attach) => (log, warn) => {
      const inner = attach(log, warn);
      live.add(inner);
      const detach = async (): Promise<void> => {
        live.delete(inner);
        await inner.detach();
      };
      return { ...inner, detach: Object.assign(detach, { busy: inner.detach.busy }) };
    },
    haltAll: () => {
      for (const each of live) each.halt();
    },
  };
}

/**
 * 把每輪標籤接到一份 root 日誌上。行為見檔頭。
 *
 * @param warn - 分類失敗時講話的地方。
 */
export function attachTurnLabels(
  options: TurnLabelLlmOptions,
  log: SessionLog,
  warn: (message: string) => void,
): TurnLabelAttachment {
  let closed = false;
  const controller = new AbortController();
  // 同一份日誌的分類一題接一題跑：全機名額之外，一條 thread 不自己搶。
  let chain: Promise<unknown> = Promise.resolve();
  let inFlight = 0;

  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    inFlight += 1;
    const next = chain.then(work).finally(() => {
      inFlight -= 1;
    });
    chain = next.catch(() => undefined);
    return next;
  };

  /** 排著或在做的新題有幾個；大於 0 時補貼不開始。 */
  let live = 0;
  /** 補貼正在做的那一題。 */
  let preempt: AbortController | undefined;

  // 綁在接上這一刻的 context，見 `session-title-llm.ts` 檔頭「在那一輪的 context 之外跑」。
  const labelLive = AsyncResource.bind((turn: LabelableTurn): Promise<LabelOutcome> =>
    closed ? Promise.resolve('skipped') : labelTurn(options, log, turn, controller.signal, warn),
  );
  const labelBackfill = AsyncResource.bind(
    async (
      turnSeq: number,
      addedVersion: number | undefined,
      signal: AbortSignal,
    ): Promise<LabelOutcome | 'yielded'> => {
      if (live > 0) return 'yielded';
      const turn = labelableTurns(log.events).find((each) => each.turnSeq === turnSeq);
      if (turn === undefined) {
        warn(`第 ${String(turnSeq)} 顆還沒收尾，補不了`);
        return 'failed';
      }
      preempt = new AbortController();
      try {
        const backfill = { addedVersion, preempt: preempt.signal };
        return await labelTurn(options, log, turn, signal, warn, backfill);
      } finally {
        preempt = undefined;
      }
    },
  );

  const unsubscribe = log.subscribe((event) => {
    if (closed || !isTurnCloser(event)) return;
    const turn = labelableTurns(log.events).find(
      (each) => each.closedAt === event.seq && each.how === 'closed',
    );
    if (turn === undefined) return;
    live += 1;
    preempt?.abort();
    void enqueue(() => labelLive(turn)).finally(() => {
      live -= 1;
    });
  });

  const halt = (): void => {
    closed = true;
    unsubscribe();
    controller.abort();
  };

  const detach = async (): Promise<void> => {
    halt();
    await chain;
  };

  return {
    detach: Object.assign(detach, { busy: () => inFlight > 0 }),
    halt,
    backfill: async ({ turnSeqs, addedVersion }, onTurn, signal) => {
      const bound = AbortSignal.any([controller.signal, signal]);
      for (const turnSeq of turnSeqs) {
        let outcome: LabelOutcome | 'yielded';
        do {
          if (bound.aborted) return;
          outcome = await enqueue(() => labelBackfill(turnSeq, addedVersion, bound));
        } while (outcome === 'yielded');
        // 中止了的那一題不算有結果；已經寫下標籤的照算。
        if (bound.aborted && outcome !== 'labeled') return;
        onTurn(turnSeq, outcome);
      }
    },
  };
}
