import { z } from 'zod';

import { fmt, niceScale, pathOf } from './chart-common.js';
import { CONTENT_TOP, el, frame, text, textHeight, titleWidth } from './svg.js';
import { THEME } from './theme.js';
import { textWidth, wrapText } from './text.js';

export const MAX_POINTS = 60;
export const MAX_SERIES = 6;

export const seriesSchema = z.object({
  labels: z.array(z.string()).min(1).max(MAX_POINTS),
  series: z
    .array(
      z.object({
        name: z.string().min(1),
        values: z.array(z.number().nullable()).min(1).max(MAX_POINTS),
      }),
    )
    .min(1)
    .max(MAX_SERIES),
  unit: z.string().optional(),
});
export type SeriesData = z.infer<typeof seriesSchema>;

export const SERIES_SHAPE =
  '{"labels":["1月","2月","3月"],"series":[{"name":"用電量","values":[120,135,98]}],"unit":"kWh"}；每個 series 的 values 數量要等於 labels，缺值用 null';

function check(data: SeriesData): void {
  for (const s of data.series) {
    if (s.values.length !== data.labels.length) {
      throw new Error(
        `series「${s.name}」有 ${s.values.length} 個值，labels 有 ${data.labels.length} 個，數量要一致`,
      );
    }
  }
}

function legend(
  names: readonly string[],
  x: number,
  y: number,
  maxWidth: number,
): { svg: string; height: number } {
  let cx = x;
  let cy = y;
  const rowHeight = 20;
  let svg = '';
  names.forEach((name, i) => {
    const w = 18 + textWidth(name, THEME.smallSize) + 18;
    if (cx > x && cx + w > x + maxWidth) {
      cx = x;
      cy += rowHeight;
    }
    svg += el('rect', {
      x: cx,
      y: cy - 9,
      width: 12,
      height: 12,
      rx: 2,
      fill: THEME.series[i % THEME.series.length]!,
      'data-role': 'swatch',
    });
    svg += text([name], cx + 18, cy + 2, { size: THEME.smallSize });
    cx += w;
  });
  return { svg, height: cy - y + rowHeight };
}

function bounds(data: SeriesData): { min: number; max: number } {
  let min = Infinity;
  let max = -Infinity;
  for (const s of data.series)
    for (const v of s.values)
      if (v !== null) {
        min = Math.min(min, v);
        max = Math.max(max, v);
      }
  if (min === Infinity) return { min: 0, max: 1 };
  return { min, max };
}

export function renderBar(title: string, data: SeriesData): string {
  check(data);
  const { min, max } = bounds(data);
  const scale = niceScale(min, max);
  const unit = data.unit;
  const labelFont = THEME.smallSize;
  const widestLabel = Math.max(...data.labels.map((l) => textWidth(l, labelFont)));
  const names = data.series.map((s) => s.name);
  const width = Math.max(560, titleWidth(title));
  const innerW = width - THEME.margin * 2;
  const top = CONTENT_TOP;
  const legendBox =
    data.series.length > 1 ? legend(names, THEME.margin, top + 10, innerW) : { svg: '', height: 0 };
  const plotTop = top + legendBox.height + (unit ? 22 : 8);
  const unitSvg = unit
    ? text([`單位：${unit}`], THEME.margin, plotTop - 10, {
        size: THEME.smallSize,
        fill: THEME.muted,
      })
    : '';
  const tickLabels = scale.ticks.map((t) => fmt(t));
  const parts: string[] = [legendBox.svg, unitSvg];
  const k = data.series.length;
  const axisW = Math.max(...tickLabels.map((t) => textWidth(t, labelFont))) + 10;
  const slotWidth = (innerW - axisW) / data.labels.length;
  const vertical = data.labels.length <= 12 && widestLabel + 8 <= slotWidth;
  if (vertical) {
    const plotLeft = THEME.margin + axisW;
    const plotRight = width - THEME.margin;
    const plotH = 240;
    const plotBottom = plotTop + plotH;
    const y = (v: number): number => plotBottom - ((v - scale.lo) / (scale.hi - scale.lo)) * plotH;
    scale.ticks.forEach((t, i) => {
      parts.push(
        el('line', {
          x1: plotLeft,
          x2: plotRight,
          y1: y(t),
          y2: y(t),
          stroke: THEME.grid,
          'stroke-width': 1,
          'data-role': 'grid',
        }),
      );
      parts.push(
        text([tickLabels[i]!], plotLeft - 6, y(t) + 4, {
          size: labelFont,
          anchor: 'end',
          fill: THEME.muted,
        }),
      );
    });
    const slot = (plotRight - plotLeft) / data.labels.length;
    const hasNegative = data.series.some((s) => s.values.some((v) => v !== null && v < 0));
    const labelY = plotBottom + (hasNegative ? 34 : 18);
    const barW = Math.min(46, (slot * 0.7) / k);
    data.labels.forEach((label, li) => {
      const groupW = barW * k;
      const gx = plotLeft + slot * li + (slot - groupW) / 2;
      data.series.forEach((s, si) => {
        const v = s.values[li];
        if (v === null || v === undefined) return;
        const top0 = Math.min(y(v), y(0));
        const h = Math.abs(y(v) - y(0));
        parts.push(
          el('rect', {
            x: gx + barW * si,
            y: top0,
            width: barW - 2,
            height: Math.max(h, 1),
            fill: THEME.series[si % THEME.series.length]!,
            'data-role': 'bar',
          }),
        );
        const vs = fmt(v);
        const ty = v >= 0 ? top0 - 5 : top0 + h + 13;
        if (k <= 2 || barW >= 30)
          parts.push(
            text([vs], gx + barW * si + (barW - 2) / 2, ty, {
              size: labelFont,
              anchor: 'middle',
              fill: THEME.muted,
            }),
          );
      });
      parts.push(
        text([label], plotLeft + slot * li + slot / 2, labelY, {
          size: labelFont,
          anchor: 'middle',
        }),
      );
    });
    parts.push(
      el('line', {
        x1: plotLeft,
        x2: plotRight,
        y1: y(0),
        y2: y(0),
        stroke: THEME.line,
        'stroke-width': 1.2,
        'data-role': 'axis',
      }),
    );
    return frame(title, width, labelY + 10 + THEME.margin / 2, parts.join(''));
  }
  const labelW = Math.min(180, widestLabel + 12);
  const negatives = data.series.flatMap((s) =>
    s.values.filter((v): v is number => v !== null && v < 0),
  );
  const negPad =
    negatives.length === 0
      ? 0
      : Math.max(...negatives.map((v) => textWidth(fmt(v), labelFont))) + 10;
  const labelEnd = THEME.margin + labelW;
  const plotLeft = labelEnd + negPad;
  const plotRight = width - THEME.margin - 56;
  const rowH = 16 * k + 12;
  const plotH = rowH * data.labels.length;
  const x = (v: number): number =>
    plotLeft + ((v - scale.lo) / (scale.hi - scale.lo)) * (plotRight - plotLeft);
  scale.ticks.forEach((t, i) => {
    parts.push(
      el('line', {
        x1: x(t),
        x2: x(t),
        y1: plotTop,
        y2: plotTop + plotH,
        stroke: THEME.grid,
        'stroke-width': 1,
        'data-role': 'grid',
      }),
    );
    parts.push(
      text([tickLabels[i]!], x(t), plotTop + plotH + 16, {
        size: labelFont,
        anchor: 'middle',
        fill: THEME.muted,
      }),
    );
  });
  data.labels.forEach((label, li) => {
    const rowTop = plotTop + rowH * li + 6;
    const lines = wrapText(label, labelFont, labelW - 10);
    const lh = textHeight(lines.length, labelFont);
    parts.push(
      text(lines, labelEnd - 8, rowTop + (rowH - 12) / 2 - lh / 2 + labelFont, {
        size: labelFont,
        anchor: 'end',
      }),
    );
    data.series.forEach((s, si) => {
      const v = s.values[li];
      if (v === null || v === undefined) return;
      const x0 = Math.min(x(v), x(0));
      const w = Math.abs(x(v) - x(0));
      parts.push(
        el('rect', {
          x: x0,
          y: rowTop + si * 16,
          width: Math.max(w, 1),
          height: 13,
          fill: THEME.series[si % THEME.series.length]!,
          'data-role': 'bar',
        }),
      );
      parts.push(
        text([fmt(v)], v >= 0 ? x0 + w + 5 : x0 - 5, rowTop + si * 16 + 11, {
          size: labelFont,
          anchor: v >= 0 ? 'start' : 'end',
          fill: THEME.muted,
        }),
      );
    });
  });
  parts.push(
    el('line', {
      x1: x(0),
      x2: x(0),
      y1: plotTop,
      y2: plotTop + plotH,
      stroke: THEME.line,
      'stroke-width': 1.2,
      'data-role': 'axis',
    }),
  );
  return frame(title, width, plotTop + plotH + 28 + THEME.margin / 2, parts.join(''));
}

export function renderLine(title: string, data: SeriesData): string {
  check(data);
  const { min, max } = bounds(data);
  const scale = niceScale(min, max);
  const labelFont = THEME.smallSize;
  const width = Math.max(600, titleWidth(title));
  const innerW = width - THEME.margin * 2;
  const names = data.series.map((s) => s.name);
  const legendBox =
    data.series.length > 1
      ? legend(names, THEME.margin, CONTENT_TOP + 10, innerW)
      : { svg: '', height: 0 };
  const plotTop = CONTENT_TOP + legendBox.height + (data.unit ? 22 : 8);
  const tickLabels = scale.ticks.map((t) => fmt(t));
  const axisW = Math.max(...tickLabels.map((t) => textWidth(t, labelFont))) + 10;
  const plotLeft = THEME.margin + axisW + 8;
  const plotRight = width - THEME.margin - 24;
  const plotH = 240;
  const plotBottom = plotTop + plotH;
  const y = (v: number): number => plotBottom - ((v - scale.lo) / (scale.hi - scale.lo)) * plotH;
  const count = data.labels.length;
  const x = (i: number): number =>
    count === 1
      ? (plotLeft + plotRight) / 2
      : plotLeft + (i / (count - 1)) * (plotRight - plotLeft);
  const parts: string[] = [legendBox.svg];
  if (data.unit)
    parts.push(
      text([`單位：${data.unit}`], THEME.margin, plotTop - 10, {
        size: labelFont,
        fill: THEME.muted,
      }),
    );
  scale.ticks.forEach((t, i) => {
    parts.push(
      el('line', {
        x1: plotLeft,
        x2: plotRight,
        y1: y(t),
        y2: y(t),
        stroke: THEME.grid,
        'stroke-width': 1,
        'data-role': 'grid',
      }),
    );
    parts.push(
      text([tickLabels[i]!], plotLeft - 8, y(t) + 4, {
        size: labelFont,
        anchor: 'end',
        fill: THEME.muted,
      }),
    );
  });
  const widest = Math.max(...data.labels.map((l) => textWidth(l, labelFont)));
  const pitch = count === 1 ? Infinity : (plotRight - plotLeft) / (count - 1);
  const every = Math.max(1, Math.ceil((widest + 10) / pitch));
  data.labels.forEach((label, i) => {
    if (i % every !== 0 && i !== count - 1) return;
    if (
      i === count - 1 &&
      i % every !== 0 &&
      (i - Math.floor(i / every) * every) * pitch < widest + 10
    )
      return;
    parts.push(text([label], x(i), plotBottom + 18, { size: labelFont, anchor: 'middle' }));
  });
  data.series.forEach((s, si) => {
    const color = THEME.series[si % THEME.series.length]!;
    let run: [number, number][] = [];
    const flush = (): void => {
      if (run.length > 1)
        parts.push(
          el('path', {
            d: pathOf(run),
            fill: 'none',
            stroke: color,
            'stroke-width': 2,
            'stroke-linejoin': 'round',
            'data-role': 'series',
          }),
        );
      run = [];
    };
    s.values.forEach((v, i) => {
      if (v === null) return flush();
      run.push([x(i), y(v)]);
    });
    flush();
    s.values.forEach((v, i) => {
      if (v === null) return;
      parts.push(el('circle', { cx: x(i), cy: y(v), r: 3, fill: color, 'data-role': 'point' }));
    });
    if (count <= 12 && data.series.length === 1) {
      s.values.forEach((v, i) => {
        if (v === null) return;
        const before = i > 0 ? s.values[i - 1] : undefined;
        const after = i < count - 1 ? s.values[i + 1] : undefined;
        const peak =
          (before === null || before === undefined || before <= v) &&
          (after === null || after === undefined || after <= v);
        const trough =
          (before === null || before === undefined || before >= v) &&
          (after === null || after === undefined || after >= v);
        if (!peak && !trough) return;
        const ly = peak ? y(v) - 9 : y(v) + 17;
        if (ly - labelFont < plotTop || ly > plotBottom - 3) return;
        const half = textWidth(fmt(v), labelFont) / 2;
        if (x(i) - half < plotLeft + 2 || x(i) + half > plotRight) return;
        parts.push(
          text([fmt(v)], x(i), ly, {
            size: labelFont,
            anchor: 'middle',
            fill: THEME.muted,
          }),
        );
      });
    }
  });
  parts.push(
    el('line', {
      x1: plotLeft,
      x2: plotRight,
      y1: plotBottom,
      y2: plotBottom,
      stroke: THEME.line,
      'stroke-width': 1.2,
      'data-role': 'axis',
    }),
  );
  return frame(title, width, plotBottom + 28 + THEME.margin / 2, parts.join(''));
}
