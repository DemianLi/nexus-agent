import { n } from './svg.js';

/** 值軸的刻度：從 0（或最小值）到略大於最大值，步長取 1、2、5 的倍數。 */
export function niceScale(
  min: number,
  max: number,
  targetTicks = 5,
): { lo: number; hi: number; ticks: number[] } {
  let lo = Math.min(0, min);
  let hi = Math.max(0, max);
  if (lo === hi) hi = lo + 1;
  const rough = (hi - lo) / targetTicks;
  const power = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / power;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * power;
  lo = Math.floor(lo / step) * step;
  hi = Math.ceil(hi / step) * step;
  const ticks: number[] = [];
  for (let value = lo; value <= hi + step / 1e6; value += step)
    ticks.push(Math.round(value / step) * step);
  return { lo, hi, ticks };
}

/** 數字顯示：千分位，最多兩位小數。 */
export function fmt(value: number): string {
  if (!Number.isFinite(value)) return '';
  const rounded = Math.round(value * 100) / 100;
  const [int, frac] = String(Math.abs(rounded)).split('.');
  const grouped = int!.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${rounded < 0 ? '-' : ''}${grouped}${frac === undefined ? '' : `.${frac}`}`;
}

export function pathOf(points: readonly (readonly [number, number])[]): string {
  return points.map((p, i) => `${i === 0 ? 'M' : 'L'}${n(p[0])} ${n(p[1])}`).join(' ');
}
