import { describe, expect, it } from 'vitest';

import { addDays, isCalendarDate, mondayOf, ZonedCalendar } from './calendar-day.js';

describe('ZonedCalendar', () => {
  it('台北 23:59 與 00:01 落在不同天，換成 UTC 是同一天', () => {
    const before = Date.parse('2026-12-29T15:59:00Z');
    const after = Date.parse('2026-12-29T16:01:00Z');
    const taipei = new ZonedCalendar('Asia/Taipei');
    expect([taipei.dayOf(before), taipei.dayOf(after)]).toEqual(['2026-12-29', '2026-12-30']);
    const utc = new ZonedCalendar('UTC');
    expect([utc.dayOf(before), utc.dayOf(after)]).toEqual(['2026-12-29', '2026-12-29']);
  });

  it.each([
    ['Asia/Taipei', '2026-12-30', '2026-12-29T16:00:00Z'],
    ['UTC', '2026-12-30', '2026-12-30T00:00:00Z'],
    ['America/New_York', '2026-03-08', '2026-03-08T05:00:00Z'],
    ['America/New_York', '2026-03-09', '2026-03-09T04:00:00Z'],
    // 午夜被跳過：那天從 01:00 開始。
    ['America/Santiago', '2025-09-07', '2025-09-07T04:00:00Z'],
    // 午夜退回前一天 23:00：第二次到午夜才算。
    ['America/Santiago', '2025-04-06', '2025-04-06T04:00:00Z'],
    // 01:00 退回 00:00：午夜出現兩次，算第一次。
    ['America/Havana', '2025-11-02', '2025-11-02T04:00:00Z'],
    ['Asia/Kathmandu', '2026-12-30', '2026-12-29T18:15:00Z'],
  ])('%s 的 %s 從 %s 開始', (zone, date, start) => {
    const calendar = new ZonedCalendar(zone);
    const at = calendar.startOf(date);
    expect(new Date(at).toISOString()).toBe(new Date(start).toISOString());
    expect(calendar.dayOf(at)).toBe(date);
    expect(calendar.dayOf(at - 1)).toBe(addDays(date, -1));
  });

  it('時區不認得就拋；當地跳過的那一天是空的', () => {
    expect(() => new ZonedCalendar('Asia/Nowhere')).toThrow(RangeError);
    const apia = new ZonedCalendar('Pacific/Apia');
    expect(apia.startOf('2011-12-30')).toBe(apia.startOf('2011-12-31'));
  });
});

it('日曆日：不存在的日期與別的寫法不收', () => {
  expect(['2026-12-30', '2024-02-29'].map(isCalendarDate)).toEqual([true, true]);
  for (const text of ['2026-02-30', '2026-13-01', '2026-2-3', '20261230', '+012026-12', '']) {
    expect(isCalendarDate(text), text).toBe(false);
  }
});

it('一週從星期一算', () => {
  expect(['2026-12-28', '2026-12-30', '2027-01-03', '2027-01-04'].map(mondayOf)).toEqual([
    '2026-12-28',
    '2026-12-28',
    '2026-12-28',
    '2027-01-04',
  ]);
});
