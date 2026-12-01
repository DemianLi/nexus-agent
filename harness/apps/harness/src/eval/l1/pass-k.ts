export type TrialsByCase = ReadonlyMap<string, readonly boolean[]>;

/** pass^k 的無偏估計：n 次裡成功 c 次，連跑 k 次全成功。 */
export function passHatK(n: number, c: number, k: number): number {
  if (k < 1 || n < k) throw new RangeError(`passHatK 要 1 ≤ k ≤ n，收到 n=${n} k=${k}`);
  if (c < k) return 0;
  let value = 1;
  for (let i = 0; i < k; i += 1) value *= (c - i) / (n - i);
  return value;
}

function successes(trials: readonly boolean[]): number {
  return trials.filter(Boolean).length;
}

export function mean(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** 完成率：各題成功率的平均（每題等權）。沒有任何有效取樣是 `undefined`。 */
export function completionRate(trials: TrialsByCase): number | undefined {
  const rates = [...trials.values()]
    .filter((list) => list.length > 0)
    .map((list) => successes(list) / list.length);
  return rates.length === 0 ? undefined : mean(rates);
}

/** pass^k 曲線，k = 1…K。第 k 項只算 `n ≥ k` 的題；沒有題的那一項是 `undefined`。 */
export function passCurve(trials: TrialsByCase, maxK: number): (number | undefined)[] {
  const curve: (number | undefined)[] = [];
  for (let k = 1; k <= maxK; k += 1) {
    const values = [...trials.values()]
      .filter((list) => list.length >= k)
      .map((list) => passHatK(list.length, successes(list), k));
    curve.push(values.length === 0 ? undefined : mean(values));
  }
  return curve;
}

function sampleSd(values: readonly number[]): number {
  if (values.length < 2) return 0;
  const m = mean(values);
  return Math.sqrt(values.reduce((sum, v) => sum + (v - m) ** 2, 0) / (values.length - 1));
}

export const Z_ONE_SIDED_95 = 1.645;

export interface DeltaEstimate {
  /** 門檻：新版完成率不得比基準線低超過這個數。 */
  readonly delta: number;
  readonly cases: number;
  /** 進來的題裡最少的有效取樣數。 */
  readonly samplesPerCase: number;
  /** 半組差 d_i 的樣本標準差。 */
  readonly halfSplitSd: number;
  /** 兩個完整執行的完成率差的標準誤。 */
  readonly standardError: number;
  /** 變異太小，改用「一次取樣」的下限。 */
  readonly floored: boolean;
}

/**
 * 從基準線的變異算 Δ：**兩版提示詞其實一樣好時，量到的完成率差有多大是雜訊**。題目兩版都一樣，所以題目間的差異會抵銷，剩下的只有每題的取樣雜訊。
 *
 * 每題的取樣依序分成奇數次與偶數次兩半，各算完成率，差 d_i = p_奇 − p_偶（各約 K/2 次）。
 * 兩個各 K 次的完整執行相比，每題差的變異是半組差的一半（半組平均的變異是 2σ²/K，差是 4σ²/K；整組是 2σ²/K），所以
 * `SE = sd(d) / √2 / √N`（N 題），單尾 95%：`Δ = 1.645 × SE`。至少是 `1 / (N × K)`——一次取樣的份量，免得變異剛好為零時門檻縮成零。
 *
 * @throws {RangeError} 沒有任何一題有至少 2 次有效取樣。
 */
export function deriveDelta(trials: TrialsByCase): DeltaEstimate {
  const usable = [...trials.values()].filter((list) => list.length >= 2);
  if (usable.length === 0) throw new RangeError('每題至少要 2 次有效取樣才估得出變異');
  const diffs = usable.map((list) => {
    const odd = list.filter((_, at) => at % 2 === 0);
    const even = list.filter((_, at) => at % 2 === 1);
    return successes(odd) / odd.length - successes(even) / even.length;
  });
  const sd = sampleSd(diffs);
  const se = sd / Math.SQRT2 / Math.sqrt(usable.length);
  const samples = Math.min(...usable.map((list) => list.length));
  const floor = 1 / (usable.length * samples);
  const raw = Z_ONE_SIDED_95 * se;
  return {
    delta: Math.max(raw, floor),
    cases: usable.length,
    samplesPerCase: samples,
    halfSplitSd: sd,
    standardError: se,
    floored: raw < floor,
  };
}

/** 兩版成對比較（同一顆模型、同一組題）。 */
export interface PairedResult {
  readonly baseRate: number;
  readonly newRate: number;
  readonly diff: number;
  /** 兩邊都有有效取樣、進了比較的題數。 */
  readonly pairedCases: number;
  readonly improved: readonly string[];
  readonly regressed: readonly string[];
  readonly delta: number;
  /** 過門檻：`diff ≥ −delta`。 */
  readonly passesGate: boolean;
}

/**
 * 成對比較：只用兩邊都有取樣的題，每題一對，各自算成功率。
 *
 * @param delta - 門檻，通常是 {@link deriveDelta} 從基準線算的。
 * @throws {RangeError} 沒有任何一題兩邊都有取樣。
 */
export function comparePaired(base: TrialsByCase, next: TrialsByCase, delta: number): PairedResult {
  const ids = [...base.keys()].filter(
    (id) => (base.get(id)?.length ?? 0) > 0 && (next.get(id)?.length ?? 0) > 0,
  );
  if (ids.length === 0) throw new RangeError('兩版沒有任何一題兩邊都有有效取樣');
  const rate = (map: TrialsByCase, id: string): number => {
    const list = map.get(id)!;
    return successes(list) / list.length;
  };
  const baseRate = mean(ids.map((id) => rate(base, id)));
  const newRate = mean(ids.map((id) => rate(next, id)));
  const diff = newRate - baseRate;
  return {
    baseRate,
    newRate,
    diff,
    pairedCases: ids.length,
    improved: ids.filter((id) => rate(next, id) > rate(base, id)),
    regressed: ids.filter((id) => rate(next, id) < rate(base, id)),
    delta,
    passesGate: diff >= -delta - 1e-12,
  };
}

/**
 * #3010〈規則〉的綜合分：0.6 ×（完成率 ÷ 基準完成率）＋ 0.4 ×（基準總 token ÷ 新總 token）。**只在過門檻之後用。**
 *
 * @throws {RangeError} 基準完成率或新總 token 不是正數。
 */
export function compositeScore(input: {
  readonly baseRate: number;
  readonly newRate: number;
  readonly baseTokens: number;
  readonly newTokens: number;
}): number {
  if (!(input.baseRate > 0) || !(input.newTokens > 0)) {
    throw new RangeError('基準完成率與新總 token 都要是正數');
  }
  return 0.6 * (input.newRate / input.baseRate) + 0.4 * (input.baseTokens / input.newTokens);
}
