import { z } from 'zod';

import { CONTENT_TOP, el, frame, text, textHeight, titleWidth } from './svg.js';
import { THEME } from './theme.js';
import { maxLineWidth, wrapText } from './text.js';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期要寫成 YYYY-MM-DD');
export const ganttSchema = z.object({
  tasks: z
    .array(z.object({ name: z.string().min(1), start: date, end: date }))
    .min(1)
    .max(30),
});
export type GanttData = z.infer<typeof ganttSchema>;
export const GANTT_SHAPE =
  '{"tasks":[{"name":"需求訪談","start":"2026-01-05","end":"2026-02-13"}]}；日期寫成 YYYY-MM-DD，end 不早於 start';

const DAY = 86_400_000;
const toDay = (value: string): number => Math.floor(Date.parse(`${value}T00:00:00Z`) / DAY);
const monthStart = (day: number): number => {
  const d = new Date(day * DAY);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / DAY;
};
const nextMonth = (day: number): number => {
  const d = new Date(day * DAY);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / DAY;
};

export function renderGantt(title: string, data: GanttData): string {
  for (const t of data.tasks) {
    if (Number.isNaN(toDay(t.start)) || Number.isNaN(toDay(t.end)))
      throw new Error(`「${t.name}」的日期不是有效日期`);
    if (toDay(t.end) < toDay(t.start)) throw new Error(`「${t.name}」的 end 早於 start`);
  }
  const first = Math.min(...data.tasks.map((t) => toDay(t.start)));
  const last = Math.max(...data.tasks.map((t) => toDay(t.end))) + 1;
  const from = monthStart(first);
  const to = nextMonth(last - 1);
  const nameLines = data.tasks.map((t) => wrapText(t.name, THEME.labelSize, 180));
  const nameW = Math.max(...nameLines.map((l) => maxLineWidth(l, THEME.labelSize))) + 16;
  const plotLeft = THEME.margin + nameW;
  const width = Math.max(720, titleWidth(title));
  const plotRight = width - THEME.margin;
  const x = (day: number): number =>
    plotLeft + ((day - from) / (to - from)) * (plotRight - plotLeft);
  const top = CONTENT_TOP;
  const headerH = 24;
  const rowH = (i: number): number =>
    Math.max(30, textHeight(nameLines[i]!.length, THEME.labelSize) + 12);
  const parts: string[] = [];
  const months: number[] = [];
  for (let m = from; m < to; m = nextMonth(m)) months.push(m);
  const every = Math.max(1, Math.ceil(46 / ((plotRight - plotLeft) / months.length)));
  months.forEach((m, i) => {
    parts.push(
      el('line', {
        x1: x(m),
        x2: x(m),
        y1: top + headerH - 4,
        y2: 0,
        stroke: THEME.grid,
        'stroke-width': 1,
        'data-role': 'grid',
      }),
    );
    if (i % every === 0) {
      const d = new Date(m * DAY);
      const label =
        d.getUTCMonth() === 0 || i === 0
          ? `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}`
          : `${d.getUTCMonth() + 1}月`;
      parts.push(text([label], x(m) + 3, top + 14, { size: THEME.smallSize, fill: THEME.muted }));
    }
  });
  let y = top + headerH;
  data.tasks.forEach((t, i) => {
    const h = rowH(i);
    parts.push(
      text(
        nameLines[i]!,
        plotLeft - 10,
        y + (h - textHeight(nameLines[i]!.length, THEME.labelSize)) / 2 + THEME.labelSize,
        { size: THEME.labelSize, anchor: 'end' },
      ),
    );
    const x0 = x(toDay(t.start));
    const x1 = x(toDay(t.end) + 1);
    parts.push(
      el('rect', {
        x: x0,
        y: y + h / 2 - 8,
        width: Math.max(4, x1 - x0),
        height: 16,
        rx: 4,
        fill: THEME.series[i % THEME.series.length]!,
        'data-role': 'bar',
      }),
    );
    y += h;
  });
  const grids = parts.map((p) => p.replace('y2="0"', `y2="${y}"`));
  return frame(title, width, y + THEME.margin, grids.join(''));
}
