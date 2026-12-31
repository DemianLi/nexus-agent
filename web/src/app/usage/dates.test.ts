import { expect, test } from 'vitest';

import { DATE_PRESETS, DEFAULT_DATES, rangeOf, todayIn } from '@/app/usage/dates';

/** 台北是 2026-03-01 00:30，UTC 還在 2 月 28 日。 */
const NOW = Date.parse('2026-02-28T16:30:00Z');

test('今天照 server 的時區，不照瀏覽器的', () => {
  expect(todayIn('Asia/Taipei', NOW)).toBe('2026-03-01');
  expect(todayIn('UTC', NOW)).toBe('2026-02-28');
});

test('每一種區間頭尾都含今天；自訂沒填的那一頭不限', () => {
  const range = (preset: (typeof DATE_PRESETS)[number], from = '', to = '') =>
    rangeOf({ preset, from, to }, 'Asia/Taipei', NOW);
  expect(range('today')).toEqual({ from: '2026-03-01', to: '2026-03-01' });
  expect(range('last-7')).toEqual({ from: '2026-02-23', to: '2026-03-01' });
  expect(range('last-30')).toEqual({ from: '2026-01-31', to: '2026-03-01' });
  expect(range('month')).toEqual({ from: '2026-03-01', to: '2026-03-01' });
  expect(rangeOf({ preset: 'month', from: '', to: '' }, 'UTC', NOW)).toEqual({
    from: '2026-02-01',
    to: '2026-02-28',
  });
  expect(range('custom')).toEqual({});
  expect(range('custom', '2026-01-02')).toEqual({ from: '2026-01-02' });
  expect(range('custom', '', '2026-01-03')).toEqual({ to: '2026-01-03' });
  expect(DEFAULT_DATES.preset).toBe('last-7');
});
