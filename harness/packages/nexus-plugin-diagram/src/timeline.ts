import { z } from 'zod';

import { CONTENT_TOP, el, frame, text, textHeight, titleWidth } from './svg.js';
import { THEME } from './theme.js';
import { maxLineWidth, textWidth, wrapText } from './text.js';

export const timelineSchema = z.object({
  events: z
    .array(
      z.object({ date: z.string().min(1), label: z.string().min(1), note: z.string().optional() }),
    )
    .min(1)
    .max(30),
});
export type TimelineData = z.infer<typeof timelineSchema>;
export const TIMELINE_SHAPE =
  '{"events":[{"date":"2026-01","label":"立項","note":"可省略"},{"date":"2026-06","label":"驗收"}]}；依時間先後排好';

export function renderTimeline(title: string, data: TimelineData): string {
  const dateFont = THEME.labelSize;
  const dateW = Math.min(
    150,
    Math.max(...data.events.map((e) => textWidth(e.date, dateFont))) + 12,
  );
  const lineX = THEME.margin + dateW + 16;
  const bodyX = lineX + 22;
  const bodyMax = 440;
  let y = CONTENT_TOP + 8;
  const parts: string[] = [];
  const rows = data.events.map((event) => {
    const labelLines = wrapText(event.label, THEME.labelSize, bodyMax);
    const noteLines =
      event.note === undefined ? [] : wrapText(event.note, THEME.smallSize, bodyMax);
    const dateLines = wrapText(event.date, dateFont, dateW);
    const h = Math.max(
      textHeight(labelLines.length, THEME.labelSize) +
        (noteLines.length > 0 ? textHeight(noteLines.length, THEME.smallSize) + 4 : 0),
      textHeight(dateLines.length, dateFont),
    );
    return { labelLines, noteLines, dateLines, h };
  });
  const startY = y;
  rows.forEach((row, i) => {
    parts.push(
      el('circle', {
        cx: lineX,
        cy: y + THEME.labelSize - 4,
        r: 5,
        fill: i === 0 ? THEME.accent : THEME.nodeFill,
        stroke: THEME.accent,
        'stroke-width': 2,
        'data-role': 'marker',
      }),
    );
    parts.push(
      text(row.dateLines, lineX - 16, y + THEME.labelSize, {
        size: dateFont,
        anchor: 'end',
        weight: 'bold',
        fill: THEME.accent,
      }),
    );
    parts.push(text(row.labelLines, bodyX, y + THEME.labelSize, { size: THEME.labelSize }));
    if (row.noteLines.length > 0) {
      parts.push(
        text(
          row.noteLines,
          bodyX,
          y + textHeight(row.labelLines.length, THEME.labelSize) + THEME.smallSize + 2,
          { size: THEME.smallSize, fill: THEME.muted },
        ),
      );
    }
    y += row.h + 22;
  });
  const lastMarker = y - 22 - rows[rows.length - 1]!.h + THEME.labelSize - 4;
  const spine = el('line', {
    x1: lineX,
    x2: lineX,
    y1: startY + THEME.labelSize - 4,
    y2: lastMarker,
    stroke: THEME.line,
    'stroke-width': 2,
    'data-role': 'spine',
  });
  const widest = Math.max(
    ...rows.map((r) =>
      Math.max(
        maxLineWidth(r.labelLines, THEME.labelSize),
        maxLineWidth(r.noteLines, THEME.smallSize),
      ),
    ),
  );
  const width = Math.max(titleWidth(title), bodyX + widest + THEME.margin);
  return frame(title, width, y - 22 + THEME.margin, spine + parts.join(''));
}
