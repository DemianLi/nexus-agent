/**
 * 摘要之後主請求的前綴快取探針（`eval:summary-fidelity --probe`）。
 *
 * 第 k 次摘要（k ≥ 2）之後送一對只生成一個 token 的請求：實驗組是摘要器交下去的那一串接罐頭回覆與固定探針句，
 * 對照組只把 `<index>` 第一筆的第一個字元換掉、長度不變。兩組的前綴快取命中差就是舊索引那一段省下的量。
 *
 * 舊索引靠前面送過的請求暖進快取：重播形狀的摘要呼叫（系統訊息與原訊息），k ≥ 3 時再加上一次的探針。
 */

import { HumanMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import { estimateTextTokens, retryModelCall, SUMMARY_ENTRY_INSTRUCTION } from '@nexus/core';
import type { StreamRetryOptions } from '@nexus/core';

/** 接在探針串最後的使用者訊息。兩組用同一句。 */
export const PROBE_PROMPT = 'Reply with OK.';

/** 端點的快取命中以這麼多個 token 為一格。 */
export const CACHE_BLOCK_TOKENS = 64;

/**
 * 對照組換上去的字元。整次執行裡每一對各用一個：換過的字元已經進了快取，重用的話對照組會跟著命中它後面的索引。
 * 索引第一個字元是指標的 `[`，所以這裡每一個都跟原字元不同。
 */
const CONTROL_MARKS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** 一次執行（所有輪合計）最多幾對探針。 */
export const PROBE_MAX_PAIRS = CONTROL_MARKS.length;

/** 一個探針請求量到的東西。 */
export interface ProbeReading {
  /** 端點沒回快取細節時是 `undefined`，不當 0。 */
  readonly cacheReadTokens: number | undefined;
  /** 成功那一次嘗試的耗時，不含重試退避。 */
  readonly durationMs: number;
}

export interface SummaryProbe {
  /** 第幾次摘要之後，從 1 起。 */
  readonly summary: number;
  readonly first: 'experiment' | 'control';
  readonly experiment: ProbeReading;
  readonly control: ProbeReading;
  /** 舊索引的 token 數（本機 o200k 估算，不是端點的分詞器），向下取到 {@link CACHE_BLOCK_TOKENS} 的倍數。 */
  readonly theoreticalTokens: number;
}

/** 摘要那一步的一次模型呼叫。 */
export interface SummaryCallReading {
  readonly kind: 'entry' | 'state';
  readonly cacheReadTokens: number | undefined;
}

export type ProbeSend = (messages: readonly BaseMessage[]) => Promise<ProbeReading>;

interface Invocable {
  invoke(input: BaseMessage[], options?: unknown): Promise<unknown>;
}

/** 回覆上端點報的快取讀；沒報回 `undefined`。 */
export function cacheReadOf(reply: unknown): number | undefined {
  return (reply as { usage_metadata?: { input_token_details?: { cache_read?: number } } })
    .usage_metadata?.input_token_details?.cache_read;
}

/**
 * @param model - 輸出上限設成 1 的模型。
 * @param retry - 傳輸重試政策。
 */
export function createProbeSend(model: unknown, retry: StreamRetryOptions): ProbeSend {
  return (messages) =>
    retryModelCall(retry, {}, async () => {
      const startedAt = performance.now();
      const reply = await (model as Invocable).invoke([...messages]);
      return {
        cacheReadTokens: cacheReadOf(reply),
        durationMs: Math.round(performance.now() - startedAt),
      };
    });
}

/** 包一層摘要模型，把每次有回覆的呼叫的快取讀記進 `calls`。摘要器只讀 `profile`、叫 `invoke`。 */
export function recordSummaryCalls(model: unknown, calls: SummaryCallReading[]): unknown {
  return {
    profile: (model as { profile?: unknown }).profile,
    invoke: async (input: BaseMessage[], options?: unknown) => {
      const reply = await (model as Invocable).invoke(input, options);
      const last = input.at(-1)?.content;
      calls.push({
        kind:
          typeof last === 'string' && last.includes(SUMMARY_ENTRY_INSTRUCTION) ? 'entry' : 'state',
        cacheReadTokens: cacheReadOf(reply),
      });
      return reply;
    },
  };
}

/**
 * 對照組：把摘要訊息裡 `<index>\n` 後的第一個字元換成第 `pair` 個對照字元，其餘訊息原樣。
 *
 * @throws {Error} 串裡沒有帶索引的摘要訊息，或 `pair` 超出可用的字元。
 */
export function controlMessages(messages: readonly BaseMessage[], pair: number): BaseMessage[] {
  const mark = CONTROL_MARKS[pair];
  if (mark === undefined) throw new Error(`探針超過 ${PROBE_MAX_PAIRS} 對，對照字元用完了`);
  const at = messages.findIndex(
    (message) => message.additional_kwargs?.['lc_source'] === 'summarization',
  );
  const content = messages[at]?.content;
  const open = '<index>\n';
  if (typeof content !== 'string' || !content.includes(open)) {
    throw new Error('探針串裡沒有帶 <index> 的摘要訊息');
  }
  const offset = content.indexOf(open) + open.length;
  const changed = new HumanMessage({
    content: content.slice(0, offset) + mark + content.slice(offset + 1),
    additional_kwargs: messages[at]!.additional_kwargs,
  });
  return messages.map((message, index) => (index === at ? changed : message));
}

export function theoreticalCachedTokens(indexText: string): number {
  return Math.floor(estimateTextTokens(indexText) / CACHE_BLOCK_TOKENS) * CACHE_BLOCK_TOKENS;
}

/**
 * 送一對探針，兩組一前一後。第偶數次摘要先送實驗組，第奇數次先送對照組。
 *
 * @param messages - 實驗組的整串。
 */
export async function probePair(
  send: ProbeSend,
  messages: readonly BaseMessage[],
  input: { readonly summary: number; readonly pair: number; readonly previousIndexText: string },
): Promise<SummaryProbe> {
  const control = controlMessages(messages, input.pair);
  const first = input.summary % 2 === 0 ? 'experiment' : 'control';
  const early = await send(first === 'experiment' ? messages : control);
  const late = await send(first === 'experiment' ? control : messages);
  return {
    summary: input.summary,
    first,
    experiment: first === 'experiment' ? early : late,
    control: first === 'experiment' ? late : early,
    theoreticalTokens: theoreticalCachedTokens(input.previousIndexText),
  };
}
