import { describe, expect, it } from 'vitest';

import { meterTurn, meterView, span } from '@/test/token-meter-fixtures';
import { usageBuckets } from '@/shared/lib/usage-view';

import {
  barSegments,
  isLowerBound,
  shareText,
  shares,
  spanTotal,
  summaryTokens,
  usageGap,
  usageLines,
} from './view';

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

describe('百分比：最大餘數法', () => {
  it.each([
    [
      [1, 1, 1],
      [34, 33, 33],
    ],
    [
      [83_210, 39_840, 28_580, 39_900],
      [43, 21, 15, 21],
    ],
    [
      [1, 999],
      [0, 100],
    ],
    [[5], [100]],
  ])('%j → %j', (parts, expected) => {
    expect(shares(parts)).toEqual(expected);
  });

  it('各種切法加起來都是 100；合計是 0 就全是 0', () => {
    for (let n = 1; n <= 30; n += 1) {
      expect(sum(shares(Array.from({ length: n }, (_, i) => (i * 37) % 101 || 1)))).toBe(100);
    }
    expect(shares([0, 0])).toEqual([0, 0]);
  });

  it('分到 0 但不是 0 的寫「<1%」，真的是 0 的寫 0%', () => {
    expect(shareText(0, 3)).toBe('<1%');
    expect(shareText(0, 0)).toBe('0%');
    expect(shareText(7, 3)).toBe('7%');
  });
});

describe('資料不全', () => {
  const turns = (...overrides: Parameters<typeof meterTurn>[1][]) =>
    meterView({ turns: overrides.map((o, i) => meterTurn(i, o)) });

  it('每次都報了、收尾的輪是準數：可以寫百分比', () => {
    expect(usageGap(turns({ tokensProven: true }, { tokensProven: true }))).toBeUndefined();
  });

  it('還在跑的輪不算資料不全', () => {
    expect(usageGap(turns({ end: undefined }))).toBeUndefined();
  });

  it('開了就被擋下、一次呼叫都沒有的輪證不出準數，但沒有東西會少算', () => {
    const blocked = { steps: 0, inputTokens: 0, outputTokens: 0, tokensProven: false } as const;
    expect(usageGap(turns(blocked))).toBeUndefined();
  });

  it('一次沒報：講是哪一輪缺幾次', () => {
    expect(usageGap(turns({}, { unknownSteps: 2 }))).toBe(
      '第 2 輪有 2 次模型呼叫沒有回報用量，實際會更多，所以不算百分比。',
    );
  });

  it('收尾的輪證不出準數（沒有缺次數）也算', () => {
    expect(usageGap(turns({ tokensProven: false }))).toContain('第 1 輪的用量證不出準數');
  });

  it('更早的輪、輪外缺的也講得出來；只有會話總計看得出來的不漏', () => {
    const unknown = span({ steps: 1, unknownSteps: 1 });
    expect(usageGap(meterView({ earlier: { ...unknown, turns: 3 } }))).toContain(
      '更早的 3 輪有 1 次',
    );
    expect(usageGap(meterView({ outside: unknown }))).toContain('不在任何一輪裡的部分有 1 次');
    expect(usageGap({ ...meterView(), session: unknown })).toContain('這條對話有 1 次');
  });

  it('有用量、沒有呼叫起訖的輪證不出準數：算資料不全', () => {
    expect(usageGap(turns({ steps: 0, tokensProven: false }))).toContain('第 1 輪的用量證不出準數');
  });

  it('舊 server 沒送完整合計又缺快取桶：合計只能當下限', () => {
    const legacy = span({ steps: 1, uncachedInputTokens: 10, inputTokens: 10 });
    expect(isLowerBound(legacy)).toBe(true);
    expect(isLowerBound({ ...legacy, totalTokens: 10 })).toBe(false);
    expect(isLowerBound({ ...meterTurn(0), ...legacy, tokensProven: true })).toBe(false);
  });
});

describe('合計、各行、比例條', () => {
  const usage = {
    inputTokens: 100,
    uncachedInputTokens: 100,
    cacheReadTokens: 300,
    cacheWriteTokens: 0,
    outputTokens: 100,
  };
  const buckets = usageBuckets(usage);

  it('合計有完整合計就用它', () => {
    expect(spanTotal(span({ inputTokens: 1, outputTokens: 1, totalTokens: 9 }))).toBe(9);
    expect(spanTotal(span({ inputTokens: 1, outputTokens: 1 }))).toBe(2);
  });

  it('快取寫 0：三行；大於 0 多一行與一段', () => {
    expect(usageLines(buckets, 500, true).map((l) => [l.label, l.tokens, l.share])).toEqual([
      ['輸入', 100, '20%'],
      ['快取讀', 300, '60%'],
      ['輸出', 100, '20%'],
    ]);
    const writing = usageBuckets({ ...usage, cacheWriteTokens: 500 });
    expect(usageLines(writing, 1_000, true).map((l) => l.label)).toEqual([
      '輸入',
      '快取讀',
      '快取寫',
      '輸出',
    ]);
    expect(barSegments(writing, 1_000, false)[2]).toEqual({
      key: 'cacheWrite',
      tokens: 500,
      tint: 'bg-foreground',
    });
  });

  it('有呼叫沒回報快取寫：合計多出來的就是「快取寫」那一行與那一段', () => {
    const partial = usageBuckets({
      inputTokens: 1_000,
      uncachedInputTokens: 1_000,
      cacheReadTokens: 0,
      outputTokens: 200,
    });
    expect(usageLines(partial, 2_000, true).map((l) => [l.field, l.tokens, l.share])).toEqual([
      ['uncachedInputTokens', 1_000, '50%'],
      ['cacheReadTokens', 0, '0%'],
      ['cacheWriteReported', 800, '40%'],
      ['outputTokens', 200, '10%'],
    ]);
    expect(barSegments(partial, 2_000, false)[2]).toMatchObject({ key: 'cacheWrite', tokens: 800 });
  });

  it('快取讀有記時，隨機的帳各行相加都等於總用量、百分比加起來 100', () => {
    let seed = 1;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let run = 0; run < 2_000; run += 1) {
      const input = next(900);
      const read = next(900);
      const output = next(900) + 1;
      const write = next(900);
      const reported = next(2) === 0;
      const random = usageBuckets({
        inputTokens: input,
        uncachedInputTokens: input,
        cacheReadTokens: read,
        ...(reported ? { cacheWriteTokens: write } : {}),
        outputTokens: output,
      });
      const total = input + read + write + output;
      const lines = usageLines(random, total, true);
      expect(sum(lines.map((l) => l.tokens ?? 0))).toBe(total);
      expect(sum(barSegments(random, total, false).map((s) => s.tokens))).toBe(total);
      expect(sum(lines.map((l) => (l.share === '<1%' ? 0 : Number(l.share!.slice(0, -1)))))).toBe(
        100,
      );
    }
  });

  it('不寫百分比時一行都不寫', () => {
    expect(usageLines(buckets, 500, false).every((l) => l.share === undefined)).toBe(true);
  });

  it('快取讀沒記：那一行的數字是 undefined、沒有百分比，比例條一段', () => {
    const none = usageBuckets({ inputTokens: 100, uncachedInputTokens: 100, outputTokens: 100 });
    const lines = usageLines(none, 200, true);
    expect(lines.map((l) => [l.label, l.tokens, l.share])).toEqual([
      ['輸入', 100, undefined],
      ['快取讀', undefined, undefined],
      ['輸出', 100, undefined],
    ]);
    expect(barSegments(none, 200, false)).toEqual([
      { key: 'total', tokens: 200, tint: 'bg-status-done' },
    ]);
  });

  it('各輪的長條跟整頁一起變一色（mono）', () => {
    expect(barSegments(buckets, 500, true)).toHaveLength(1);
  });

  it('舊 server（輸入含快取）：只有輸入與輸出兩行', () => {
    const legacy = usageBuckets({ inputTokens: 100, cacheReadTokens: 80, outputTokens: 10 });
    expect(usageLines(legacy, 110, true).map((l) => [l.label, l.share])).toEqual([
      ['輸入', undefined],
      ['輸出', undefined],
    ]);
  });

  it('舊 server 的快取寫已含在輸入裡：不另列一行、比例條不多一段', () => {
    const legacy = usageBuckets({
      inputTokens: 900,
      cacheReadTokens: 100,
      cacheWriteTokens: 50,
      outputTokens: 10,
    });
    expect(usageLines(legacy, 910, true).map((l) => [l.label, l.tokens])).toEqual([
      ['輸入', 900],
      ['輸出', 10],
    ]);
  });

  it('生摘要的 token 四項相加，沒記的不加', () => {
    expect(
      summaryTokens(
        span({ summaryInputTokens: 1, summaryOutputTokens: 2, summaryCacheReadTokens: 4 }),
      ),
    ).toBe(7);
  });
});
