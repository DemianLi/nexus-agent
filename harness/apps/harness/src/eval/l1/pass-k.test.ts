import { describe, expect, it } from 'vitest';

import {
  comparePaired,
  completionRate,
  compositeScore,
  deriveDelta,
  passCurve,
  passHatK,
} from './pass-k.js';
import type { TrialsByCase } from './pass-k.js';

const trials = (entries: Record<string, boolean[]>): TrialsByCase =>
  new Map(Object.entries(entries));

describe('passHatK', () => {
  it('手算：n=4 成功 3 次', () => {
    expect(passHatK(4, 3, 1)).toBeCloseTo(3 / 4);
    expect(passHatK(4, 3, 2)).toBeCloseTo((3 / 4) * (2 / 3));
    expect(passHatK(4, 3, 3)).toBeCloseTo((3 / 4) * (2 / 3) * (1 / 2));
    expect(passHatK(4, 3, 4)).toBe(0);
  });
  it('全成功是 1、全失敗是 0；k 超過 n 拋', () => {
    expect(passHatK(5, 5, 5)).toBe(1);
    expect(passHatK(5, 0, 1)).toBe(0);
    expect(() => passHatK(3, 3, 4)).toThrow(RangeError);
  });
});

describe('完成率與曲線', () => {
  const data = trials({
    a: [true, true, true, true],
    b: [true, false, true, false],
    c: [false, false, false, false],
  });
  it('完成率是各題成功率的平均', () => {
    expect(completionRate(data)).toBeCloseTo((1 + 0.5 + 0) / 3);
  });
  it('曲線 k=1 等於完成率、之後單調不升', () => {
    const curve = passCurve(data, 4);
    expect(curve[0]).toBeCloseTo(completionRate(data)!);
    expect(curve[1]).toBeCloseTo((1 + passHatK(4, 2, 2) + 0) / 3);
    for (let i = 1; i < curve.length; i += 1) expect(curve[i]!).toBeLessThanOrEqual(curve[i - 1]!);
    expect(curve[3]).toBeCloseTo(1 / 3);
  });
  it('各題取樣數不同時，第 k 項只算 n ≥ k 的題', () => {
    const uneven = trials({ a: [true, true, true], b: [true] });
    expect(passCurve(uneven, 3)).toEqual([1, 1, 1]);
  });
  it('沒有有效取樣是 undefined', () => {
    expect(completionRate(trials({}))).toBeUndefined();
  });
});

describe('Δ 從變異算', () => {
  it('手算：4 題各 4 次，奇偶半組差 [0, 0.5, −0.5, 0]', () => {
    const data = trials({
      a: [true, true, true, true],
      b: [true, false, true, true],
      c: [true, true, false, true],
      d: [false, false, false, false],
    });
    const estimate = deriveDelta(data);
    const sd = Math.sqrt((0.25 + 0.25) / 3);
    expect(estimate.halfSplitSd).toBeCloseTo(sd);
    expect(estimate.standardError).toBeCloseTo(sd / Math.SQRT2 / 2);
    expect(estimate.delta).toBeCloseTo(1.645 * (sd / Math.SQRT2 / 2));
    expect(estimate.floored).toBe(false);
    expect(estimate.cases).toBe(4);
  });

  it('零變異時用一次取樣的份量當下限，不縮成零', () => {
    const estimate = deriveDelta(trials({ a: [true, true], b: [false, false], c: [true, true] }));
    expect(estimate.floored).toBe(true);
    expect(estimate.delta).toBeCloseTo(1 / (3 * 2));
  });

  it('只有一次取樣的題不進；全都只有一次就拋', () => {
    expect(deriveDelta(trials({ a: [true, false], b: [true] })).cases).toBe(1);
    expect(() => deriveDelta(trials({ a: [true] }))).toThrow(RangeError);
  });

  it('變異越大 Δ 越大', () => {
    const calm = deriveDelta(
      trials({ a: [true, true, true, true], b: [false, false, false, false] }),
    );
    const noisy = deriveDelta(
      trials({ a: [true, false, true, false], b: [false, true, false, true] }),
    );
    expect(noisy.delta).toBeGreaterThan(calm.delta);
  });
});

describe('成對比較與門檻', () => {
  const base = trials({ a: [true, true], b: [true, false], c: [false, false] });

  it('持平：過', () => {
    const result = comparePaired(base, base, 0.1);
    expect(result.diff).toBe(0);
    expect(result.passesGate).toBe(true);
    expect(result.improved).toEqual([]);
  });

  it('掉超過 Δ：不過，並指出哪題變差', () => {
    const worse = trials({ a: [false, false], b: [true, false], c: [false, false] });
    const result = comparePaired(base, worse, 0.1);
    expect(result.diff).toBeCloseTo(-1 / 3);
    expect(result.passesGate).toBe(false);
    expect(result.regressed).toEqual(['a']);
  });

  it('掉在 Δ 以內：過', () => {
    const slightly = trials({ a: [true, true], b: [false, false], c: [false, false] });
    expect(comparePaired(base, slightly, 0.2).passesGate).toBe(true);
    expect(comparePaired(base, slightly, 0.1).passesGate).toBe(false);
  });

  it('只比兩邊都有取樣的題；沒有交集就拋', () => {
    const partial = trials({ a: [true, true] });
    expect(comparePaired(base, partial, 0.1).pairedCases).toBe(1);
    expect(() => comparePaired(base, trials({ z: [true] }), 0.1)).toThrow(RangeError);
  });
});

describe('綜合分（#3010〈規則〉）', () => {
  it('跟基準線一樣是 1', () => {
    expect(
      compositeScore({ baseRate: 0.8, newRate: 0.8, baseTokens: 1000, newTokens: 1000 }),
    ).toBeCloseTo(1);
  });
  it('0.6 × 完成率比 ＋ 0.4 × token 比', () => {
    expect(
      compositeScore({ baseRate: 0.8, newRate: 0.8, baseTokens: 1000, newTokens: 500 }),
    ).toBeCloseTo(0.6 + 0.8);
    expect(
      compositeScore({ baseRate: 0.8, newRate: 0.4, baseTokens: 1000, newTokens: 1000 }),
    ).toBeCloseTo(0.3 + 0.4);
  });
  it('基準完成率或新 token 不是正數就拋', () => {
    expect(() => compositeScore({ baseRate: 0, newRate: 0, baseTokens: 1, newTokens: 1 })).toThrow(
      RangeError,
    );
  });
});
