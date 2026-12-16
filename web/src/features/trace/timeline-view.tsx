/**
 * 一輪的執行時間線（[#3944](https://github.com/DemianLi/nexus-agent/issues/3944)）：放在這一組的標頭下面，一輪自己一條軸，
 * 泳道分模型、核准等待、各工具。段怎麼來、怎麼排在 `timeline.ts`。
 *
 * - **列表的輔助，不取代列表**：每一段在下面的列表裡都有一列。圖本身是一個 `group`，名稱是一句總結；每一段是一顆按鈕，
 *   名稱帶名稱、起訖、耗時與狀態。鍵盤只有一個 Tab 停點（roving tabindex），方向鍵在段之間移動，Enter 同點擊：捲到那一列、
 *   短暫高亮（`row-flash.ts`，同「看這一輪」）。
 * - **強調用「把其他淡掉」**：滑過或聚焦一段時，其他段淡掉，圖下方那一行寫這一段的名稱、起訖與耗時。不加外框，不用 tooltip
 *   （§8：tooltip 只是視覺）。
 * - **段的區別不只靠顏色**：失敗與中止的段加斜紋，重試前的等待是虛線框，圖例寫每一種的名字。
 * - **不做縮放與平移**：不接滾輪。
 * - **記憶化**：段只放原始值，`sameSpans` 逐欄比；串流中段沒變就不重畫。進行中的輪每秒用 server 時鐘換一次「現在」，只有它自己重畫。
 */

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';

import { cn } from '@/lib/utils';
import { serverClock } from '@/shared/connection/server-clock';
import { clockText, durationText } from '@/features/trace/trajectory-view';
import { LANE_OF, packLanes, placeSpan, sameSpans, timelineAxis } from '@/features/trace/timeline';
import type { PlacedSpan, SpanKind, TimelineAxis, TimelineSpan } from '@/features/trace/timeline';

/** 進行中的輪多久換一次「現在」。 */
export const TIMELINE_TICK_MS = 1000;

export const SPAN_KIND_LABEL: Readonly<Record<SpanKind, string>> = {
  call: '模型呼叫',
  'call-error': '模型呼叫失敗',
  'call-aborted': '模型呼叫中止',
  'retry-wait': '重試前的等待',
  approval: '核准等待',
  tool: '工具',
  'tool-error': '工具失敗',
};

const SPAN_CLASS: Readonly<Record<SpanKind, string>> = {
  call: 'bg-status-done',
  'call-error': 'bg-destructive',
  'call-aborted': 'bg-status-running',
  'retry-wait': 'border border-dashed border-muted-foreground',
  approval: 'bg-status-interrupted',
  tool: 'bg-brand',
  'tool-error': 'bg-destructive',
};

/** 失敗與中止的段：顏色以外的標記是斜紋（底色上疊一層頁面底色的細條）。 */
const HATCHED: ReadonlySet<SpanKind> = new Set(['call-error', 'call-aborted', 'tool-error']);
const HATCH = {
  backgroundImage:
    'repeating-linear-gradient(135deg, transparent 0 3px, var(--background) 3px 5px)',
} as const;

const KIND_ORDER: readonly SpanKind[] = [
  'call',
  'call-error',
  'call-aborted',
  'retry-wait',
  'approval',
  'tool',
  'tool-error',
];

function useServerNow(running: boolean): number | undefined {
  const [now, setNow] = useState<number | undefined>(() => serverClock.now());
  useEffect(() => {
    if (!running) return;
    setNow(serverClock.now());
    const timer = setInterval(() => setNow(serverClock.now()), TIMELINE_TICK_MS);
    return () => clearInterval(timer);
  }, [running]);
  return running ? now : undefined;
}

function rangeText(placed: PlacedSpan): string {
  const end = placed.open ? '現在' : clockText(placed.end);
  return `${clockText(placed.span.start)}–${end}`;
}

/** 一段的名稱：起訖、名稱、耗時與狀態；給按鈕的 `aria-label`，也是圖下方那一行。 */
export function spanText(placed: PlacedSpan): string {
  const { span } = placed;
  const status =
    placed.open && span.kind !== 'approval'
      ? '進行中'
      : placed.open
        ? '還沒決定'
        : span.kind === 'call-error' || span.kind === 'tool-error'
          ? '失敗'
          : span.kind === 'call-aborted'
            ? '中止'
            : undefined;
  // 時刻在前：同一顆呼叫在列表裡也有一顆以名稱開頭的按鈕，名稱開頭不同，報讀與搜尋才分得開。
  const parts = [
    `${rangeText(placed)} ${span.name}`,
    `耗時 ${durationText(placed.end - span.start)}`,
  ];
  if (status !== undefined) parts.push(status);
  return parts.join('，');
}

/** 圖的名稱：這一輪有幾次模型呼叫、幾顆工具、幾次核准等待，最久的工具是哪一顆。 */
export function timelineSummary(number: number | undefined, placed: readonly PlacedSpan[]): string {
  const calls = placed.filter(
    (p) => LANE_OF[p.span.kind] === 'model' && p.span.kind !== 'retry-wait',
  );
  const tools = placed.filter((p) => LANE_OF[p.span.kind] === 'tool');
  const approvals = placed.filter((p) => p.span.kind === 'approval');
  const head = number === undefined ? '這一輪的執行時間線' : `第 ${number} 輪的執行時間線`;
  const counts = [`${calls.length} 次模型呼叫`, `${tools.length} 個工具`];
  if (approvals.length > 0) counts.push(`${approvals.length} 次核准等待`);
  let text = `${head}：${counts.join('、')}`;
  const longest = tools.reduce<PlacedSpan | undefined>(
    (best, p) =>
      best === undefined || p.end - p.span.start > best.end - best.span.start ? p : best,
    undefined,
  );
  if (longest !== undefined) {
    text += `，最久的工具是 ${longest.span.name}（${durationText(longest.end - longest.span.start)}）`;
  }
  return text;
}

export interface TurnTimelineProps {
  readonly spans: readonly TimelineSpan[];
  readonly number: number | undefined;
  readonly time: number;
  readonly endTime: number | undefined;
  /** 還在進行或停在等人：軸畫到現在。 */
  readonly running: boolean;
  /** 點（或按 Enter）一段。 */
  readonly onSpan: (span: TimelineSpan) => void;
}

function TurnTimelineView({ spans, number, time, endTime, running, onSpan }: TurnTimelineProps) {
  const now = useServerNow(running);
  const lanes = useMemo(() => packLanes(spans), [spans]);
  const { start: axisStart, end: axisEnd } = timelineAxis(spans, { time, endTime, running }, now);
  const placed = useMemo(() => {
    const axis: TimelineAxis = { start: axisStart, end: axisEnd };
    const map = new Map<string, PlacedSpan>();
    for (const span of spans) map.set(span.key, placeSpan(span, axis));
    return map;
  }, [spans, axisStart, axisEnd]);
  const order = useMemo(
    () => [...spans].sort((a, b) => a.start - b.start || a.key.localeCompare(b.key)),
    [spans],
  );
  const [active, setActive] = useState<string | undefined>(undefined);
  const [current, setCurrent] = useState<string | undefined>(undefined);
  const tabStop = order.some((span) => span.key === current) ? current : order[0]?.key;
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const kinds = KIND_ORDER.filter((kind) => spans.some((span) => span.kind === kind));
  const shown = active === undefined ? undefined : placed.get(active);
  const summary = timelineSummary(number, [...placed.values()]);
  const move = (event: KeyboardEvent, key: string) => {
    const at = order.findIndex((span) => span.key === key);
    const target =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? order[Math.min(at + 1, order.length - 1)]
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? order[Math.max(at - 1, 0)]
          : event.key === 'Home'
            ? order[0]
            : event.key === 'End'
              ? order.at(-1)
              : undefined;
    if (target === undefined) return;
    event.preventDefault();
    setCurrent(target.key);
    buttons.current.get(target.key)?.focus();
  };
  return (
    <div className="px-2 pb-2" data-testid="trace-timeline">
      <div role="group" aria-label={summary} className="flex flex-col gap-1">
        {lanes.map((lane) => (
          <div
            key={lane.key}
            className="flex items-center gap-2"
            data-testid="trace-timeline-lane"
            data-group={lane.group}
          >
            <span aria-hidden className="text-muted-foreground w-20 shrink-0 truncate text-tip">
              {lane.label}
            </span>
            <div className="bg-muted relative h-5 min-w-0 flex-1 rounded-sm">
              {lane.spans.map((span) => {
                const at = placed.get(span.key);
                if (at === undefined) return null;
                return (
                  <button
                    key={span.key}
                    ref={(element) => {
                      if (element === null) buttons.current.delete(span.key);
                      else buttons.current.set(span.key, element);
                    }}
                    type="button"
                    tabIndex={span.key === tabStop ? 0 : -1}
                    aria-label={spanText(at)}
                    data-testid="trace-timeline-span"
                    data-kind={span.kind}
                    data-key={span.key}
                    data-open={at.open ? '' : undefined}
                    data-dimmed={active !== undefined && active !== span.key ? '' : undefined}
                    className={cn(
                      'absolute inset-y-0.5 rounded-sm focus-visible:-outline-offset-2',
                      SPAN_CLASS[span.kind],
                      active !== undefined && active !== span.key && 'opacity-30',
                    )}
                    style={{
                      left: `${at.left * 100}%`,
                      width: `max(${at.width * 100}%, 2px)`,
                      ...(HATCHED.has(span.kind) ? HATCH : {}),
                    }}
                    onClick={() => {
                      setCurrent(span.key);
                      onSpan(span);
                    }}
                    onKeyDown={(event) => move(event, span.key)}
                    onMouseEnter={() => setActive(span.key)}
                    onMouseLeave={() => setActive(undefined)}
                    onFocus={() => {
                      setActive(span.key);
                      setCurrent(span.key);
                    }}
                    onBlur={() => setActive(undefined)}
                  />
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <p
        // 按鈕的名稱已經帶同一句，這一行只給看得見的人。
        aria-hidden
        className="text-muted-foreground mt-1 min-h-4 truncate text-tip tabular-nums"
        data-testid="trace-timeline-detail"
      >
        {shown === undefined ? '' : spanText(shown)}
      </p>
      <ul
        aria-hidden
        role="list"
        className="text-muted-foreground mt-1 flex flex-wrap gap-x-3 text-tip"
      >
        {kinds.map((kind) => (
          <li key={kind} className="flex items-center gap-1" data-testid="trace-timeline-legend">
            <span
              className={cn('inline-block h-2.5 w-4 rounded-sm', SPAN_CLASS[kind])}
              style={HATCHED.has(kind) ? HATCH : undefined}
            />
            {SPAN_KIND_LABEL[kind]}
          </li>
        ))}
      </ul>
    </div>
  );
}

export const TurnTimeline = memo(
  TurnTimelineView,
  (previous, next) =>
    sameSpans(previous.spans, next.spans) &&
    previous.number === next.number &&
    previous.time === next.time &&
    previous.endTime === next.endTime &&
    previous.running === next.running &&
    previous.onSpan === next.onSpan,
);
