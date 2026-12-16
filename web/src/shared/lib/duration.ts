/**
 * 耗時寫成字、區間做聯集（#3926）：對話（狀態列、思考列、工具段）與觀測分頁共用這一處。
 *
 * 時刻一律是 server 打在事件上的那些相減，本機時鐘只拿來算「現在過了多久」（狀態列的經過時間）。
 *
 * @module
 */

const pad = (value: number) => String(value).padStart(2, '0');

/**
 * 經過時間寫成字，整秒：`8 秒`、`3 分 05 秒`、`1 小時 02 分`。負的（兩邊時鐘還沒對準的那一點誤差）當 0。
 * 狀態列每秒走一格的時鐘用它，不寫毫秒；其餘的耗時用 {@link durationText}。
 */
export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${pad(seconds % 60)} 秒`;
  return `${Math.floor(minutes / 60)} 小時 ${pad(minutes % 60)} 分`;
}

/** 一段已經結束的耗時：不足一秒寫毫秒（`999 ms`），其餘同 {@link elapsedText} 的整秒寫法。負的當 0。 */
export function durationText(ms: number): string {
  const whole = Math.max(0, Math.floor(ms));
  return whole < 1000 ? `${whole} ms` : elapsedText(whole);
}

/** 一段區間，server 時刻（毫秒）。 */
export interface Interval {
  readonly start: number;
  readonly end: number;
}

/** 幾段區間的聯集有多長：重疊的只算一次；`end` 不晚於 `start` 的那段不算。 */
export function mergedIntervalMs(intervals: readonly Interval[]): number {
  const sorted = intervals
    .filter((interval) => interval.end > interval.start)
    .sort((left, right) => left.start - right.start);
  let total = 0;
  let open: Interval | undefined;
  for (const interval of sorted) {
    if (open !== undefined && interval.start <= open.end) {
      open = { start: open.start, end: Math.max(open.end, interval.end) };
      continue;
    }
    if (open !== undefined) total += open.end - open.start;
    open = interval;
  }
  return open === undefined ? total : total + open.end - open.start;
}
