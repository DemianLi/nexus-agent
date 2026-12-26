/**
 * 一顆工具的「執行」區間（#3926）：從核准通過（沒經核准就是開始）算到收尾，時刻都是 server 打的。
 * 停在核准點等人的那段不算；缺收尾或缺起點、或起訖相同（沒帶時刻的 frame）都當沒記。
 *
 * @module
 */

import type { ToolEntry } from '@nexus/wire';

import type { Interval } from '@/shared/lib/duration';

/** 執行區間；缺時刻是 `undefined`。 */
export function toolExecInterval(entry: ToolEntry): Interval | undefined {
  const start = entry.approvedAt ?? entry.startedAt;
  const end = entry.settledAt;
  if (start === undefined || end === undefined || end <= start) return undefined;
  return { start, end };
}

/** 執行花了多久（毫秒）；缺時刻是 `undefined`。 */
export function toolExecMs(entry: ToolEntry): number | undefined {
  const interval = toolExecInterval(entry);
  return interval === undefined ? undefined : interval.end - interval.start;
}
