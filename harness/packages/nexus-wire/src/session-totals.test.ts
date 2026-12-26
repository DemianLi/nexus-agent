/**
 * token 總帳與會話統計的讀法（[#574](https://github.com/DemianLi/nexus-agent/issues/574)、
 * [#3356](https://github.com/DemianLi/nexus-agent/issues/3356)）。
 *
 * 兩條路產出同一種 `projection` frame 的那一半在 `harness/apps/harness/src/session-totals-wire.test.ts`；這裡只管讀的一側：
 * `(key, version)` 閘門、形狀不對整顆不收、初值當沒有、往前翻頁不動它。
 */

import { describe, expect, it } from 'vitest';

import { emptyConversation, prependEntries, reduceAll } from './conversation.js';
import type { Event } from './protocol.js';
import { PROJECTION } from './projection.js';
import {
  STATS_LEDGER_PROJECTION,
  STATS_LEDGER_VERSION,
  USAGE_LEDGER_PROJECTION,
  USAGE_LEDGER_VERSION,
  outputTokensPerSecondOf,
  sessionStatsOf,
  tokenUsageOf,
} from './session-totals.js';

const projection = (key: string, version: number, view: unknown, failed?: true): Event =>
  ({
    type: 'event',
    method: 'custom',
    params: {
      namespace: [],
      timestamp: 0,
      data: {
        name: PROJECTION,
        payload: { key, version, view, ...(failed === true ? { failed } : {}) },
      },
    },
  }) as Event;

const usageFrame = (view: unknown, version = USAGE_LEDGER_VERSION) =>
  projection(USAGE_LEDGER_PROJECTION, version, view);
const statsFrame = (view: unknown, version = STATS_LEDGER_VERSION) =>
  projection(STATS_LEDGER_PROJECTION, version, view);

const usage = { inputTokens: 422_000, outputTokens: 3_100 };
const stats = { turns: 3, steps: 11, llmMs: 48_200, toolMs: 7_300 };

const fold = (...frames: Event[]) => reduceAll(emptyConversation(), frames);

describe('tokenUsageOf', () => {
  it('一顆都沒有是 null', () => {
    expect(tokenUsageOf(emptyConversation().projections)).toBeNull();
  });

  it('整份值換掉；通過版本閘門就補 uncachedInputTokens（等於 inputTokens）', () => {
    const later = { inputTokens: 500_000, outputTokens: 4_000 };
    expect(tokenUsageOf(fold(usageFrame(usage)).projections)).toEqual({
      ...usage,
      uncachedInputTokens: 422_000,
    });
    expect(tokenUsageOf(fold(usageFrame(usage), usageFrame(later)).projections)).toEqual({
      ...later,
      uncachedInputTokens: 500_000,
    });
  });

  it('只帶認得的欄位', () => {
    expect(tokenUsageOf(fold(usageFrame({ ...usage, totalTokens: 1 })).projections)).toEqual({
      ...usage,
      uncachedInputTokens: 422_000,
    });
  });

  it('任何一格不對就整顆不收（回 null，不收一半）', () => {
    const bad: unknown[] = [
      { inputTokens: 1 },
      { outputTokens: 1 },
      { inputTokens: -1, outputTokens: 1 },
      { inputTokens: 1.5, outputTokens: 1 },
      { inputTokens: 1, outputTokens: '2' },
      null,
      'x',
    ];
    for (const view of bad) {
      expect(tokenUsageOf(fold(usageFrame(view)).projections)).toBeNull();
    }
  });

  it('版本不認得、failed、換了 key 都當沒有', () => {
    expect(tokenUsageOf(fold(usageFrame(usage, USAGE_LEDGER_VERSION + 1)).projections)).toBeNull();
    expect(tokenUsageOf(fold(usageFrame(usage, USAGE_LEDGER_VERSION - 1)).projections)).toBeNull();
    expect(
      tokenUsageOf(
        fold(projection(USAGE_LEDGER_PROJECTION, USAGE_LEDGER_VERSION, null, true)).projections,
      ),
    ).toBeNull();
    expect(
      tokenUsageOf(fold(projection('tokenUsage', USAGE_LEDGER_VERSION, usage)).projections),
    ).toBeNull();
  });

  it('還是初值（兩格 0、快取缺席）當沒有；報過快取的 0 不是初值', () => {
    expect(
      tokenUsageOf(fold(usageFrame({ inputTokens: 0, outputTokens: 0 })).projections),
    ).toBeNull();
    expect(
      tokenUsageOf(
        fold(usageFrame({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 })).projections,
      ),
    ).toEqual({ inputTokens: 0, outputTokens: 0, uncachedInputTokens: 0, cacheReadTokens: 0 });
  });
});

describe('tokenUsageOf：快取分桶（#724）', () => {
  const buckets = { ...usage, cacheReadTokens: 390_000, cacheWriteTokens: 10_000 };

  it('快取兩格有就帶過去，缺席就沒有那個 key（沒記，不是 0）', () => {
    expect(tokenUsageOf(fold(usageFrame(buckets)).projections)).toEqual({
      ...buckets,
      uncachedInputTokens: 422_000,
    });
    const partial = tokenUsageOf(fold(usageFrame({ ...usage, cacheReadTokens: 5 })).projections);
    expect(partial).toHaveProperty('cacheReadTokens', 5);
    expect(partial).not.toHaveProperty('cacheWriteTokens');
    const bare = tokenUsageOf(fold(usageFrame(usage)).projections);
    expect(bare).not.toHaveProperty('cacheReadTokens');
    expect(bare).not.toHaveProperty('cacheWriteTokens');
  });

  it('報了 0 就是 0，不被當成缺席丟掉', () => {
    expect(
      tokenUsageOf(fold(usageFrame({ ...usage, cacheReadTokens: 0 })).projections),
    ).toHaveProperty('cacheReadTokens', 0);
  });

  it('快取格有一格不是數量，整顆不收', () => {
    for (const key of ['cacheReadTokens', 'cacheWriteTokens']) {
      for (const value of [-1, 0.5, '3', null]) {
        expect(tokenUsageOf(fold(usageFrame({ ...usage, [key]: value })).projections)).toBeNull();
      }
    }
  });
});

describe('sessionStatsOf', () => {
  it('一顆都沒有是 null', () => {
    expect(sessionStatsOf(emptyConversation().projections)).toBeNull();
  });

  it('整份值換掉，只帶認得的欄位', () => {
    expect(sessionStatsOf(fold(statsFrame({ ...stats, costUsd: 1 })).projections)).toEqual(stats);
    const later = { ...stats, steps: 12 };
    expect(sessionStatsOf(fold(statsFrame(stats), statsFrame(later)).projections)).toEqual(later);
  });

  it('任何一格不對就整顆不收（回 null）', () => {
    for (const key of Object.keys(stats)) {
      for (const value of [undefined, -1, 0.5, '3']) {
        expect(sessionStatsOf(fold(statsFrame({ ...stats, [key]: value })).projections)).toBeNull();
      }
    }
  });

  it('版本不認得、failed、換了 key 都當沒有；四格 0 的初值也是', () => {
    expect(
      sessionStatsOf(fold(statsFrame(stats, STATS_LEDGER_VERSION + 1)).projections),
    ).toBeNull();
    expect(
      sessionStatsOf(
        fold(projection(STATS_LEDGER_PROJECTION, STATS_LEDGER_VERSION, null, true)).projections,
      ),
    ).toBeNull();
    expect(
      sessionStatsOf(fold(projection('sessionStats', STATS_LEDGER_VERSION, stats)).projections),
    ).toBeNull();
    expect(
      sessionStatsOf(fold(statsFrame({ turns: 0, steps: 0, llmMs: 0, toolMs: 0 })).projections),
    ).toBeNull();
  });
});

it('往前翻頁兩格都不動：那是「現在」的事', () => {
  const now = fold(usageFrame(usage), statsFrame(stats));
  const earlier = fold(
    usageFrame({ inputTokens: 1, outputTokens: 1 }),
    statsFrame({ turns: 1, steps: 1, llmMs: 1, toolMs: 0 }),
  );
  const joined = prependEntries(now, earlier);
  expect(tokenUsageOf(joined.projections)).toEqual({ ...usage, uncachedInputTokens: 422_000 });
  expect(sessionStatsOf(joined.projections)).toEqual(stats);
});

describe('sessionStatsOf：首字延遲與解碼（#3460）', () => {
  const timings = { ttftMs: 900, ttftSteps: 3, decodeMs: 4_000, decodeTokens: 120 };
  const read = (extra: Record<string, unknown>) =>
    sessionStatsOf(fold(statsFrame({ ...stats, ...extra })).projections);

  it('有記就照讀；沒記的那幾格不存在，不是 0', () => {
    expect(read(timings)).toStrictEqual({ ...stats, ...timings });
    expect(read({})).toStrictEqual(stats);
    expect(read({ ttftMs: 5, ttftSteps: 1 })).toStrictEqual({ ...stats, ttftMs: 5, ttftSteps: 1 });
  });

  it.each([
    ['ttftMs 不是整數', { ...timings, ttftMs: 1.5 }],
    ['decodeTokens 是負的', { ...timings, decodeTokens: -1 }],
    ['ttftSteps 缺了一格', { ttftMs: 900 }],
    ['decodeMs 缺了一格', { decodeTokens: 120 }],
  ])('%s：整顆不收', (_name, extra) => {
    expect(read(extra)).toBeNull();
  });

  it('輸出速度＝token ÷ 解碼秒數；沒記或解碼時間是 0 就不給', () => {
    expect(outputTokensPerSecondOf({ ...stats, decodeMs: 4_000, decodeTokens: 120 })).toBe(30);
    expect(outputTokensPerSecondOf({ ...stats, decodeMs: 0, decodeTokens: 120 })).toBeUndefined();
    expect(outputTokensPerSecondOf(stats)).toBeUndefined();
    expect(outputTokensPerSecondOf({ ...stats, decodeTokens: 120 })).toBeUndefined();
    expect(outputTokensPerSecondOf({ ...stats, decodeMs: 4_000 })).toBeUndefined();
  });
});
