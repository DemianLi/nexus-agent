/**
 * 模型呼叫前後的兩條環境通道（`AsyncLocalStorage`）。**通道本身住在這裡，讀值與開範圍的是 `@nexus/core`**：
 * adapter（`fetch` 層）呼叫 {@link beginAttemptReport}、{@link streamFailureReporter}，core 的起訖紀錄器與重試層用
 * {@link runWithAttemptReports}、{@link runWithStreamFailureSink} 開範圍、接住回報。範圍外兩者都是空操作。
 *
 * @module
 */

import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * adapter 在一次請求裡看到的供應商用量，三個數字**原樣、還沒驗**（驗的是讀它的那一側）。
 */
export interface AttemptUsage {
  /** 供應商報的 prompt 總數，**含**下面兩格（OpenAI 相容端點的 `prompt_tokens`）。 */
  readonly inputTokens: unknown;
  readonly outputTokens: unknown;
  readonly totalTokens: unknown;
  /** `prompt_tokens_details.cached_tokens`；供應商沒報（缺欄或 `null`）就不放 key。 */
  readonly cacheReadTokens?: unknown;
  /** `prompt_tokens_details.cache_write_tokens`；供應商沒報（缺欄或 `null`）就不放 key。 */
  readonly cacheWriteTokens?: unknown;
}

/** 一次串流失敗，由 adapter（fetch 那一層）在看到的當下回報。 */
export interface StreamFailure {
  /**
   * 失敗的種類，照 dsh 的碼：`TIMEOUT`（停住）、`TRANSPORT`（斷線）、`EMPTY_RESPONSE`、`RATE_LIMIT`、`SERVER`，
   * 其餘取 HTTP 狀態（`HTTP_<n>`）或供應商碼。**重打與否只看它**。
   */
  readonly code: string;
  /** 供應商給的 HTTP 狀態（串流內的錯誤信封帶得出來時）。 */
  readonly status?: number;
  /** 供應商要求的等待（毫秒，來自 `retry-after`）。 */
  readonly retryAfterMs?: number;
  /** 供應商的請求編號（回應標頭，非空字串才帶）。 */
  readonly requestId?: string;
}

/** 開一格新的用量格，交回餵它的函式。 */
export type BeginAttemptReport = () => (usage: AttemptUsage) => void;

const attemptReports = new AsyncLocalStorage<BeginAttemptReport>();
const failureSinks = new AsyncLocalStorage<(failure: StreamFailure) => void>();

/** 在 `call` 的範圍裡讓 {@link beginAttemptReport} 交回 `begin()` 開出來的函式。 */
export function runWithAttemptReports<T>(begin: BeginAttemptReport, call: () => T): T {
  return attemptReports.run(begin, call);
}

/** 在 `call` 的範圍裡讓 {@link streamFailureReporter} 交回 `sink`。 */
export function runWithStreamFailureSink<T>(
  sink: (failure: StreamFailure) => void,
  call: () => T,
): T {
  return failureSinks.run(sink, call);
}

/**
 * adapter 在**每次請求開跑**時呼叫，換來一個回報函式：請求的串流裡看到供應商的用量就用它回報。
 * 串流是之後才被讀的，那時已經不在這個範圍的 `AsyncLocalStorage` 裡，所以請求開跑時就要拿住；重試的下一次請求會換一格新的。
 *
 * @returns 回報函式（後到的覆蓋先到的）；範圍外是 `undefined`，呼叫端不回報。
 */
export function beginAttemptReport(): ((usage: AttemptUsage) => void) | undefined {
  return attemptReports.getStore()?.();
}

/**
 * 取得「回報這一次嘗試的串流失敗」的函式，**綁在呼叫當下的範圍上**：要在 `fetch` 被呼叫的當下就拿住，之後不論從哪裡回報都落在這一次嘗試上。
 * 同一次嘗試回報多次時以第一次為準（由開範圍的一側決定）。範圍外拿到的是空操作。
 */
export function streamFailureReporter(): (failure: StreamFailure) => void {
  return failureSinks.getStore() ?? noop;
}

function noop(): void {
  // 範圍外：沒有人在聽。
}
