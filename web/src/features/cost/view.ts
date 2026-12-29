/**
 * 成本分頁的算法：合計、下限、百分比、比例條的段。純函式，投影（`token-meter-view.ts`）與總帳兩條路共用。
 *
 * **口徑不在這裡**，在 `docs/reference/usage-pages.md` 與畫面的「數字怎麼算」。
 *
 * @module
 */

import type { TokenMeterSpan, TokenMeterTurn, TokenMeterView } from '@nexus/wire';

import { USAGE_TINT } from '@/features/cost/context-bar';
import type { BarSegment } from '@/features/cost/context-bar';
import { usageBuckets } from '@/shared/lib/usage-view';
import type { UsageBuckets } from '@/shared/lib/usage-view';

/** 一段的 token 合計：有完整合計就用它，沒有就各桶相加。 */
export const spanTotal = (span: TokenMeterSpan): number =>
  span.totalTokens ?? usageBuckets(span).total;

/** 合計那一格的口徑鍵。 */
export function totalField(span: TokenMeterSpan): string {
  if (span.totalTokens !== undefined) return 'totalTokens';
  return usageBuckets(span).cacheInInput ? 'tokensTotal' : 'tokensTotalBuckets';
}

/**
 * 這一段的 token 是不是只能當下限：有呼叫沒報用量、收尾了的輪證不出準數，或舊 server 沒送完整合計又缺快取桶。
 * 一次呼叫都沒有、也沒有任何 token 的輪（開了就被擋下）沒有東西會少算。還沒收尾的輪照已經回報的算。
 */
export function isLowerBound(span: TokenMeterSpan | TokenMeterTurn): boolean {
  if (span.unknownSteps > 0) return true;
  const proven = (span as TokenMeterTurn).tokensProven;
  if (proven === false && (span.steps > 0 || spanTotal(span) > 0)) return true;
  const buckets = usageBuckets(span);
  return (
    proven !== true &&
    span.totalTokens === undefined &&
    !buckets.cacheInInput &&
    span.steps > 0 &&
    (buckets.cacheRead === undefined || buckets.cacheWrite === undefined)
  );
}

/**
 * **能不能寫百分比只看這一個**：回 `undefined` 才寫。回一句話就是資料不全，整頁不寫百分比、總用量標下限。
 */
export function usageGap(meter: TokenMeterView): string | undefined {
  const missing: string[] = [];
  const add = (where: string, span: TokenMeterSpan) => {
    if (!isLowerBound(span)) return;
    missing.push(
      span.unknownSteps > 0
        ? `${where}有 ${span.unknownSteps} 次模型呼叫沒有回報用量`
        : `${where}的用量證不出準數`,
    );
  };
  if (meter.earlier !== undefined) add(`更早的 ${meter.earlier.turns} 輪`, meter.earlier);
  for (const turn of meter.turns) add(`第 ${turn.index + 1} 輪`, turn);
  add('不在任何一輪裡的部分', meter.outside);
  if (missing.length === 0 && meter.session.unknownSteps > 0) add('這條對話', meter.session);
  if (missing.length === 0) return undefined;
  return `${missing.join('、')}，實際會更多，所以不算百分比。`;
}

/** 最大餘數法：各份分成整數百分比，加起來剛好 100。合計是 0 就全是 0。 */
export function shares(parts: readonly number[]): readonly number[] {
  const sum = parts.reduce((a, b) => a + b, 0);
  if (sum <= 0) return parts.map(() => 0);
  const exact = parts.map((part) => (part * 100) / sum);
  const out = exact.map(Math.floor);
  const rest = 100 - out.reduce((a, b) => a + b, 0);
  exact
    .map((value, i) => [value - out[i]!, i] as const)
    .sort((a, b) => b[0] - a[0] || a[1] - b[1])
    .slice(0, rest)
    .forEach(([, i]) => (out[i] = out[i]! + 1));
  return out;
}

/** 分到 0 但其實不是 0 的寫「<1%」。 */
export const shareText = (share: number, tokens: number): string =>
  share === 0 && tokens > 0 ? '<1%' : `${share}%`;

/** 生摘要那幾次的 token（另列，不在總用量裡）。 */
export const summaryTokens = (span: TokenMeterSpan): number =>
  span.summaryInputTokens +
  span.summaryOutputTokens +
  (span.summaryCacheReadTokens ?? 0) +
  (span.summaryCacheWriteTokens ?? 0);

/** 快取讀沒記（或舊 server 的輸入本來就含快取）：分不出各桶，不畫分色。 */
export const cacheSplitUnknown = (buckets: UsageBuckets): boolean =>
  buckets.cacheInInput || buckets.cacheRead === undefined;

/**
 * 快取寫要畫多少。有呼叫沒回報快取寫時那一桶整格缺席，但合計仍含其他呼叫報的：快取讀有記時，合計扣掉輸入、快取讀、
 * 輸出剩下的就是它，各行才加得回總用量。
 */
export function cacheWriteShown(buckets: UsageBuckets, total: number): number {
  if (buckets.cacheInInput) return 0;
  if (buckets.cacheWrite !== undefined || buckets.cacheRead === undefined) {
    return buckets.cacheWrite ?? 0;
  }
  return Math.max(0, total - buckets.input - buckets.cacheRead - buckets.output);
}

/** 比例條的段。分不出各桶時整條一段。 */
export function barSegments(
  buckets: UsageBuckets,
  total: number,
  mono: boolean,
): readonly BarSegment[] {
  if (mono || cacheSplitUnknown(buckets)) {
    return [{ key: 'total', tokens: total, tint: USAGE_TINT.input }];
  }
  return [
    { key: 'input', tokens: buckets.input, tint: USAGE_TINT.input },
    { key: 'cacheRead', tokens: buckets.cacheRead ?? 0, tint: USAGE_TINT.cacheRead },
    { key: 'cacheWrite', tokens: cacheWriteShown(buckets, total), tint: USAGE_TINT.cacheWrite },
    { key: 'output', tokens: buckets.output, tint: USAGE_TINT.output },
  ];
}

export interface UsageLine {
  readonly key: keyof typeof USAGE_TINT;
  readonly field: string;
  readonly label: string;
  /** `undefined`＝沒記。 */
  readonly tokens: number | undefined;
  readonly share: string | undefined;
}

/**
 * 總用量底下那幾行。`withShare` 是呼叫端過了 {@link usageGap} 之後的答案；快取沒記時一律不寫百分比。
 * 快取寫大於 0 才多一行。
 */
export function usageLines(
  buckets: UsageBuckets,
  total: number,
  withShare: boolean,
): readonly UsageLine[] {
  const write = cacheWriteShown(buckets, total);
  const writeField = buckets.cacheWrite === undefined ? 'cacheWriteReported' : 'cacheWriteTokens';
  const lines: (readonly [UsageLine['key'], string, string, number | undefined])[] = [
    ['input', buckets.cacheInInput ? 'inputTokens' : 'uncachedInputTokens', '輸入', buckets.input],
    ...(buckets.cacheInInput
      ? []
      : [['cacheRead', 'cacheReadTokens', '快取讀', buckets.cacheRead] as const]),
    ...(write > 0 ? [['cacheWrite', writeField, '快取寫', write] as const] : []),
    ['output', 'outputTokens', '輸出', buckets.output],
  ];
  const percent =
    withShare && !cacheSplitUnknown(buckets)
      ? shares(lines.map(([, , , tokens]) => tokens ?? 0))
      : undefined;
  return lines.map(([key, field, label, tokens], i) => ({
    key,
    field,
    label,
    tokens,
    share: percent === undefined ? undefined : shareText(percent[i]!, tokens ?? 0),
  }));
}
