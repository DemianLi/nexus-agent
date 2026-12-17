import type { TrajectoryCall, TrajectoryTool, TrajectoryTurn } from '@nexus/wire';

export type SpanKind =
  'call' | 'call-error' | 'call-aborted' | 'retry-wait' | 'approval' | 'tool' | 'tool-error';

export type LaneGroup = 'model' | 'approval' | 'tool';

export const LANE_OF: Readonly<Record<SpanKind, LaneGroup>> = {
  call: 'model',
  'call-error': 'model',
  'call-aborted': 'model',
  'retry-wait': 'model',
  approval: 'approval',
  tool: 'tool',
  'tool-error': 'tool',
};

export interface TimelineSpan {
  /** 這一組裡唯一的鍵；同一毫秒的兩段也分得開。 */
  readonly key: string;
  readonly kind: SpanKind;
  /** 段的名稱：模型呼叫寫第幾次，工具寫工具名，核准寫被問的工具名。工具泳道照它分。 */
  readonly name: string;
  readonly start: number;
  /** 收尾的時刻；還沒收（還在跑、還沒決定）沒有。 */
  readonly end?: number;
  /** 點這一段要捲到的那一列（觀測分頁的列鍵）。 */
  readonly rowKey: string;
  /** 那一列沒畫出來（工具的條目沒載入）時改捲到這一列：工具所屬的模型呼叫。 */
  readonly fallbackRowKey?: string;
}

/** 一組的輪：第一段與併進來的續接段，各帶這一段第一次呼叫在整組裡是第幾次（1 起，含被摺掉的）。 */
export interface TimelinePart {
  readonly turn: TrajectoryTurn;
  readonly firstCall: number;
}

interface Asked {
  readonly key: string;
  readonly rowKey: string;
  readonly tool: string;
  readonly callId: string | undefined;
  readonly start: number;
  readonly decidedAt: number | undefined;
}

function callKind(call: TrajectoryCall): SpanKind {
  if (call.outcome === 'error') return 'call-error';
  if (call.outcome === 'aborted') return 'call-aborted';
  return 'call';
}

function toolEnd(tool: TrajectoryTool): number | undefined {
  if (tool.endTime !== undefined) return tool.endTime;
  if (tool.durationMs !== undefined) return tool.time + tool.durationMs;
  return tool.status === 'running' ? undefined : tool.time;
}

/** 被單輪上限摺掉的呼叫畫不出來。核准等待畫到決定，被問的工具比決定早開跑時只畫到工具開跑，兩段不重疊。 */
export function timelineSpans(parts: readonly TimelinePart[]): TimelineSpan[] {
  const spans: TimelineSpan[] = [];
  const asked: Asked[] = [];
  for (const { turn, firstCall } of parts) {
    turn.calls.forEach((call, c) => {
      const callRow = `call-${call.id}`;
      spans.push({
        key: callRow,
        kind: callKind(call),
        name: `模型呼叫 #${firstCall + c}`,
        start: call.time,
        ...(call.endTime === undefined ? {} : { end: call.endTime }),
        rowKey: callRow,
      });
      for (const retry of call.retries) {
        const key = `retry-${call.id}-${retry.retry}`;
        spans.push({
          key,
          kind: 'retry-wait',
          name: `重試 ${retry.retry}/${retry.maxRetries} 前的等待`,
          start: retry.time,
          ...(retry.waitedMs === undefined ? {} : { end: retry.time + retry.waitedMs }),
          rowKey: key,
        });
      }
      for (const tool of call.tools) spans.push(toolSpan(tool, callRow));
    });
    for (const tool of turn.looseTools) spans.push(toolSpan(tool, undefined));
    for (const decision of turn.decisions) {
      if (decision.kind !== 'interrupt' || decision.approval === undefined) continue;
      asked.push({
        key: `approval-${decision.seq}`,
        rowKey: `signal-${decision.seq}`,
        tool: decision.approval.tool,
        callId: decision.approval.callId,
        start: decision.time,
        decidedAt: decision.approval.decidedAt,
      });
    }
  }
  const startOf = new Map(spans.map((span) => [span.key, span.start]));
  for (const ask of asked) {
    const ran = ask.callId === undefined ? undefined : startOf.get(`tool-${ask.callId}`);
    const end =
      ran === undefined
        ? ask.decidedAt
        : ask.decidedAt === undefined
          ? ran
          : Math.min(ask.decidedAt, ran);
    spans.push({
      key: ask.key,
      kind: 'approval',
      name: `核准 ${ask.tool}`,
      start: end === undefined ? ask.start : Math.min(ask.start, end),
      ...(end === undefined ? {} : { end }),
      rowKey: ask.rowKey,
    });
  }
  return spans;
}

function toolSpan(tool: TrajectoryTool, callRow: string | undefined): TimelineSpan {
  const end = toolEnd(tool);
  return {
    key: `tool-${tool.callId}`,
    kind: tool.status === 'error' ? 'tool-error' : 'tool',
    name: tool.name,
    start: tool.time,
    ...(end === undefined ? {} : { end }),
    rowKey: `tool-${tool.callId}`,
    ...(callRow === undefined ? {} : { fallbackRowKey: callRow }),
  };
}

export interface Lane {
  readonly key: string;
  readonly group: LaneGroup;
  /** 泳道的名稱：模型、核准等待、工具名；同名開了好幾條的，第二條起加序號。 */
  readonly label: string;
  readonly spans: readonly TimelineSpan[];
}

export const MODEL_LANE_LABEL = '模型';
export const APPROVAL_LANE_LABEL = '核准等待';

/** 同一類裡照開始的先後放進第一條已經收了的泳道，放不下另開；還沒收的段一直佔著。順序：模型、核准等待、工具照第一次出現。 */
export function packLanes(spans: readonly TimelineSpan[]): Lane[] {
  const classes = new Map<string, { group: LaneGroup; name: string; spans: TimelineSpan[] }>();
  for (const span of spans) {
    const group = LANE_OF[span.kind];
    const id = group === 'tool' ? `tool:${span.name}` : group;
    const found = classes.get(id);
    if (found === undefined) classes.set(id, { group, name: span.name, spans: [span] });
    else found.spans.push(span);
  }
  const order: LaneGroup[] = ['model', 'approval', 'tool'];
  const lanes: Lane[] = [];
  for (const group of order) {
    for (const [id, cls] of classes) {
      if (cls.group !== group) continue;
      const sorted = [...cls.spans].sort((a, b) => a.start - b.start);
      const packed: { free: number; spans: TimelineSpan[] }[] = [];
      for (const span of sorted) {
        const lane = packed.find((candidate) => candidate.free <= span.start);
        const free = span.end ?? Number.POSITIVE_INFINITY;
        if (lane === undefined) packed.push({ free, spans: [span] });
        else {
          lane.free = free;
          lane.spans.push(span);
        }
      }
      const base =
        group === 'model'
          ? MODEL_LANE_LABEL
          : group === 'approval'
            ? APPROVAL_LANE_LABEL
            : cls.name;
      packed.forEach((lane, i) =>
        lanes.push({
          key: `${id}#${i}`,
          group,
          label: i === 0 ? base : `${base}（${i + 1}）`,
          spans: lane.spans,
        }),
      );
    }
  }
  return lanes;
}

/** 一段畫在軸上的位置：左緣與寬度是軸長的比例（0–1），`end` 是畫到哪（還沒收的段換成軸尾）。 */
export interface PlacedSpan {
  readonly span: TimelineSpan;
  readonly end: number;
  readonly left: number;
  readonly width: number;
  /** 還沒收：畫到軸尾。 */
  readonly open: boolean;
}

export interface TimelineAxis {
  readonly start: number;
  readonly end: number;
}

/** 進行中的輪畫到 `now`；沒有 `now` 或收尾沒記輪尾時，畫到這一輪已知的最後一個時刻。 */
export function timelineAxis(
  spans: readonly TimelineSpan[],
  turn: { readonly time: number; readonly endTime?: number | undefined; readonly running: boolean },
  now: number | undefined,
): TimelineAxis {
  let known = turn.time;
  for (const span of spans) known = Math.max(known, span.end ?? span.start);
  const last = turn.running ? now : turn.endTime;
  return { start: turn.time, end: last === undefined ? known : Math.max(last, known) };
}

/** 還沒收的段畫到軸尾。 */
export function placeSpan(span: TimelineSpan, axis: TimelineAxis): PlacedSpan {
  const length = Math.max(axis.end - axis.start, 1);
  const open = span.end === undefined;
  const end = Math.min(span.end ?? axis.end, axis.end);
  const start = Math.max(Math.min(span.start, end), axis.start);
  return {
    span,
    end,
    left: (start - axis.start) / length,
    width: (end - start) / length,
    open,
  };
}

export function sameSpans(a: readonly TimelineSpan[], b: readonly TimelineSpan[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  return a.every((span, i) => {
    const other = b[i];
    return (
      other !== undefined &&
      span.key === other.key &&
      span.kind === other.kind &&
      span.name === other.name &&
      span.start === other.start &&
      span.end === other.end &&
      span.rowKey === other.rowKey &&
      span.fallbackRowKey === other.fallbackRowKey
    );
  });
}
