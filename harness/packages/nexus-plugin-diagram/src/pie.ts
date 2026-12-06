import { z } from 'zod';

import { fmt } from './chart-common.js';
import { CONTENT_TOP, el, frame, n, text, titleWidth } from './svg.js';
import { THEME } from './theme.js';
import { textWidth, wrapText } from './text.js';

export const pieSchema = z.object({
  items: z
    .array(z.object({ label: z.string().min(1), value: z.number().positive() }))
    .min(1)
    .max(12),
  unit: z.string().optional(),
});
export type PieData = z.infer<typeof pieSchema>;
export const PIE_SHAPE =
  '{"items":[{"label":"甲","value":40},{"label":"乙","value":60}],"unit":"件"}；value 要是正數';

export function renderPie(title: string, data: PieData): string {
  const total = data.items.reduce((s, i) => s + i.value, 0);
  const r = 100;
  const cx = THEME.margin + r + 8;
  const cy = CONTENT_TOP + r + 12;
  const legendX = cx + r + 40;
  const rows = data.items.map((item) => {
    const percent = `${fmt((item.value / total) * 100)}%`;
    const value = `${fmt(item.value)}${data.unit ?? ''}`;
    return { lines: wrapText(item.label, THEME.labelSize, 200), percent, value };
  });
  const colW =
    Math.max(
      ...rows.map((row) => Math.max(...row.lines.map((l) => textWidth(l, THEME.labelSize)))),
    ) + 18;
  const valueX = legendX + colW + 16;
  const valueW = Math.max(
    ...rows.map((row) => textWidth(`${row.value}  ${row.percent}`, THEME.labelSize)),
  );
  const width = Math.max(valueX + valueW + THEME.margin, titleWidth(title));
  const parts: string[] = [];
  let angle = -Math.PI / 2;
  data.items.forEach((item, i) => {
    const sweep = (item.value / total) * Math.PI * 2;
    const color = THEME.series[i % THEME.series.length]!;
    if (data.items.length === 1) {
      parts.push(el('circle', { cx, cy, r, fill: color, 'data-role': 'slice' }));
    } else {
      const a1 = angle + sweep;
      const large = sweep > Math.PI ? 1 : 0;
      const d = `M${n(cx)} ${n(cy)} L${n(cx + r * Math.cos(angle))} ${n(cy + r * Math.sin(angle))} A${r} ${r} 0 ${large} 1 ${n(cx + r * Math.cos(a1))} ${n(cy + r * Math.sin(a1))} Z`;
      parts.push(
        el('path', {
          d,
          fill: color,
          stroke: THEME.paper,
          'stroke-width': 2,
          'data-role': 'slice',
        }),
      );
    }
    angle += sweep;
  });
  parts.push(el('circle', { cx, cy, r: 44, fill: THEME.paper, 'data-role': 'hole' }));
  let y = CONTENT_TOP + 14;
  data.items.forEach((_, i) => {
    const row = rows[i]!;
    const h = Math.max(24, row.lines.length * THEME.labelSize * THEME.lineHeight + 8);
    parts.push(
      el('rect', {
        x: legendX,
        y: y - 11,
        width: 12,
        height: 12,
        rx: 2,
        fill: THEME.series[i % THEME.series.length]!,
        'data-role': 'swatch',
      }),
    );
    parts.push(text(row.lines, legendX + 18, y, { size: THEME.labelSize }));
    parts.push(
      text([`${row.value}  ${row.percent}`], valueX, y, {
        size: THEME.labelSize,
        fill: THEME.muted,
      }),
    );
    y += h;
  });
  const height = Math.max(cy + r + THEME.margin, y + THEME.margin / 2);
  return frame(title, width, height, parts.join(''));
}
