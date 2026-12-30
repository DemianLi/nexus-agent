/**
 * 某個時區的日曆日：`YYYY-MM-DD` 換成那一天開始的時刻，時刻換回那一天。統計表的日期條件與補標的 `--from`、`--to` 共用，同一天才會切在同一刻。
 *
 * 一天的開始是「當地時間第一次到那一天」的那一刻。換日光節約時，那天可能從 01:00 開始，也可能有 23 或 25 小時。
 *
 * @module
 */

const DAY_MS = 86_400_000;
/** 各地時差都是一刻鐘的倍數，換時差也落在一刻鐘上，所以同一刻鐘裡的時刻是同一天。 */
const QUARTER_MS = 900_000;

const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;

/** 是不是一個存在的日曆日（`2026-02-30` 不是）。 */
export function isCalendarDate(text: string): boolean {
  if (!CALENDAR_DATE.test(text)) return false;
  const at = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(at) && new Date(at).toISOString().slice(0, 10) === text;
}

/** 日曆日加幾天。 */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** 那一天所在那一週的星期一。 */
export function mondayOf(date: string): string {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return addDays(date, -((weekday + 6) % 7));
}

/** 一個時區的日曆。 */
export class ZonedCalendar {
  readonly timeZone: string;
  readonly #format: Intl.DateTimeFormat;
  readonly #days = new Map<number, string>();

  /** @throws `RangeError` 時區不認得。 */
  constructor(timeZone: string) {
    this.timeZone = timeZone;
    this.#format = new Intl.DateTimeFormat('en-US', {
      timeZone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  /** 這一刻在當地是哪一天。 */
  dayOf(at: number): string {
    const quarter = Math.floor(at / QUARTER_MS);
    let day = this.#days.get(quarter);
    if (day === undefined) {
      day = new Date(this.#local(quarter * QUARTER_MS)).toISOString().slice(0, 10);
      this.#days.set(quarter, day);
    }
    return day;
  }

  /** 那一天開始的時刻（epoch 毫秒）。當地跳過了那一天的話，是下一天開始的時刻。 */
  startOf(date: string): number {
    const midnight = Date.parse(`${date}T00:00:00Z`);
    // 前後各一天的時差涵蓋那一天換時差前後的兩種；午夜被跳過時，換之前的那一種剛好落在跳完的那一刻。
    const offsets = [-DAY_MS, DAY_MS].map((shift) => {
      const around = midnight + shift;
      return this.#local(around) - around;
    });
    const starts = offsets
      .map((offset) => midnight - offset)
      .filter((at) => this.#local(at) >= midnight && this.#local(at - 1) < midnight);
    return Math.min(...starts);
  }

  /** 當地的鐘面，當成 UTC 的毫秒數。 */
  #local(at: number): number {
    const parts: Record<string, number> = {};
    for (const { type, value } of this.#format.formatToParts(at)) parts[type] = Number(value);
    const wall = Date.UTC(
      parts['year']!,
      parts['month']! - 1,
      parts['day']!,
      parts['hour']!,
      parts['minute']!,
      parts['second']!,
    );
    return wall + (((at % 1000) + 1000) % 1000);
  }
}
