import type { DateRange } from '@/features/conversation-search';

export const DATE_PRESETS = ['today', 'last-7', 'last-30', 'month', 'custom'] as const;

export type DatePreset = (typeof DATE_PRESETS)[number];

export const PRESET_LABEL: Readonly<Record<DatePreset, string>> = {
  today: '今天',
  'last-7': '最近 7 天',
  'last-30': '最近 30 天',
  month: '本月',
  custom: '自訂',
};

/** 使用者選的日期。`from`、`to` 是自訂時那兩欄，空字串是沒填。 */
export interface DateChoice {
  readonly preset: DatePreset;
  readonly from: string;
  readonly to: string;
}

export const DEFAULT_DATES: DateChoice = { preset: 'last-7', from: '', to: '' };

/** 那個時區的今天，`YYYY-MM-DD`。 */
export function todayIn(timeZone: string, now: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type: string) => parts.find((each) => each.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function daysBefore(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
}

/** 換成日期條件：照 server 的時區算今天，頭尾都含。 */
export function rangeOf(choice: DateChoice, timeZone: string, now: number): DateRange {
  const to = todayIn(timeZone, now);
  switch (choice.preset) {
    case 'today':
      return { from: to, to };
    case 'last-7':
      return { from: daysBefore(to, 6), to };
    case 'last-30':
      return { from: daysBefore(to, 29), to };
    case 'month':
      return { from: `${to.slice(0, 7)}-01`, to };
    case 'custom':
      return {
        ...(choice.from !== '' && { from: choice.from }),
        ...(choice.to !== '' && { to: choice.to }),
      };
  }
}
