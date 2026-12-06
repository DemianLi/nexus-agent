import { z } from 'zod';

import { CONTENT_TOP, el, frame, n, text, textHeight, titleWidth } from './svg.js';
import { THEME } from './theme.js';
import { maxLineWidth, wrapText } from './text.js';

export const sequenceSchema = z.object({
  actors: z.array(z.string().min(1)).min(2).max(8),
  messages: z
    .array(z.object({ from: z.string().min(1), to: z.string().min(1), text: z.string().min(1) }))
    .min(1)
    .max(40),
});
export type SequenceData = z.infer<typeof sequenceSchema>;
export const SEQUENCE_SHAPE =
  '{"actors":["使用者","系統"],"messages":[{"from":"使用者","to":"系統","text":"送出申請"},{"from":"系統","to":"使用者","text":"回覆結果"}]}；from／to 要是 actors 裡的名字';

export function renderSequence(title: string, data: SequenceData): string {
  const index = new Map<string, number>();
  data.actors.forEach((a, i) => {
    if (index.has(a)) throw new Error(`重複的 actor：${a}`);
    index.set(a, i);
  });
  for (const m of data.messages) {
    if (!index.has(m.from) || !index.has(m.to))
      throw new Error(`message 的 from／to 要是 actors 裡的名字：${m.from} → ${m.to}`);
  }
  const headLines = data.actors.map((a) => wrapText(a, THEME.labelSize, 110));
  const headW = headLines.map((lines) => Math.max(72, maxLineWidth(lines, THEME.labelSize) + 24));
  const headH = Math.max(...headLines.map((l) => textHeight(l.length, THEME.labelSize))) + 18;
  const count = data.actors.length;
  const gaps = Array.from({ length: count - 1 }, (_, i) => (headW[i]! + headW[i + 1]!) / 2 + 24);
  const msgLines = data.messages.map((m) => wrapText(m.text, THEME.smallSize + 1, 180));
  data.messages.forEach((m, mi) => {
    const a = index.get(m.from)!;
    const b = index.get(m.to)!;
    if (a === b) {
      if (a < count - 1) {
        const room = 40 + maxLineWidth(msgLines[mi]!, THEME.smallSize + 1) + 12;
        gaps[a] = Math.max(gaps[a]!, room);
      }
      return;
    }
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const need = maxLineWidth(msgLines[mi]!, THEME.smallSize + 1) + 36;
    if (hi - lo > 1) {
      const first = a < b ? lo : hi - 1;
      gaps[first] = Math.max(gaps[first]!, need);
      return;
    }
    const have = gaps[lo]!;
    if (have < need) gaps[lo] = need;
  });
  const centers: number[] = [THEME.margin + headW[0]! / 2];
  for (let i = 1; i < count; i += 1) centers.push(centers[i - 1]! + gaps[i - 1]!);
  const top = CONTENT_TOP;
  const parts: string[] = [];
  let y = top + headH + 22;
  const rowYs: number[] = [];
  data.messages.forEach((m, mi) => {
    const lines = msgLines[mi]!;
    const h = textHeight(lines.length, THEME.smallSize + 1);
    const self = m.from === m.to;
    y += h + 6;
    rowYs.push(y);
    const a = centers[index.get(m.from)!]!;
    const b = centers[index.get(m.to)!]!;
    if (self) {
      const d = `M${n(a)} ${n(y)} L${n(a + 34)} ${n(y)} L${n(a + 34)} ${n(y + 16)} L${n(a)} ${n(y + 16)}`;
      parts.push(
        el('path', {
          d,
          fill: 'none',
          stroke: THEME.ink,
          'stroke-width': THEME.strokeWidth,
          'marker-end': 'url(#arrow)',
          'data-role': 'edge',
        }),
      );
      parts.push(
        text(lines, a + 40, y - h + THEME.smallSize + 1 + 2, { size: THEME.smallSize + 1 }),
      );
      y += 16;
    } else {
      const dir = b > a ? 1 : -1;
      parts.push(
        el('line', {
          x1: a,
          x2: b - dir * 1,
          y1: y,
          y2: y,
          stroke: THEME.ink,
          'stroke-width': THEME.strokeWidth,
          'marker-end': 'url(#arrow)',
          'data-role': 'edge',
        }),
      );
      const spans = Math.abs(index.get(m.to)! - index.get(m.from)!) > 1;
      const labelX = spans ? a + dir * 8 : (a + b) / 2;
      parts.push(
        text(lines, labelX, y - h + THEME.smallSize + 1 - 4, {
          size: THEME.smallSize + 1,
          anchor: spans ? (dir > 0 ? 'start' : 'end') : 'middle',
        }),
      );
    }
    y += 22;
  });
  const bottom = y;
  const lifelines = centers
    .map((c) =>
      el('line', {
        x1: c,
        x2: c,
        y1: top + headH,
        y2: bottom,
        stroke: THEME.grid,
        'stroke-width': 1.5,
        'stroke-dasharray': '4 4',
        'data-role': 'lifeline',
      }),
    )
    .join('');
  const heads = data.actors
    .map((_, i) => {
      const x = centers[i]! - headW[i]! / 2;
      return el(
        'g',
        { 'data-role': 'node' },
        el('rect', {
          x,
          y: top,
          width: headW[i]!,
          height: headH,
          rx: THEME.radius,
          fill: THEME.ink,
          'data-role': 'node-shape',
        }) +
          text(
            headLines[i]!,
            centers[i]!,
            top + (headH - textHeight(headLines[i]!.length, THEME.labelSize)) / 2 + THEME.labelSize,
            { size: THEME.labelSize, anchor: 'middle', fill: THEME.paper },
          ),
      );
    })
    .join('');
  const defs = el(
    'defs',
    {},
    el(
      'marker',
      {
        id: 'arrow',
        viewBox: '0 0 10 10',
        refX: 9,
        refY: 5,
        markerWidth: 8,
        markerHeight: 8,
        orient: 'auto-start-reverse',
      },
      el('path', { d: 'M0 1 L9 5 L0 9 z', fill: THEME.ink }),
    ),
  );
  const right = Math.max(
    centers[count - 1]! + headW[count - 1]! / 2,
    ...data.messages.map((m, mi) =>
      m.from === m.to
        ? centers[index.get(m.from)!]! + 40 + maxLineWidth(msgLines[mi]!, THEME.smallSize + 1)
        : 0,
    ),
  );
  const width = Math.max(titleWidth(title), right + THEME.margin);
  return frame(title, width, bottom + THEME.margin, defs + lifelines + parts.join('') + heads);
}
