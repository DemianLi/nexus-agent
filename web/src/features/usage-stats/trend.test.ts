import { describe, expect, test } from 'vitest';

import {
  axisStep,
  bucketName,
  bucketsOf,
  MAX_BUCKETS,
  tickName,
} from '@/features/usage-stats/trend';

const point = (date: string, turns: number, users = 1) => ({ date, turns, users });
/** 2026-12-24 是星期四，12-28 是星期一。 */
const TREND = {
  day: [point('2026-12-24', 3, 2), point('2026-12-27', 1), point('2026-12-28', 5, 3)],
  week: [point('2026-12-21', 4, 2), point('2026-12-28', 5, 3)],
  month: [point('2026-12-01', 9, 4)],
};
const TODAY = '2026-12-29';
const RANGE = { from: '2026-12-23', to: '2026-12-29' };

describe('bucketsOf', () => {
  test('每天：沒有人問的那天兩個都是 0，頭尾也補', () => {
    expect(bucketsOf(TREND, 'day', RANGE, TODAY)!.map((b) => [b.from, b.turns, b.users])).toEqual([
      ['2026-12-23', 0, 0],
      ['2026-12-24', 3, 2],
      ['2026-12-25', 0, 0],
      ['2026-12-26', 0, 0],
      ['2026-12-27', 1, 1],
      ['2026-12-28', 5, 3],
      ['2026-12-29', 0, 0],
    ]);
  });

  test('每週、每月：切在日期條件裡面，加起來等於總數', () => {
    expect(bucketsOf(TREND, 'week', RANGE, TODAY)).toEqual([
      { from: '2026-12-23', to: '2026-12-27', turns: 4, users: 2 },
      { from: '2026-12-28', to: '2026-12-29', turns: 5, users: 3 },
    ]);
    expect(bucketsOf(TREND, 'month', { from: '2026-11-15', to: '2026-12-29' }, TODAY)).toEqual([
      { from: '2026-11-15', to: '2026-11-30', turns: 0, users: 0 },
      { from: '2026-12-01', to: '2026-12-29', turns: 9, users: 4 },
    ]);
  });

  test('跨年、二月與 31 天的月份都不漏不重複', () => {
    const months = bucketsOf(
      { day: [], week: [], month: [] },
      'month',
      { from: '2025-12-31', to: '2026-04-01' },
      TODAY,
    )!;
    expect(months.map(({ from, to }) => `${from} ${to}`)).toEqual([
      '2025-12-31 2025-12-31',
      '2026-01-01 2026-01-31',
      '2026-02-01 2026-02-28',
      '2026-03-01 2026-03-31',
      '2026-04-01 2026-04-01',
    ]);
  });

  test('沒給開始就從第一個有人問的那天起；還沒到的日子不畫', () => {
    const days = bucketsOf(TREND, 'day', { to: '2027-12-31' }, TODAY)!;
    expect([days[0]!.from, days.at(-1)!.to]).toEqual(['2026-12-24', TODAY]);
    expect(bucketsOf(TREND, 'day', { from: '2026-12-28' }, TODAY)).toHaveLength(2);
    expect(bucketsOf({ day: [], week: [], month: [] }, 'day', {}, TODAY)).toEqual([]);
  });

  test('太多格就說畫不出來，換每週就畫得出來', () => {
    // 2023-12-25 到 2026-12-28 正好 1,100 天。
    expect(bucketsOf(TREND, 'day', { from: '2023-12-26' }, TODAY)).toHaveLength(MAX_BUCKETS);
    expect(bucketsOf(TREND, 'day', { from: '2023-12-25' }, TODAY)).toBeUndefined();
    expect(bucketsOf(TREND, 'week', { from: '2023-12-25' }, TODAY)).toHaveLength(158);
    expect(bucketsOf(TREND, 'month', { from: '0001-01-01' }, TODAY)).toBeUndefined();
  });
});

test('axisStep：整數，四段裝得下，而且不會空一大半', () => {
  expect([0, 1, 4, 5, 10, 38, 100, 1_000, 4_001].map(axisStep)).toEqual([
    1, 1, 1, 2, 3, 10, 30, 300, 2_000,
  ]);
});

test('格子的名字', () => {
  const day = { from: '2026-12-04', to: '2026-12-04', turns: 0, users: 0 };
  const week = { ...day, to: '2026-12-10' };
  expect([bucketName(day), bucketName(week)]).toEqual(['2026/12/04', '2026/12/04–12/10']);
  expect([tickName(day, 'day'), tickName(week, 'week'), tickName(week, 'month')]).toEqual([
    '12/4',
    '12/4',
    '2026/12',
  ]);
});
