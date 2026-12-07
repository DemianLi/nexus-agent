import { z } from 'zod';

import { FLOW_SHAPE, flowSchema, renderFlow } from './flow.js';
import { GANTT_SHAPE, ganttSchema, renderGantt } from './gantt.js';
import { PIE_SHAPE, pieSchema, renderPie } from './pie.js';
import { SEQUENCE_SHAPE, renderSequence, sequenceSchema } from './sequence.js';
import { SERIES_SHAPE, renderBar, renderLine, seriesSchema } from './series.js';
import { TIMELINE_SHAPE, renderTimeline, timelineSchema } from './timeline.js';
import { TREE_SHAPE, renderTree, treeSchema } from './tree.js';
import { MAX_SVG_BYTES } from './theme.js';

/** 出廠支援的圖類型，順序就是工具 schema 的 enum 順序。 */
export const DIAGRAM_TYPES = [
  'flow',
  'tree',
  'bar',
  'line',
  'pie',
  'timeline',
  'sequence',
  'gantt',
] as const;
export type DiagramType = (typeof DIAGRAM_TYPES)[number];

interface Entry {
  readonly shape: string;
  readonly parse: (
    data: unknown,
  ) => { success: true; data: unknown } | { success: false; error: z.ZodError };
  readonly render: (title: string, data: never) => string;
}

const entry = <T>(
  shape: string,
  schema: z.ZodType<T>,
  render: (title: string, data: T) => string,
): Entry => ({
  shape,
  parse: (data) => schema.safeParse(data),
  render: render as Entry['render'],
});

const TYPES: Readonly<Record<DiagramType, Entry>> = {
  flow: entry(FLOW_SHAPE, flowSchema, renderFlow),
  tree: entry(TREE_SHAPE, treeSchema, renderTree),
  bar: entry(SERIES_SHAPE, seriesSchema, renderBar),
  line: entry(SERIES_SHAPE, seriesSchema, renderLine),
  pie: entry(PIE_SHAPE, pieSchema, renderPie),
  timeline: entry(TIMELINE_SHAPE, timelineSchema, renderTimeline),
  sequence: entry(SEQUENCE_SHAPE, sequenceSchema, renderSequence),
  gantt: entry(GANTT_SHAPE, ganttSchema, renderGantt),
};

export type DrawResult =
  { readonly ok: true; readonly svg: string } | { readonly ok: false; readonly message: string };

/** 驗資料、排版、輸出 SVG。失敗的訊息交給模型，帶這一類期望的資料形狀。 */
export function drawDiagram(type: DiagramType, title: string, data: unknown): DrawResult {
  const spec = TYPES[type];
  const parsed = spec.parse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const where = issue.path.length === 0 ? 'data' : `data.${issue.path.join('.')}`;
    return {
      ok: false,
      message: `${type} 的資料不對（${where}：${issue.message}）。形狀：${spec.shape}`,
    };
  }
  let svg: string;
  try {
    svg = spec.render(title, parsed.data as never);
  } catch (error) {
    return {
      ok: false,
      message: `${type} 畫不出來：${error instanceof Error ? error.message : String(error)}。形狀：${spec.shape}`,
    };
  }
  if (Buffer.byteLength(svg) > MAX_SVG_BYTES) {
    return {
      ok: false,
      message: `圖太大（超過 ${MAX_SVG_BYTES} 位元組），請減少節點或資料點，或拆成幾張圖。`,
    };
  }
  return { ok: true, svg };
}
