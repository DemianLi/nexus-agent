import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent } from 'react';

import { cn } from '@/lib/utils';
import { serverClock } from '@/shared/connection/server-clock';
import { clockText, durationText } from '@/features/trace/trajectory-view';
import {
  APPROVAL_LANE_LABEL,
  LANE_OF,
  coveredMs,
  laneSecondsText,
  packLanes,
  placeSpan,
  sameSpans,
  timelineAxis,
} from '@/features/trace/timeline';
import type { PlacedSpan, SpanKind, TimelineAxis, TimelineSpan } from '@/features/trace/timeline';

export const TIMELINE_TICK_MS = 1000;

export const SPAN_KIND_LABEL: Readonly<Record<SpanKind, string>> = {
  call: '模型呼叫',
  'call-error': '模型呼叫失敗',
  'call-aborted': '模型呼叫中止',
  'retry-wait': '重試前的等待',
  approval: APPROVAL_LANE_LABEL,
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

const HATCHED: ReadonlySet<SpanKind> = new Set(['call-error', 'call-aborted', 'tool-error']);
const HATCH = {
  backgroundImage:
    'repeating-linear-gradient(135deg, transparent 0 3px, var(--background) 3px 5px)',
} as const;

/** 圖例只解釋顏色加斜紋或虛線才分得出的狀態，這張圖用到才列。 */
const LEGEND: readonly { readonly label: string; readonly kinds: readonly SpanKind[] }[] = [
  { label: '失敗', kinds: ['call-error', 'tool-error'] },
  { label: '中止', kinds: ['call-aborted'] },
  { label: SPAN_KIND_LABEL['retry-wait'], kinds: ['retry-wait'] },
];

/** 進行中時每秒換一次的 server 時刻；主數字與時間線用同一份，兩邊畫到同一個時刻。 */
export function useServerNow(running: boolean): number | undefined {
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
  const parts = [
    `${rangeText(placed)} ${span.name}`,
    `耗時 ${durationText(placed.end - span.start)}`,
  ];
  if (status !== undefined) parts.push(status);
  return parts.join('，');
}

export function timelineSummary(number: number | undefined, placed: readonly PlacedSpan[]): string {
  const calls = placed.filter(
    (p) => LANE_OF[p.span.kind] === 'model' && p.span.kind !== 'retry-wait',
  );
  const tools = placed.filter((p) => LANE_OF[p.span.kind] === 'tool');
  const approvals = placed.filter((p) => p.span.kind === 'approval');
  const head = number === undefined ? '這一輪的執行時間線' : `第 ${number} 輪的執行時間線`;
  const counts = [`${calls.length} 次模型呼叫`, `${tools.length} 個工具`];
  if (approvals.length > 0) counts.push(`${approvals.length} 次${APPROVAL_LANE_LABEL}`);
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
  /** server 時鐘的現在；沒進行中或沒有樣本時沒有。 */
  readonly now?: number | undefined;
  /** 這一輪有摺掉的呼叫：畫不出來的那些沒算進秒數，秒數是下限。 */
  readonly lowerBound?: boolean;
  /** 點（或按 Enter）一段。 */
  readonly onSpan: (span: TimelineSpan) => void;
}

function TurnTimelineView({
  spans,
  number,
  time,
  endTime,
  running,
  now,
  lowerBound = false,
  onSpan,
}: TurnTimelineProps) {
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
  const legend = LEGEND.flatMap(({ label, kinds }) => {
    const kind = kinds.find((candidate) => spans.some((span) => span.kind === candidate));
    return kind === undefined ? [] : [{ label, kind }];
  });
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
        {lanes.map((lane) => {
          const inLane = lane.layers.flat().flatMap((span) => placed.get(span.key) ?? []);
          const seconds = laneSecondsText(coveredMs(inLane, { start: axisStart, end: axisEnd }));
          return (
            <div
              key={lane.group}
              className="flex items-start gap-2"
              data-testid="trace-timeline-lane"
              data-group={lane.group}
            >
              <div className="text-muted-foreground w-20 shrink-0 text-tip">
                <p className="truncate" data-testid="trace-timeline-lane-name">
                  {lane.label}
                </p>
                <p className="tabular-nums" data-testid="trace-timeline-lane-seconds">
                  {lowerBound ? `下限 ${seconds}` : seconds}
                </p>
              </div>
              <div className="bg-muted min-w-0 flex-1 rounded-sm">
                {lane.layers.map((layer) => (
                  <div
                    key={layer[0]!.key}
                    className="@container relative h-6"
                    data-testid="trace-timeline-layer"
                  >
                    {layer.map((span) => {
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
                            'absolute inset-y-0 min-w-6 rounded-sm focus-visible:-outline-offset-2',
                            active !== undefined && active !== span.key && 'opacity-30',
                          )}
                          style={{ left: `${at.left * 100}%`, width: `${at.width * 100}%` }}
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
                        >
                          <span
                            aria-hidden
                            data-testid="trace-timeline-bar"
                            className={cn(
                              'absolute inset-y-1 left-0 rounded-sm',
                              SPAN_CLASS[span.kind],
                            )}
                            style={{
                              width: `max(${at.width * 100}cqw, 2px)`,
                              ...(HATCHED.has(span.kind) ? HATCH : {}),
                            }}
                          />
                        </button>
                      );
                    })}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </div>
      <p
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
        {legend.map(({ label, kind }) => (
          <li key={label} className="flex items-center gap-1" data-testid="trace-timeline-legend">
            <span
              className={cn('inline-block h-2.5 w-4 rounded-sm', SPAN_CLASS[kind])}
              style={HATCHED.has(kind) ? HATCH : undefined}
            />
            {label}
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
    previous.now === next.now &&
    previous.lowerBound === next.lowerBound &&
    previous.onSpan === next.onSpan,
);
