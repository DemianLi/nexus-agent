import type { UsagePoint, UsageStatsReady } from '@nexus/wire';

import type { DateRange } from '@/features/conversation-search';

export type Grain = keyof UsageStatsReady['trend'];

export const GRAINS: readonly Grain[] = ['day', 'week', 'month'];

/** 圖上的一格。`from`、`to` 頭尾都含，切在日期條件裡面。 */
export interface Bucket {
  readonly from: string;
  readonly to: string;
  readonly turns: number;
  readonly users: number;
}

/** 最多畫幾格：三年份的每一天。再多就細到看不見。 */
export const MAX_BUCKETS = 1_100;

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** 那一天所在的那一格從哪天起，跟 server 分組的鍵一樣。 */
const START: Readonly<Record<Grain, (date: string) => string>> = {
  day: (date) => date,
  week: (date) => addDays(date, -((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7)),
  month: (date) => `${date.slice(0, 7)}-01`,
};

/** 任何一格加這麼多天都落在下一格裡。 */
const STEP: Readonly<Record<Grain, number>> = { day: 1, week: 7, month: 31 };

/**
 * 把有人問的那幾格補成連續的，沒有人問的是 0。
 *
 * @param range - 日期條件；沒給開始就從第一個有人問的那天起。
 * @param today - 統計那一刻是哪一天，之後的還沒到，不畫。
 * @returns 太多格畫不出來是 `undefined`。
 */
export function bucketsOf(
  trend: UsageStatsReady['trend'],
  grain: Grain,
  range: DateRange,
  today: string,
): readonly Bucket[] | undefined {
  const first = range.from ?? trend.day[0]?.date ?? '9999-12-31';
  const last = range.to === undefined || range.to > today ? today : range.to;
  const points = new Map<string, UsagePoint>(trend[grain].map((point) => [point.date, point]));
  const buckets: Bucket[] = [];
  for (let start = first; start <= last;) {
    if (buckets.length === MAX_BUCKETS) return undefined;
    const key = START[grain](start);
    const next = START[grain](addDays(key, STEP[grain]));
    const end = addDays(next, -1);
    const { turns = 0, users = 0 } = points.get(key) ?? {};
    buckets.push({ from: start, to: end > last ? last : end, turns, users });
    start = next;
  }
  return buckets;
}

/** 兩軸共用的格線把 0 到頂分成幾段。 */
export const AXIS_STEPS = 4;

const NICE = [1, 2, 3, 4, 5, 6, 8, 10];

/** 一段格線是多少：整數，而且四段裝得下最大的那個。 */
export function axisStep(max: number): number {
  const least = Math.max(1, max / AXIS_STEPS);
  const scale = 10 ** Math.floor(Math.log10(least));
  return NICE.find((nice) => nice * scale >= least)! * scale;
}

const slashed = (date: string): string => date.replaceAll('-', '/');
const short = (date: string): string =>
  date
    .slice(5)
    .split('-')
    .map((part) => String(Number(part)))
    .join('/');

/** 一格的全名。 */
export function bucketName({ from, to }: Bucket): string {
  return from === to ? slashed(from) : `${slashed(from)}–${short(to)}`;
}

/** 橫軸上的字：每月寫年月，其餘寫那一格的第一天。 */
export function tickName({ from }: Bucket, grain: Grain): string {
  return grain === 'month' ? slashed(from.slice(0, 7)) : short(from);
}
