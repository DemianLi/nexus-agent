/**
 * 這條對話累計燒了多少上線的形狀（[#574](https://github.com/DemianLi/nexus-agent/issues/574)、
 * [#3356](https://github.com/DemianLi/nexus-agent/issues/3356)）：token 總帳與會話統計。
 *
 * 照 dsh 的兩個投影：`tokenUsage`（`packages/llm/token-meter/src/usage-projection.ts`）與 `sessionStats`
 * （`packages/session/session-stats/src/projection.ts`），SHA `477b4f4`。兩個都是**讀整份 root 日誌折出來的**、
 * 值是整個投影、後到的取代先到的。dsh 的 `StatsPills` 讀的是它們，不是畫面：畫面分頁載入、會被摘要改寫，從畫面上
 * 加會算錯（它自己的註解，`packages/client/ui-chat/src/client/chat/StatsPills.tsx:41-52`）。
 *
 * | 投影 key | view | 折自 root 日誌的 |
 * | --- | --- | --- |
 * | {@link USAGE_LEDGER_PROJECTION} | {@link WireTokenUsage} | 每一顆 `model/usage` |
 * | {@link STATS_LEDGER_PROJECTION} | {@link WireSessionStats} | 輪、模型呼叫、工具呼叫的起訖，與每次呼叫的首字時刻、用量 |
 *
 * 折疊本身是 `@nexus/core` 的兩個單元（`token-usage.ts`、`session-stats.ts`），由宿主註冊
 * （`harness/apps/harness/src/session-totals-host.ts`），不在出貨清單上、關不掉。
 *
 * ## 載體：`projection` frame
 *
 * 跟別的投影同一種 frame、同一格 `ConversationState.projections[key]`（`projection.ts`）。**即時與歷史是同一個折疊器**
 * （`createProjectionFold`）：即時的變更經投影的合併視窗送出，歷史的最新一頁帶每個單元的現值。
 * 單元拋錯時照投影的圍堵語意停用、送 `failed`，{@link tokenUsageOf}、{@link sessionStatsOf} 回 `null`，畫面當作沒有資料。
 *
 * ## 讀的那一側
 *
 * {@link tokenUsageOf}、{@link sessionStatsOf} 照 `(key, version)` 閘門讀：沒有、`failed`、版本不是
 * {@link USAGE_LEDGER_VERSION}／{@link STATS_LEDGER_VERSION}、任何一格不是非負整數，一律 `null`（整顆不收，不收一半）。
 * **view 還是初值（全部 0、沒有快取格）也回 `null`**：一條還沒叫過模型的 thread 沒有帳可看。投影的最新一頁一定送每個單元
 * 的值（包括初值），所以「沒有」與「初值」在這裡併成同一件事，畫面不會因為重新整理而多出一個「0 token」。
 *
 * ## 總量由讀的那一側加
 *
 * 不送總量：dsh 的 `StatsPills` 也是自己把各桶加起來（`:241-242`）。四桶互不重疊（[#724](https://github.com/DemianLi/nexus-agent/issues/724)，見 {@link WireTokenUsage}）：
 * `inputTokens` 是未快取輸入，整筆帳要把快取讀、快取寫與 `outputTokens` 一起加；日誌沒記快取的部分缺席而不是 0。
 *
 * ## 版本號另寫一份
 *
 * wire 不 import `@nexus/core` 的值（web 會打包這個套件），所以 {@link USAGE_LEDGER_VERSION}、{@link STATS_LEDGER_VERSION}
 * 與單元的 `stateVersion` 各存一份，由 `harness/apps/harness/src/session-totals-wire.test.ts` 釘住相等。
 *
 * @module
 */

import type { WireProjection } from './projection.js';

/** `token-usage` 投影的 key。與 `@nexus/core` 的 `tokenUsageUnit.key` 相同（測試釘住）。 */
export const USAGE_LEDGER_PROJECTION = 'token-usage';
/** `token-usage` 投影的 `stateVersion`：單元的折疊語意或 view 形狀一變就升，讀的這一側也要跟著認。 */
export const USAGE_LEDGER_VERSION = 3;

/** `session-stats` 投影的 key。與 `@nexus/core` 的 `sessionStatsUnit.key` 相同（測試釘住）。 */
export const STATS_LEDGER_PROJECTION = 'session-stats';
/** `session-stats` 投影的 `stateVersion`。 */
export const STATS_LEDGER_VERSION = 2;

/** `token-usage` 投影的 view（{@link tokenUsageOf} 讀出來的樣子）。 */
export interface WireTokenUsage {
  /**
   * root 每一次模型呼叫的**未快取**輸入 token 加總，照 dsh 的 `tokenUsage` 投影（四桶互不重疊）。
   */
  readonly inputTokens: number;
  /** root 每一次回應的 token 數加總。 */
  readonly outputTokens: number;
  /**
   * 以下三格是 [#724](https://github.com/DemianLi/nexus-agent/issues/724) 的快取分桶，照 dsh 的投影名
   * （`packages/llm/token-meter/src/usage-projection.ts:21-25`，`5badb150`），四桶互不重疊——未快取的輸入、快取讀、快取寫、輸出。
   *
   * `uncachedInputTokens` **永遠等於 {@link inputTokens}，{@link tokenUsageOf} 每次都補**。
   *
   * **快取兩格缺席是「沒記」，不是 0**：舊日誌、供應商沒報快取細節的呼叫都沒有，畫面要把「沒記」與「0」分開
   * （快取命中率的分母不能混進沒記的）。
   */
  readonly uncachedInputTokens?: number;
  /** 命中快取、從快取讀出來的輸入 token 加總。缺席＝沒記。 */
  readonly cacheReadTokens?: number;
  /** 寫進快取的輸入 token 加總。缺席＝沒記。 */
  readonly cacheWriteTokens?: number;
}

/** `session-stats` 投影的 view（{@link sessionStatsOf} 讀出來的樣子）。 */
export interface WireSessionStats {
  /** 至少叫過一次模型的輪。核准之後接著跑的那一段併回前一輪。 */
  readonly turns: number;
  /** 結束了的 root 模型呼叫——完成、失敗、中止都算。 */
  readonly steps: number;
  /** 模型呼叫的牆鐘總和，ms。 */
  readonly llmMs: number;
  /** 工具呼叫的牆鐘總和，ms。核准的等待不算。 */
  readonly toolMs: number;
  /** 首字延遲總和，ms。以下四格**缺席是「沒記」，不是 0**：舊日誌、非串流的呼叫、只叫工具的回覆都沒有首字。 */
  readonly ttftMs?: number;
  /** 算進 `ttftMs` 的呼叫數，與它同在同缺。平均首字延遲＝兩者相除。 */
  readonly ttftSteps?: number;
  /** 首字之後到呼叫結束的總和，ms。只算有首字、有用量、正常回來的呼叫。 */
  readonly decodeMs?: number;
  /** 算進 `decodeMs` 的那些呼叫的輸出 token 總和，與它同在同缺。 */
  readonly decodeTokens?: number;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** 同在同缺的一對選填格：都缺是 `undefined`；都是非負整數交回兩個值；其餘（只有一格、形狀不對）是 `null`。 */
function optionalPair(a: unknown, b: unknown): readonly [number, number] | null | undefined {
  if (a === undefined && b === undefined) return undefined;
  return isCount(a) && isCount(b) ? [a, b] : null;
}

function gatedView(
  projections: Readonly<Record<string, WireProjection>>,
  key: string,
  version: number,
): unknown {
  const projection = projections[key];
  if (projection === undefined || projection.failed === true || projection.version !== version) {
    return undefined;
  }
  return projection.view;
}

/**
 * 讀 root（或一個子代理那一頁）的 token 總帳。
 *
 * @param projections - `ConversationState.projections`。
 * @returns 沒有、拋過、版本不認得、形狀不對、或還是初值（兩格 0、快取兩格缺席）就是 `null`。
 */
export function tokenUsageOf(
  projections: Readonly<Record<string, WireProjection>>,
): WireTokenUsage | null {
  const view = gatedView(projections, USAGE_LEDGER_PROJECTION, USAGE_LEDGER_VERSION);
  if (typeof view !== 'object' || view === null) return null;
  const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = view as Record<
    string,
    unknown
  >;
  if (!isCount(inputTokens) || !isCount(outputTokens)) return null;
  for (const optional of [cacheReadTokens, cacheWriteTokens]) {
    if (optional !== undefined && !isCount(optional)) return null;
  }
  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined
  ) {
    return null;
  }
  return {
    inputTokens,
    outputTokens,
    uncachedInputTokens: inputTokens,
    ...(isCount(cacheReadTokens) ? { cacheReadTokens } : {}),
    ...(isCount(cacheWriteTokens) ? { cacheWriteTokens } : {}),
  };
}

/**
 * 讀 root（或一個子代理那一頁）的會話統計。
 *
 * @param projections - `ConversationState.projections`。
 * @returns 沒有、拋過、版本不認得、形狀不對、或還是初值（四格 0）就是 `null`。
 */
export function sessionStatsOf(
  projections: Readonly<Record<string, WireProjection>>,
): WireSessionStats | null {
  const view = gatedView(projections, STATS_LEDGER_PROJECTION, STATS_LEDGER_VERSION);
  if (typeof view !== 'object' || view === null) return null;
  const { turns, steps, llmMs, toolMs, ttftMs, ttftSteps, decodeMs, decodeTokens } = view as Record<
    string,
    unknown
  >;
  if (!isCount(turns) || !isCount(steps) || !isCount(llmMs) || !isCount(toolMs)) return null;
  const ttft = optionalPair(ttftMs, ttftSteps);
  const decode = optionalPair(decodeMs, decodeTokens);
  if (ttft === null || decode === null) return null;
  if (turns === 0 && steps === 0 && llmMs === 0 && toolMs === 0) return null;
  return {
    turns,
    steps,
    llmMs,
    toolMs,
    ...(ttft === undefined ? {} : { ttftMs: ttft[0], ttftSteps: ttft[1] }),
    ...(decode === undefined ? {} : { decodeMs: decode[0], decodeTokens: decode[1] }),
  };
}

/**
 * 輸出速度，token／秒：`decodeTokens ÷ decodeMs`。
 *
 * @returns 沒記、或解碼時間是 0 是 `undefined`。
 */
export function outputTokensPerSecondOf({
  decodeMs,
  decodeTokens,
}: WireSessionStats): number | undefined {
  if (decodeMs === undefined || decodeTokens === undefined || decodeMs === 0) return undefined;
  return (decodeTokens * 1000) / decodeMs;
}
