/**
 * 「從日誌推回的歷史」對「端點實際收到的請求」的比對夾具（#1299，承 #1159 的探針）。
 *
 * S2 要把請求的訊息串變成日誌的導出物。這份夾具回答一個問題：**今天，拿一份會話日誌的某個位置以前的事件
 * 重放出歷史、再經同一個 `BaseChatOpenAI` 送出去，得到的 wire `messages` 跟產品當時真的送給模型的那份，逐位元組
 * 一樣嗎？** 不一樣的地方就是 S2 以前要補的缺口（地圖 #1298 的 #1300–#1303）。
 *
 * ## 量法
 *
 * 1. 假 OpenAI 端點照腳本回，並記下每一份請求 body。
 * 2. 走產品路徑（`runCli --live`、`runServe --live`、或組裝點）跑完腳本，日誌從落盤的 `.jsonl` 讀回。
 * 3. 對每一次**主模型呼叫**（body 帶 `tools` 的那些；標題、摘要呼叫不帶）：取日誌裡該 `model/start` 以前的事件，
 *    `replayConversation(prefix, { toolResultAsSeen })` 重放，系統提示詞取日誌上的 `request/system`，
 *    送進另一個假端點（sink）拿它的 body，跟當時那份比 `messages`。
 *
 * ## 判定
 *
 * 逐呼叫一筆 {@link Verdict}：
 *
 * - `kinds`：差在哪一類（{@link DifferenceKind}），用**內容**判，不只看序號——同一個序號換了一種差異要看得出來。
 * - `systemMatches`：線上系統訊息的文字（區塊串起來）是否等於日誌 `request/system`。探針當年沒比這一格。
 *
 * ## 兩處決議（#1342，見 https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/log-derived-history-vs-wire-2026-10-08.md 最後一則補記）
 *
 * - **助手訊息不送 `name`**（#1392）：LangChain 的 `AgentNode` 在非串流路徑把 `name: "model"` 掛在助手訊息上，
 *   日誌不記、推導不產生，產品的 `fetch` 層（`live-model.ts` 的 `withoutAssistantName`）送出前去掉它。夾具**不**
 *   把它正規化掉：線上任何助手訊息只要帶 `name`，這一格就是 `other` 差異（{@link assistantNameLeaks}）。
 *   夾具自己組的模型（`model()`）與 `createLiveModel` 共用同一個 `withShippedRequestBody`（#1398：換掉空的助手內容 #592、
 *   去掉 `name` #1392），所以手挑組裝（S 系列）量到的就是出貨時線上的形狀，包括撞輸出上限那一步的空助手訊息（S12）。
 * - **系統訊息只比「區塊文字串起來」**（{@link systemText}）：日誌的 `request/system` 只記文字、不記區塊邊界，
 *   這是**契約**不是補丁——產品路徑沒有用 `cache_control` 的供應商（`agent-assembly.ts` 對 Anthropic／Bedrock
 *   遇到就拋）。**放開那條限制之前要先開卡決定怎麼記區塊**，到那時這一處才跟著改。
 */

import type { IncomingMessage } from 'node:http';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { SystemMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { stringify } from 'yaml';
import {
  createHistoryShadowTally,
  HISTORY_SHADOW_KINDS,
  ModelHistoryCache,
  SessionRegistry,
  SUMMARY_ENTRY_INSTRUCTION,
  SUMMARY_INSTRUCTION,
  isBlankContent,
  replayConversation,
  toBaseMessage,
  toLoggedMessage,
} from '@nexus/core';
import type {
  DerivedConversation,
  HistoryShadowKind,
  HistorySource,
  PluginEntry,
  SessionEvent,
} from '@nexus/core';
import { emptyConversation, reduceConversation } from '@nexus/wire';
import type { ConversationState, Event as WireEvent } from '@nexus/wire';

import { createNexusAgent } from './agent-factory.js';
import { chatCompletionBody, listenHttp, sseChunk } from './fake-openai.testkit.js';
import type { CreateNexusAgentOptions } from './agent-factory.js';
import { openEndpointCollection } from './request-baseline.js';
import { BaseChatOpenAI } from './base-chat-openai.js';
import { runCli, runRepl } from './cli.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import { toolResultAsSeen } from './conversation-restore.js';
import {
  optionalRowsFlagsText,
  foldTurn,
  serveClient,
  TIME_CONTEXT_OFF_PATCH_ROWS,
} from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { projectKey } from './jsonl-session-store.js';
import { DEFAULT_LIVE_MODEL_ID, withShippedRequestBody } from './live-model.js';
import { composeEntries } from './plugin-config.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import {
  closedSessionEvents,
  sessionEventsOf,
  sessionsUnder as sessionFilesUnder,
} from './session-files.fixture.js';

export interface WireMessage {
  role: string;
  content: unknown;
  [key: string]: unknown;
}

/** 假端點收到的請求 body。 */
export interface Body {
  messages: WireMessage[];
  tools?: unknown[];
  [key: string]: unknown;
}

/** 腳本給的一則回覆。沒給 `content` 也沒給 `tools` 就回「好。」。 */
export interface Reply {
  content?: string;
  /**
   * `argsJson` 是參數已經組好的 JSON 文字，給了就原樣送、不看 `args`：原生 `JSON.stringify` 是遞迴的，CI（Linux x64）上約 4100 層
   * 就 `RangeError`（#1661），比那更深的參數要由測試自己迭代組好再交過來（#1668）。
   */
  tools?: { id: string; name: string; args: unknown; argsJson?: string }[];
  finish?: string;
  /** 先睡這麼多毫秒才回（讓「模型呼叫進行中」有一段可以按停、插話的時間）。 */
  delay?: number;
  delayUntil?: Promise<void>;
  /** 推理內容（`reasoning_content`）；串流時切成片段。 */
  reasoning?: string;
  /** 回這個狀態碼與 `{ error }`，不回補全。 */
  status?: number;
  error?: Record<string, unknown>;
  /** 回應的 id；`null` 不帶 id。 */
  id?: string | null;
  usage?: Record<string, number>;
  /** 回應的 model 名；沒給時整包 JSON 是 `fake`、串流是出廠預設。 */
  model?: string;
  /** 串流專用：內容、推理、並行工具呼叫的參數都拆成小片，且並行工具的片段交錯。 */
  chunky?: boolean;
}

/** 腳本：第幾次請求（含標題、生摘要這類非主呼叫的）與它的 body → 回什麼。 */
export type Script = (index: number, body: Body) => Reply;

/** 生摘要的重播（#2775）：帶著上一次主請求的工具，最後一則是摘要指令。 */
export const isSummaryReplay = (body: Body): boolean =>
  body.messages.at(-1)?.content === SUMMARY_INSTRUCTION ||
  body.messages.at(-1)?.content === SUMMARY_ENTRY_INSTRUCTION;

/** 主呼叫：帶工具，而且不是生摘要的重播。標題、模板摘要不帶工具。 */
export const isMainCall = (body: Body): boolean =>
  (body.tools?.length ?? 0) > 0 && !isSummaryReplay(body);

/**
 * 只對主呼叫（{@link isMainCall}）編號的腳本；標題、生摘要這類呼叫一律回固定字串，不佔號。
 *
 * 腳本有狀態：主呼叫編號存在回傳的腳本裡、跨請求累計，一份只給一次 {@link runServeDriver}（或其他收 {@link Script} 的跑法）用。
 * 同一次呼叫裡的重啟照樣接著數；對照組與重啟組是兩次呼叫，各要一份，共用時後一組的 `k` 不從 0 起算。
 */
export const mainOnly = (script: (k: number) => Reply): Script => {
  let k = 0;
  return (_index, body) => (isMainCall(body) ? script(k++) : { content: '【輔助呼叫】' });
};

export interface FakeEndpoint {
  readonly baseURL: string;
  readonly bodies: Body[];
  close(options?: { closeAllConnections?: boolean }): Promise<void>;
}

/**
 * 假 OpenAI 端點。`stream` 為真時一律走 SSE（serve 走的就是串流）；否則照請求本文的 `stream`：CLI 的 native 打串流請求、`langgraph` 打非串流，
 * 回 SSE 或一整包 JSON。
 * 每次回應的 id 都不同（同 id 會被上層當成重複）。
 * 設了 `NEXUS_REQUEST_BASELINE_OUT` 時，收到的每份 body 也交給請求基準檔錄製。
 * `onRequest` 拿得到原始請求（看標頭用），被 `hold` 扣住的請求不呼叫。
 */
export async function fakeEndpoint(
  script: Script,
  stream: boolean,
  hold?: (body: Body) => boolean,
  onRequest?: (request: IncomingMessage, body: Body) => void,
): Promise<FakeEndpoint> {
  const bodies: Body[] = [];
  const recorded = openEndpointCollection();
  const server = await listenHttp((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Body;
      // `hold` 說要扣住的請求：不計入 `bodies`、不回，等呼叫端自己斷線。量具上等於「中止來在請求被假端點記下之前」，
      // 日誌那頭 `model/start` 已經落了（或在失敗路徑補寫），這邊少一筆（#2673）。
      if (hold?.(body) === true) {
        await new Promise<void>((resolve) => res.once('close', resolve));
        return;
      }
      const index = bodies.length;
      bodies.push(body);
      recorded?.push(body);
      onRequest?.(req, body);
      const reply = script(index, body);
      if (reply.delay !== undefined)
        await new Promise((resolve) => setTimeout(resolve, reply.delay));
      await reply.delayUntil;
      if (reply.status !== undefined) {
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: reply.error }));
        return;
      }
      const id =
        reply.id === null
          ? undefined
          : (reply.id ?? `chatcmpl-${index}-${Math.random().toString(36).slice(2)}`);
      const usage = reply.usage ?? { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      const finish = reply.finish ?? (reply.tools === undefined ? 'stop' : 'tool_calls');
      const text = reply.content ?? (reply.tools === undefined ? '好。' : '');
      const calls = (reply.tools ?? []).map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.argsJson ?? JSON.stringify(call.args) },
      }));
      if (!stream && body.stream !== true) {
        const completion = chatCompletionBody({
          id,
          model: reply.model,
          content: text === '' ? null : text,
          tool_calls: calls.length > 0 ? calls : undefined,
          finishReason: finish,
          usage,
        });
        if (reply.reasoning !== undefined)
          Object.assign(completion.choices[0]!.message, { reasoning_content: reply.reasoning });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(completion));
        return;
      }
      const frame = (payload: Parameters<typeof sseChunk>[1]) =>
        sseChunk({ id, model: reply.model ?? DEFAULT_LIVE_MODEL_ID }, payload);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      if (reply.chunky === true) {
        const pieces = (str: string, n: number) =>
          Array.from({ length: Math.ceil(str.length / n) }, (_, k) =>
            str.slice(k * n, (k + 1) * n),
          );
        if (reply.reasoning !== undefined) {
          for (const [k, piece] of pieces(reply.reasoning, 3).entries()) {
            res.write(
              frame({
                choices: [
                  {
                    index: 0,
                    delta: { ...(k === 0 && { role: 'assistant' }), reasoning_content: piece },
                  },
                ],
              }),
            );
          }
        }
        for (const [k, piece] of pieces(text, 2).entries()) {
          res.write(
            frame({
              choices: [
                { index: 0, delta: { ...(k === 0 && { role: 'assistant' }), content: piece } },
              ],
            }),
          );
        }
        const split = calls.map((call) => ({ call, args: pieces(call.function.arguments, 5) }));
        const rounds = Math.max(0, ...split.map((c) => c.args.length));
        // 並行工具呼叫的參數片段交錯送：第 0 輪各送一個開頭（id 與名字），之後輪流送參數片。
        for (let round = 0; round <= rounds; round++) {
          for (const [i, c] of split.entries()) {
            if (round === 0) {
              res.write(
                frame({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [
                          {
                            index: i,
                            id: c.call.id,
                            type: 'function',
                            function: { name: c.call.function.name, arguments: '' },
                          },
                        ],
                      },
                    },
                  ],
                }),
              );
            } else if (c.args[round - 1] !== undefined) {
              res.write(
                frame({
                  choices: [
                    {
                      index: 0,
                      delta: {
                        tool_calls: [{ index: i, function: { arguments: c.args[round - 1] } }],
                      },
                    },
                  ],
                }),
              );
            }
          }
        }
        res.write(frame({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }));
        res.write(frame({ choices: [], usage }));
        res.end('data: [DONE]\n\n');
        return;
      }
      if (reply.reasoning !== undefined) {
        res.write(
          frame({
            choices: [
              {
                index: 0,
                delta: { role: 'assistant', reasoning_content: reply.reasoning.slice(0, 5) },
              },
            ],
          }),
        );
        res.write(
          frame({
            choices: [{ index: 0, delta: { reasoning_content: reply.reasoning.slice(5) } }],
          }),
        );
      }
      res.write(
        frame({ choices: [{ index: 0, delta: { role: 'assistant', content: text.slice(0, 1) } }] }),
      );
      if (text.length > 1) {
        res.write(frame({ choices: [{ index: 0, delta: { content: text.slice(1) } }] }));
      }
      for (const [i, call] of calls.entries()) {
        res.write(
          frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: i, ...call }] } }] }),
        );
      }
      res.write(frame({ choices: [{ index: 0, delta: {}, finish_reason: finish }] }));
      res.write(frame({ choices: [], usage }));
      res.end('data: [DONE]\n\n');
    });
  });
  return { baseURL: server.baseUrl, bodies, close: server.close };
}

const model = (baseURL: string) =>
  new BaseChatOpenAI({
    model: 'fake',
    apiKey: 'sk-loopback',
    maxRetries: 0,
    temperature: 0.3,
    // 同出貨的 `fetch` 層（`createLiveModel`）：同一個 `withShippedRequestBody`——換掉空的助手內容（#592）與
    // 去掉助手訊息的 `name`（#1392），兩格都在，手挑組裝量到的才是出貨時線上的形狀（#1398）。
    configuration: { baseURL, fetch: withShippedRequestBody() },
  });

/** 把一串訊息經 `BaseChatOpenAI` 送一次（打 sink），回它的 wire `messages`。 */
async function wireOf(messages: BaseMessage[]): Promise<WireMessage[]> {
  const sink = await fakeEndpoint(() => ({}), false);
  try {
    await model(sink.baseURL).invoke(messages);
    return sink.bodies[0]!.messages;
  } finally {
    await sink.close();
  }
}

/**
 * 把摘要與剪刀、截斷的門檻壓低，讓幾輪對話就觸發。壓力走 token（6000）：10,000 字的中文工具結果一輪就達標。
 */
export const LOW_SUMMARIZATION = [
  '- id: summarization',
  '  config:',
  '    trigger:',
  '      - { type: tokens, value: 6000 }',
  '    retainTokens: 12',
  '    truncateArgs:',
  '      trigger: { type: messages, value: 4 }',
  '      keep: { type: messages, value: 2 }',
  '    historyPathPrefix: /conversation_history',
].join('\n');

// ---------------------------------------------------------------------------
// 比對
// ---------------------------------------------------------------------------

/** 工具結果被剪刀剪過，留在線上的標記：`harness/packages/nexus-core/src/tool-result-pruner.ts` 的 `TOOL_RESULT_PRUNE_MARKER`（那顆帶換行，線上 JSON 裡是跳脫過的，所以這裡只認中間那句）。 */
export const PRUNE_MARKER = '工具結果中段已剪除';
/** 舊工具呼叫的參數被截斷，留在線上的標記：deepagents 摘要 middleware `truncateArgs` 的預設 `truncationText`（`...(argument truncated)`，deepagents@1.13.1 `dist/langsmith-*.js`），我們沒有自己的產生者。 */
export const TRUNCATE_MARKER = 'argument truncated';

/**
 * 差異的種類。每一類對應一張卡（見測試檔的 `CARD_OF`）；`other` 不對應任何卡，出現就是新問題。
 */
export type DifferenceKind = 'prune' | 'truncate' | 'empty-assistant' | 'other';

export interface Verdict {
  /** 第幾次主呼叫（從 0 起）。 */
  readonly call: number;
  /** 排序後去重的差異種類；空陣列＝逐位元組相同。 */
  readonly kinds: readonly DifferenceKind[];
  /** 線上系統訊息的文字（區塊串起來）等於日誌 `request/system`。 */
  readonly systemMatches: boolean;
  /** 只在 `other` 或排不進種類時有：第一個不同的位置與兩邊的樣子，給斷言訊息用。 */
  readonly detail?: string;
}

/** 線上系統訊息的文字：字串就是它；區塊陣列把各區塊文字直接串起來。 */
export function systemText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return (content as { text?: string }[]).map((block) => block.text ?? '').join('');
  }
  return JSON.stringify(content);
}

/**
 * 線上帶著 `name` 的助手訊息的位置（#1392：產品的 `fetch` 層送出前去掉它，兩條路徑都不送）。
 *
 * 這是**斷言的依據，不是正規化**：不要在比對前把 `name` 拿掉。拿掉就等於替一個漏回來的欄位掩蓋——
 * 出貨路徑少了那層去除時，這裡要看得見。
 */
export function assistantNameLeaks(messages: readonly WireMessage[]): number[] {
  return messages.flatMap((message, index) =>
    message.role === 'assistant' && message['name'] !== undefined ? [index] : [],
  );
}

/** 沒有內容也沒有工具呼叫的助手訊息，判法同推導端與 `fetch` 層（`@nexus/core` 的 `isBlankContent`）。 */
const isEmptyAssistant = (message: WireMessage | undefined): boolean =>
  message?.role === 'assistant' &&
  isBlankContent(message.content) &&
  (!Array.isArray(message.tool_calls) || message.tool_calls.length === 0);

/** 兩段字串從第一個不同的字元前後各截一小段（工具結果動輒上萬字，從頭截看不到差在哪）。 */
const around = (a: string, b: string): [string, string] => {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k++;
  const cut = (text: string) =>
    `${k > 40 ? '…' : ''}${text.slice(Math.max(0, k - 40), k + 80)}${text.length > k + 80 ? '…' : ''}`;
  return [cut(a), cut(b)];
};

/**
 * 兩份 wire `messages`（都已去掉系統訊息）的差異分類。
 *
 * 空的助手訊息先從推導那邊剔掉再比（它一多，後面每一格都錯一位，逐格比看不出真正差在哪）；
 * 剩下逐格比，按**線上那一格**的內容判是剪刀還是截斷。
 */
export function classify(
  actual: readonly WireMessage[],
  derived: readonly WireMessage[],
): { kinds: DifferenceKind[]; detail?: string } {
  const kinds = new Set<DifferenceKind>();
  let rest = derived;
  if (derived.some(isEmptyAssistant) && !actual.some(isEmptyAssistant)) {
    kinds.add('empty-assistant');
    rest = derived.filter((message) => !isEmptyAssistant(message));
  }
  let detail: string | undefined;
  const length = Math.max(actual.length, rest.length);
  for (let i = 0; i < length; i++) {
    if (JSON.stringify(actual[i]) === JSON.stringify(rest[i])) continue;
    const onWire = JSON.stringify(actual[i] ?? null);
    const kind: DifferenceKind =
      onWire.includes(PRUNE_MARKER) && actual[i]?.role === 'tool'
        ? 'prune'
        : onWire.includes(TRUNCATE_MARKER) && actual[i]?.role === 'assistant'
          ? 'truncate'
          : 'other';
    kinds.add(kind);
    if (detail === undefined) {
      const [onWireText, derivedText] = around(onWire, JSON.stringify(rest[i] ?? null));
      detail = `第 ${String(i)} 則（線上 ${String(actual.length)} 則／推導 ${String(rest.length)} 則）\n  線上：${onWireText}\n  推導：${derivedText}`;
    }
  }
  return { kinds: [...kinds].sort(), ...(detail !== undefined && { detail }) };
}

/** 推的結果逐則序列化成日誌記訊息的形狀，比增量與整份重算用。 */
function serializedReplay(
  replay: ReturnType<typeof replayConversation> | DerivedConversation,
): string {
  return JSON.stringify(
    replay.kind === 'replayed'
      ? replay.messages.map((message) =>
          toLoggedMessage('data' in message ? toBaseMessage(message) : message),
        )
      : replay,
  );
}

/**
 * 按停落在請求到達假端點之前時，日誌有一對 `model/start`→`model/end{outcome:'aborted'}`、其間沒有回覆（`assistant/message`、
 * `assistant/attempt`），假端點卻沒有這一筆（`model-calls.ts` 的失敗路徑補寫起訖，#1702）。這種「被中止、沒有回覆」的起訖不對應任何請求。
 *
 * **放行得窄**：只在日誌的 start 比請求多、而且「被中止且沒有回覆」的 start 恰好等於多出來的數量時，才把它們拿掉（數量對不上就分不出
 * 是哪幾筆，原樣交回、由呼叫端的數量檢查拋）。沒中止的多一筆 start、或有回覆的 start 都不在其中，仍然拋。
 */
function withoutUnreachedAborted<T extends SessionEvent>(
  events: readonly SessionEvent[],
  starts: T[],
  extra: number,
): T[] {
  const modelCallOf = (event: SessionEvent): unknown =>
    (event.data as { modelCall?: unknown }).modelCall;
  const unreached = starts.filter((start) => {
    const aborted = events.some(
      (event) =>
        event.type === 'model/end' &&
        modelCallOf(event) === start.seq &&
        (event.data as { outcome?: unknown }).outcome === 'aborted',
    );
    const replied = events.some(
      (event) =>
        (event.type === 'assistant/message' || event.type === 'assistant/attempt') &&
        modelCallOf(event) === start.seq,
    );
    return aborted && !replied;
  });
  return unreached.length === extra ? starts.filter((start) => !unreached.includes(start)) : starts;
}

/**
 * 對每次主呼叫比一次。`events` 是整份日誌，`mainBodies` 是假端點收到的主呼叫（{@link isMainCall}）body，照順序。
 *
 * 主呼叫的數量必須等於日誌裡 root 的 `model/start` 數——對不上就是量具壞了（少一邊的話逐個配對會默默漏比），
 * 當場拋。每次主呼叫同時拿增量推導（{@link ModelHistoryCache}，#2349）跟整份重算比，逐則序列化不同也當場拋：
 * 這份夾具的每個場景因此也是增量推導的等價夾具。
 */
export async function compareToLog(
  events: readonly SessionEvent[],
  mainBodies: readonly Body[],
  compareOptions: { readonly allowUnreachedAborted?: boolean } = {},
): Promise<Verdict[]> {
  let starts = events.filter((event) => event.type === 'model/start');
  if (compareOptions.allowUnreachedAborted === true && starts.length > mainBodies.length) {
    starts = withoutUnreachedAborted(events, starts, starts.length - mainBodies.length);
  }
  if (starts.length !== mainBodies.length) {
    throw new Error(
      `日誌有 ${String(starts.length)} 次 model/start，假端點收到 ${String(mainBodies.length)} 次主呼叫——對不上，比對不成立。`,
    );
  }
  const out: Verdict[] = [];
  const options = {
    toolResultAsSeen,
    applyPrunes: true,
    applyArgTruncations: true,
    applyImageOffloads: true,
  };
  const history = new ModelHistoryCache(options);
  for (const [index, start] of starts.entries()) {
    const body = mainBodies[index]!;
    const prefix = events.filter((event) => event.seq < start.seq);
    const replay = replayConversation(prefix, options);
    const incremental = history.derive(prefix);
    if (serializedReplay(incremental) !== serializedReplay(replay)) {
      throw new Error(`第 ${String(index)} 次主呼叫：增量推導與整份重算不同。`);
    }
    if (replay.kind !== 'replayed') {
      out.push({
        call: index,
        kinds: ['other'],
        systemMatches: false,
        detail: `無法重放：${replay.reason}@${String(replay.seq)}`,
      });
      continue;
    }
    // 格式 54 以前帶 `modelCall`、寫在 `model/start` 之後；55 起不帶、寫在它之前，看位置。
    const system = events
      .filter((event) => {
        if (event.type !== 'request/system') return false;
        const modelCall = (event.data as { modelCall?: number }).modelCall;
        return modelCall === undefined ? event.seq < start.seq : modelCall <= start.seq;
      })
      .at(-1);
    const logged = system === undefined ? undefined : (system.data as { system: string }).system;

    const derivedWire = await wireOf([
      ...(logged === undefined ? [] : [new SystemMessage(logged)]),
      ...replay.messages,
    ]);
    const actualAll = body.messages;
    const systemMatches =
      logged !== undefined &&
      systemText(actualAll[0]?.content) === systemText(derivedWire[0]?.content)
        ? systemText(actualAll[0]?.content) === logged
        : false;
    const classified = classify(actualAll.slice(1), derivedWire.slice(1));
    // 線上助手訊息帶 `name` 就是差異（#1392）：推導不產生它，classify 的逐格比對本來也會抓到，這裡再單獨
    // 點名，免得讀的人要從 JSON 差異裡自己認出是 `name`。
    const leaks = assistantNameLeaks(actualAll);
    const kinds =
      leaks.length === 0
        ? classified.kinds
        : [...new Set([...classified.kinds, 'other' as const])].sort();
    const detail =
      leaks.length === 0
        ? classified.detail
        : `線上第 ${leaks.join('、')} 則助手訊息帶 name（產品的 fetch 層應已去掉，#1392）` +
          (classified.detail === undefined ? '' : `\n${classified.detail}`);
    out.push({
      call: index,
      kinds,
      systemMatches,
      ...(detail !== undefined && { detail }),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 跑法
// ---------------------------------------------------------------------------

export interface Run {
  readonly events: SessionEvent[];
  readonly bodies: Body[];
  readonly mainBodies: Body[];
  /**
   * 影子比對（#2355）的計數：這一次跑的是 `shadow` 時，組裝點與 serve 兩條路徑有；CLI 數不到，只收得到不同的那幾行（{@link Run.shadowLines}）。
   * `state`、`log` 沒有比對，兩格都不給。
   */
  readonly shadow?: ShadowCounts;
  /** CLI 印在標準錯誤的 `[歷史比對]` 那幾行。 */
  readonly shadowLines?: readonly string[];
}

/** 影子比對各類別的次數。 */
export type ShadowCounts = Readonly<Record<HistoryShadowKind, number>>;

/**
 * 夾具跑哪一種歷史來源（#2355）：預設 `shadow`；環境變數 `NEXUS_LDH_HISTORY_SOURCE=log` 時改跑 `log`，同一套場景再跑一次
 * （`log-derived-history.log.test.ts` 與 `log-derived-history.agents.log.test.ts` 兩份入口）。兩種都不寫進會話日誌，所以不影響任何一份日誌的比對。
 */
export const HISTORY_SOURCE_UNDER_TEST: 'shadow' | 'log' =
  process.env['NEXUS_LDH_HISTORY_SOURCE'] === 'log' ? 'log' : 'shadow';

/** 夾具疊在每一份 patch 上的那一列：{@link HISTORY_SOURCE_UNDER_TEST}。 */
export const HISTORY_SOURCE_PATCH_ROWS = `- id: history-source\n  config:\n    source: ${HISTORY_SOURCE_UNDER_TEST}\n`;

/** `log` 時沒有比對，計數不交出去。 */
const shadowOnly = <T>(value: T): T | undefined =>
  HISTORY_SOURCE_UNDER_TEST === 'shadow' ? value : undefined;

/** 幾份計數加起來（serve 每一段是一台、各一份）。 */
export function addShadowCounts(counts: readonly ShadowCounts[]): ShadowCounts {
  return Object.fromEntries(
    HISTORY_SHADOW_KINDS.map((kind) => [kind, counts.reduce((sum, each) => sum + each[kind], 0)]),
  ) as ShadowCounts;
}

const finish = (
  events: SessionEvent[],
  bodies: Body[],
  shadow: { readonly shadow?: ShadowCounts; readonly shadowLines?: readonly string[] } = {},
): Run => {
  const counts = shadowOnly(shadow.shadow);
  const lines = shadowOnly(shadow.shadowLines);
  return {
    events,
    bodies,
    mainBodies: bodies.filter(isMainCall),
    ...(counts !== undefined && { shadow: counts }),
    ...(lines !== undefined && { shadowLines: lines }),
  };
};

/** 一份落了盤的會話：讀取接縫交出來的 id 與日誌路徑，加上逐行解開的事件。 */
interface SessionOnDisk {
  readonly id: string;
  readonly logPath: string;
  readonly events: SessionEvent[];
}

/**
 * 日誌目錄底下（遞迴）每一份落了盤的會話，經 `session-files.fixture.ts`（#1868）。日誌還不在的那份不算：這裡要的是
 * 落了盤的事件。事件逐行解開、不驗：要的是寫方落盤的原樣，不是讀方的修復。這裡在關檔之後才讀，尾巴是半行就拋
 * （`closedSessionEvents`）。
 */
async function sessionsUnder(root: string): Promise<SessionOnDisk[]> {
  const out: SessionOnDisk[] = [];
  for (const session of await sessionFilesUnder(root)) {
    if (!existsSync(session.logPath)) continue;
    const events = await closedSessionEvents(session);
    out.push({ id: session.id, logPath: session.logPath, events });
  }
  return out;
}

/**
 * 出貨的 `live-model` 那一列（`harness/apps/harness/cordis.yml`，已驗過形狀）的 `config`。
 *
 * patch 對既有列是**整份替換 `config`**（`applyEntryPatches` 的淺層覆寫），所以夾具只想換 `baseUrl` 與重試的時候，
 * 不能只寫那幾格——#1372 之前夾具就是這樣寫的，SH、SV 系列跑的 `live-model` 少了出貨型錄、相容設定與逾時，
 * 名義上量「出貨設定」實際不是。
 */
export function shippedLiveModelConfig(): Record<string, unknown> {
  const row = composeEntries().find((entry) => entry.id === 'live-model');
  if (row?.config === undefined) throw new Error('出貨清單裡找不到 live-model 那一列');
  return structuredClone(row.config) as Record<string, unknown>;
}

/**
 * 夾具疊在出貨清單上的 `live-model` patch：**以出貨那一列為底**，只換 `baseUrl` 指向假端點，並把重試
 * （#1427 之後只剩 `retryPolicy.maxRetries` 一格）關成 0——重打會多出請求 body，比對要求主呼叫數等於
 * `model/start` 數。其餘（型錄、相容設定、逾時、`modelId`、可重試碼、退避）都留出貨值。
 *
 * @param extra - 接在 `live-model` 後面的其他 patch 列（例如 {@link LOW_SUMMARIZATION}）。
 * @param options.timeContext - `true` 時留著出貨的 `time-context` 那一列（驗時間讀數的測試用）；省略是關掉。
 */
export function liveModelPatch(
  baseUrl: string,
  extra: string,
  options: { readonly timeContext?: boolean } = {},
): string {
  const shipped = shippedLiveModelConfig();
  const retryPolicy = { ...(shipped['retryPolicy'] as Record<string, unknown>), maxRetries: 0 };
  const row = {
    id: 'live-model',
    config: { ...shipped, baseUrl, retryPolicy },
  };
  // `time-context` 關掉：兩次跑（不重啟與重啟）要逐位元組相同，而讀數帶牆鐘秒數（#1625，見 `withoutTimeContext`）。
  const off = options.timeContext === true ? '' : TIME_CONTEXT_OFF_PATCH_ROWS;
  return `${stringify([row])}${off}${optionalRowsFlagsText()}${HISTORY_SOURCE_PATCH_ROWS}${extra}\n`;
}

/**
 * 組裝點路徑：`createNexusAgent` + `runRepl`，非串流，日誌從記憶體裡的 `SessionRegistry` 取。
 * 呼叫端要自己用 `vi.stubEnv` 之類保證不碰真環境；這條路徑不讀金鑰。
 *
 * @param historySource - 省略就是 {@link HISTORY_SOURCE_UNDER_TEST}；給了就跑那一種（`state` 對 `log` 的位元組對照用）。
 */
export async function runAssembly(
  lines: string,
  script: Script,
  plugins: readonly PluginEntry[],
  summarization?: CreateNexusAgentOptions['summarization'],
  historySource: HistorySource = HISTORY_SOURCE_UNDER_TEST,
): Promise<Run> {
  const upstream = await fakeEndpoint(script, false);
  const root = await mkdtemp(join(tmpdir(), 'nexus-lh-'));
  await writeFile(join(root, 'AGENTS.md'), '使用者的代號是胡桃。');
  const historyShadow = createHistoryShadowTally();
  const { agent, commands, attachSession, dispose } = await createNexusAgent({
    historySource,
    historyShadow,
    model: model(upstream.baseURL),
    backend: new ContainedFilesystemBackend({ rootDir: root }),
    systemPrompt: '你是測試助手。',
    plugins: [...plugins],
    checkpointer: new MemorySaver(),
    ...(summarization !== undefined && { summarization }),
  });
  const sessions = new SessionRegistry('log-derived-history');
  const detach = attachSession(sessions);
  const input = new PassThrough();
  input.end(lines);
  try {
    await runRepl(
      agent,
      { input, output: new PassThrough() },
      { log: () => {}, error: () => {} },
      sessions.root,
      commands,
    );
  } finally {
    detach();
    await dispose();
    await upstream.close();
  }
  return finish(
    [...sessions.root.events],
    upstream.bodies,
    historySource === 'shadow' ? { shadow: historyShadow.counts() } : {},
  );
}

/** 出貨路徑之一：`runCli --live`（出貨清單、出貨設定、真的落盤），日誌從 root（`cli`）那一份讀回。 */
export async function runShippedCli(lines: string, script: Script, patchExtra = ''): Promise<Run> {
  const upstream = await fakeEndpoint(script, false);
  const home = await mkdtemp(join(tmpdir(), 'nexus-lh-home-'));
  const logs = await mkdtemp(join(tmpdir(), 'nexus-lh-logs-'));
  const workspace = await mkdtemp(join(tmpdir(), 'nexus-lh-ws-'));
  const cwd = await mkdtemp(join(tmpdir(), 'nexus-lh-cwd-'));
  await writeFile(join(workspace, 'AGENTS.md'), '使用者的代號是胡桃。');
  const patch = join(home, 'patch.yml');
  writeFileSync(patch, liveModelPatch(upstream.baseURL, patchExtra), { mode: 0o600 });
  const input = new PassThrough();
  input.end(lines);
  const shadowLines: string[] = [];
  try {
    await runCli({
      argv: ['--live', '--session-log', logs, '--workspace', workspace, '--patch', patch],
      cwd,
      env: { [HARNESS_HOME_ENV]: home },
      input,
      output: new PassThrough(),
      printer: {
        log: () => {},
        error: (line: string) => {
          if (line.startsWith('[歷史比對]')) shadowLines.push(line);
        },
      },
    });
  } finally {
    await upstream.close();
  }
  const sessions = await sessionsUnder(logs);
  // CLI 每次一個 run 目錄，root 的 id 固定是 `cli`。
  const root = sessions.find((session) => session.id === 'cli');
  if (root === undefined) {
    throw new Error(`root 日誌不在 ${logs} 底下：${sessions.map((s) => s.logPath).join(', ')}`);
  }
  return finish(root.events, upstream.bodies, { shadowLines });
}

/** 這一句人話之後，已經有一則收尾的 AI 訊息，而且對話回到 idle。 */
const answered = (text: string) => (state: ConversationState) => {
  const at = state.entries.findLastIndex((entry) => entry.kind === 'human' && entry.text === text);
  return (
    state.status === 'idle' &&
    at >= 0 &&
    state.entries.slice(at + 1).some((entry) => entry.kind === 'ai' && !entry.streaming)
  );
};

/**
 * 出貨路徑之二：`runServe --live`（web 走的串流路徑）。`phases` 每一段是一台 serve 的生命：
 * 那一台依序說完這幾句、等每一句收尾後關掉，下一段在**同一個日誌目錄**開一台新的並接著說——
 * 兩段以上就是「重啟後續接」。回的是 `alpha` 那條會話的整份日誌。
 */
export async function runServePhases(
  phases: readonly (readonly string[])[],
  script: Script,
  patchExtra = '',
  patchOptions: {
    readonly timeContext?: boolean;
    /** 每一段（從第二段起）開始前呼叫一次，參數是那一段的序號（從 1 起）：給需要在兩台 serve 之間推時鐘的測試。 */
    readonly beforePhase?: (index: number) => void;
    /**
     * 鍵是那一段的序號（同 `beforePhase`，從 1 起，第二台 serve 是 1）：那一段開始前把 patch 重寫成以這一份取代 `patchExtra` 的版本，
     * 給「兩台 serve 之間管理員改了設定」的測試。沒列到的段沿用上一段寫下的 patch。
     */
    readonly patchExtraAt?: Readonly<Record<number, string>>;
  } = {},
): Promise<Run> {
  const upstream = await fakeEndpoint(script, true);
  const home = await mkdtemp(join(tmpdir(), 'nexus-lh-home-'));
  const logs = await mkdtemp(join(tmpdir(), 'nexus-lh-logs-'));
  const patch = join(home, 'patch.yml');
  writeFileSync(patch, liveModelPatch(upstream.baseURL, patchExtra, patchOptions), {
    mode: 0o600,
  });
  const shadow: ShadowCounts[] = [];
  try {
    for (const [phaseIndex, texts] of phases.entries()) {
      if (phaseIndex > 0) patchOptions.beforePhase?.(phaseIndex);
      const extra = patchOptions.patchExtraAt?.[phaseIndex];
      if (phaseIndex > 0 && extra !== undefined) {
        writeFileSync(patch, liveModelPatch(upstream.baseURL, extra, patchOptions), {
          mode: 0o600,
        });
      }
      let running: RunningServe | undefined;
      try {
        running = (await runServe({
          argv: ['--port', '0', '--live', '--session-log', logs, '--patch', patch],
          log: () => undefined,
          env: { [HARNESS_HOME_ENV]: home },
        })) as RunningServe;
        const client = await serveClient(running);
        const events = await client.openEvents('alpha');
        let state = emptyConversation();
        for (const text of texts) {
          await client.runStart('alpha', text);
          if (phases.length === 1) {
            state = await foldTurn(events, state);
          } else {
            // 重啟後下行會先重放舊歷史，「root 收尾」那顆 frame 不一定是這一句的；
            // 改等：這一句人話之後有收尾的 AI 訊息，而且回到 idle。
            const deadline = Date.now() + 30_000;
            while (!answered(text)(state)) {
              if (Date.now() > deadline) throw new Error(`等不到「${text}」收尾`);
              const next = await events.next();
              if (next.done === true) throw new Error('下行在收尾之前斷了');
              state = reduceConversation(state, next.value);
            }
          }
        }
        await events.return?.(undefined);
      } finally {
        if (running !== undefined) shadow.push(running.historyShadow.counts());
        await running?.close();
      }
    }
  } finally {
    await upstream.close();
  }
  return finish(
    await sessionEventsOf(join(logs, projectKey(process.cwd())), 'alpha'),
    upstream.bodies,
    { shadow: addShadowCounts(shadow) },
  );
}

// ---------------------------------------------------------------------------
// 驅動式的 serve 跑法：子代理、核准、中止、插話、重啟（#1343）
// ---------------------------------------------------------------------------

export type ServeClient = Awaited<ReturnType<typeof serveClient>>;

/** 一份落盤的日誌：`id` 是 session id（子代理的帶 `/`），`file` 是相對日誌目錄的路徑，`events` 照 `seq`。 */
export interface LogFile {
  readonly id: string;
  readonly file: string;
  readonly events: SessionEvent[];
}

/** 驅動一台 serve 的人：說話、答核准、按停，並等 UI 狀態達標。 */
export interface DriverCtx {
  readonly client: ServeClient;
  readonly bodies: Body[];
  state(): ConversationState;
  /** 持續讀下行直到 `until(state)` 成立；逾時拋。 */
  fold(until: (state: ConversationState) => boolean, ms?: number): Promise<void>;
}

export interface DriverRun {
  /** 這一次的 harness home（`plugin-snapshot.json` 等落在它底下）。 */
  readonly home: string;
  /** 日誌目錄裡的每一份日誌（root 與各子代理）。 */
  readonly logs: LogFile[];
  readonly bodies: Body[];
  readonly mainBodies: Body[];
  /** 每一台 serve 的影子比對計數加起來，同 {@link Run.shadow}。只比 root 的呼叫；`log` 時沒有。 */
  readonly shadow?: ShadowCounts;
}

/** root 的日誌：id 沒有 `/`。 */
export const rootLogOf = (run: DriverRun): LogFile => {
  const root = run.logs.find((log) => !log.id.includes('/'));
  if (root === undefined)
    throw new Error(`找不到 root 日誌：${run.logs.map((l) => l.file).join(', ')}`);
  return root;
};

/** 子代理的日誌：id 有 `/`（背景的是 `<root>/bg-…`，前景的是 `<root>/tools:…`）。 */
export const childLogsOf = (run: DriverRun): LogFile[] =>
  run.logs.filter((log) => log.id.includes('/'));

async function readAllLogs(root: string): Promise<LogFile[]> {
  return (await sessionsUnder(root)).map((session) => ({
    id: session.id,
    file: session.logPath.slice(root.length),
    events: session.events,
  }));
}

/** 睡一下。給「等某件事在背景發生」用；能用 `fold` 等狀態的就不要用它。 */
export const settle = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 等到每個擁有者的主呼叫（{@link isMainCall}）都至少有預期的次數，或到 `ms` 為止。
 *
 * 背景子代理的後續呼叫、root 被叫醒再跑的一輪，何時發生看機器快慢，所以等次數，不睡固定時間。影子比對掛在組裝點，在請求送出之前就數了，
 * 所以主呼叫數到了，影子計數就到了；日誌要等回應寫完，仍靠 {@link runServeDriver} 收尾的那一小段睡眠。
 * **到期不拋**：回 `false`，讓呼叫端接著往下，由斷言用「次數不對」講哪裡不對，不把測試整支的逾時吃掉。
 *
 * @param bodies - 假端點收到的全部請求（{@link DriverCtx.bodies}）。
 * @param expected - 擁有者 → 預期的主呼叫次數，鍵與 `ownerOf` 的回傳值同一套。
 * @param ownerOf - 一個請求屬於哪個擁有者。
 * @param ms - 最久等多久。
 * @returns 每個擁有者都到了就是 `true`。
 */
export async function waitForMainCalls(
  bodies: readonly Body[],
  expected: Readonly<Record<string, number>>,
  ownerOf: (body: Body) => string,
  ms: number,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    const seen: Record<string, number> = {};
    for (const body of bodies) {
      if (isMainCall(body)) seen[ownerOf(body)] = (seen[ownerOf(body)] ?? 0) + 1;
    }
    if (Object.entries(expected).every(([owner, n]) => (seen[owner] ?? 0) >= n)) return true;
    if (Date.now() >= deadline) return false;
    await settle(50);
  }
}

/** 收尾的 AI 訊息至少有 `n` 則。 */
export const aiDone = (n: number) => (state: ConversationState) =>
  state.entries.filter((entry) => entry.kind === 'ai' && !entry.streaming).length >= n;

/** 回到 idle、而且畫面上已經有東西。 */
export const idleWithContent = (state: ConversationState) =>
  state.status === 'idle' && state.entries.length > 0;

/**
 * 比 {@link runServePhases} 更自由的 serve 跑法：`drivers` 每一個是一台 serve 的生命，由呼叫端自己決定說什麼、答什麼、
 * 何時按停；多個 driver 共用同一個日誌目錄，就是重啟後續接。回的是**整個日誌目錄**（含子代理）。
 *
 * 主呼叫分不出是 root 還是子代理的：呼叫端的腳本要自己在 prompt 裡放記號，比對時用 {@link Body} 的第一則使用者訊息分流。
 */
export async function runServeDriver(
  drivers: ((ctx: DriverCtx) => Promise<void>) | readonly ((ctx: DriverCtx) => Promise<void>)[],
  script: Script,
  patchExtra = '',
  patchOptions: { readonly timeContext?: boolean } = {},
  hold?: (body: Body) => boolean,
): Promise<DriverRun> {
  const list = typeof drivers === 'function' ? [drivers] : drivers;
  const upstream = await fakeEndpoint(script, true, hold);
  const home = await mkdtemp(join(tmpdir(), 'nexus-lh-home-'));
  const logs = await mkdtemp(join(tmpdir(), 'nexus-lh-logs-'));
  const patch = join(home, 'patch.yml');
  writeFileSync(patch, liveModelPatch(upstream.baseURL, patchExtra, patchOptions), {
    mode: 0o600,
  });
  const shadow: ShadowCounts[] = [];
  try {
    for (const driver of list) {
      let running: RunningServe | undefined;
      try {
        running = (await runServe({
          argv: ['--port', '0', '--live', '--session-log', logs, '--patch', patch],
          log: () => undefined,
          env: { [HARNESS_HOME_ENV]: home },
        })) as RunningServe;
        const client = await serveClient(running);
        const events: AsyncGenerator<WireEvent, void, undefined> = await client.openEvents('alpha');
        let state = emptyConversation();
        const fold: DriverCtx['fold'] = async (until, ms = 20_000) => {
          const deadline = Date.now() + ms;
          while (!until(state)) {
            const left = deadline - Date.now();
            if (left <= 0) throw new Error('fold 等太久了');
            const next = await Promise.race([
              events.next(),
              new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), left)),
            ]);
            if (next === 'timeout') throw new Error('fold 等太久了');
            if (next.done === true) throw new Error('下行在達標之前斷了');
            state = reduceConversation(state, next.value);
          }
        };
        await driver({ client, bodies: upstream.bodies, state: () => state, fold });
        // 讓最後一批事件落盤。
        await settle(600);
        await events.return?.(undefined);
      } finally {
        if (running !== undefined) shadow.push(running.historyShadow.counts());
        await running?.close();
      }
    }
  } finally {
    await upstream.close();
  }
  return {
    home,
    logs: await readAllLogs(logs),
    bodies: upstream.bodies,
    mainBodies: upstream.bodies.filter(isMainCall),
    ...(HISTORY_SOURCE_UNDER_TEST === 'shadow' && { shadow: addShadowCounts(shadow) }),
  };
}
