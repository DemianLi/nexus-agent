import { describe, expect, it } from 'vitest';

import { durationText, mergedIntervalMs } from '@/shared/lib/duration';

describe('durationText', () => {
  it.each([
    [-5, '0 ms'],
    [0, '0 ms'],
    [999, '999 ms'],
    [999.9, '999 ms'],
    [1000, '1 秒'],
    [59_999, '59 秒'],
    [60_000, '1 分 00 秒'],
    [3_720_000, '1 小時 02 分'],
  ])('%d ms → %s', (ms, text) => {
    expect(durationText(ms)).toBe(text);
  });
});

describe('mergedIntervalMs', () => {
  it('沒有區間是 0', () => {
    expect(mergedIntervalMs([])).toBe(0);
  });

  it('重疊的只算一次，不看輸入順序', () => {
    expect(
      mergedIntervalMs([
        { start: 1500, end: 3000 },
        { start: 1000, end: 2000 },
      ]),
    ).toBe(2000);
  });

  it('包在裡面的不加長', () => {
    expect(
      mergedIntervalMs([
        { start: 0, end: 1000 },
        { start: 200, end: 300 },
      ]),
    ).toBe(1000);
  });

  it('分開的幾段：每段各自是終點減起點', () => {
    expect(
      mergedIntervalMs([
        { start: 100, end: 200 },
        { start: 500, end: 600 },
        { start: 900, end: 1000 },
      ]),
    ).toBe(300);
  });

  it('相接的算一段，分開的中間空白不算', () => {
    expect(
      mergedIntervalMs([
        { start: 0, end: 100 },
        { start: 100, end: 300 },
        { start: 1000, end: 1050 },
      ]),
    ).toBe(350);
  });

  it('起訖顛倒或等長為 0 的那段不算', () => {
    expect(
      mergedIntervalMs([
        { start: 500, end: 400 },
        { start: 700, end: 700 },
        { start: 0, end: 10 },
      ]),
    ).toBe(10);
  });
});
