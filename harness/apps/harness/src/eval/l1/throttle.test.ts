import { describe, expect, it } from 'vitest';

import { backoffPauseMs, estimateThrottle, lostToRateLimit } from './throttle.js';

const throttle = { minIntervalMs: 1000, backoffInitialMs: 10_000, backoffMaxMs: 60_000 };

describe('退避暫停', () => {
  it('連續被限加倍，封頂；沒被限或關掉是 0', () => {
    expect([1, 2, 3, 4, 5, 6].map((streak) => backoffPauseMs(throttle, streak))).toEqual([
      10_000, 20_000, 40_000, 60_000, 60_000, 60_000,
    ]);
    expect(backoffPauseMs(throttle, 0)).toBe(0);
    expect(backoffPauseMs({ ...throttle, backoffInitialMs: 0 }, 3)).toBe(0);
  });
});

describe('耗時估算', () => {
  it('最短＝(筆數−1)×間隔；退避最壞＝每筆都被限的暫停加總', () => {
    expect(estimateThrottle(throttle, 3, 30)).toEqual({
      shortestMs: 2000,
      byRequestsMs: 29_000,
      worstBackoffMs: 10_000 + 20_000 + 40_000,
    });
  });
});

describe('哪一筆算被 429 吃掉', () => {
  it('分類、狀態碼、訊息裡的 429 任一個都算；有判分結果的不算', () => {
    const lost = (failure: { reason: string; message: string; status?: number }) =>
      lostToRateLimit({ pass: null, failure });
    expect(lost({ reason: 'throttled', message: 'x' })).toBe(true);
    expect(lost({ reason: 'rejected', message: 'x', status: 429 })).toBe(true);
    expect(lost({ reason: 'transport', message: '429 too many requests' })).toBe(true);
    expect(lost({ reason: 'transport', message: 'ECONNRESET' })).toBe(false);
    expect(lostToRateLimit({ pass: false })).toBe(false);
  });
});
