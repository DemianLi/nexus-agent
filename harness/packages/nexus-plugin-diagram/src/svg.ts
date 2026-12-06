import { THEME } from './theme.js';
import { textWidth } from './text.js';

// eslint-disable-next-line no-control-regex -- XML 1.0 不允許這些控制字元，要整個拿掉。
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

/** XML 跳脫：文字與屬性值都過這一個。 */
export function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(CONTROL_CHARS, '');
}

/** 數字轉字串：固定一位小數、去尾零，同樣的輸入每次輸出同樣的位元組。 */
export function n(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

type Attrs = Readonly<Record<string, string | number | undefined>>;

function attrString(attrs: Attrs): string {
  let out = '';
  for (const key of Object.keys(attrs)) {
    const value = attrs[key];
    if (value === undefined) continue;
    out += ` ${key}="${esc(typeof value === 'number' ? n(value) : value)}"`;
  }
  return out;
}

/** 一個元素；`inner` 是已經組好的 SVG 片段，不再跳脫。 */
export function el(tag: string, attrs: Attrs, inner?: string): string {
  return inner === undefined
    ? `<${tag}${attrString(attrs)}/>`
    : `<${tag}${attrString(attrs)}>${inner}</${tag}>`;
}

export interface TextOptions {
  readonly size?: number;
  readonly weight?: 'normal' | 'bold';
  readonly fill?: string;
  readonly anchor?: 'start' | 'middle' | 'end';
  readonly lineHeight?: number;
  /** 邊標籤：這段文字屬於第幾條邊，給版面檢查量它離自己的邊多遠。 */
  readonly edge?: number;
}

/**
 * 多行文字，`x`、`y` 是**第一行的基線**。每一行一個 `<tspan>`，位置寫死，不靠瀏覽器斷行。
 */
export function text(
  lines: readonly string[],
  x: number,
  y: number,
  options: TextOptions = {},
): string {
  const size = options.size ?? THEME.labelSize;
  const step = size * (options.lineHeight ?? THEME.lineHeight);
  const spans = lines
    .map((line, index) => el('tspan', { x, dy: index === 0 ? 0 : step }, esc(line)))
    .join('');
  return el(
    'text',
    {
      x,
      y,
      'font-size': size,
      'font-weight': options.weight === 'bold' ? 700 : undefined,
      fill: options.fill ?? THEME.ink,
      'data-role': options.edge === undefined ? undefined : 'edge-label',
      'data-edge': options.edge,
      'text-anchor':
        options.anchor === 'middle' ? 'middle' : options.anchor === 'end' ? 'end' : undefined,
    },
    spans,
  );
}

/** 文字塊的高度（含行距）。 */
export function textHeight(
  lineCount: number,
  size: number,
  lineHeight: number = THEME.lineHeight,
): number {
  return size * lineHeight * lineCount;
}

/** 一張圖的外殼：背景、標題、內容。 */
export function frame(
  title: string,
  width: number,
  height: number,
  body: string,
  caption?: string,
): string {
  const head = text([title], THEME.margin, THEME.margin + THEME.titleSize, {
    size: THEME.titleSize,
    weight: 'bold',
  });
  const foot =
    caption === undefined
      ? ''
      : text([caption], THEME.margin, height - THEME.margin / 2, {
          size: THEME.smallSize,
          fill: THEME.muted,
        });
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(width)} ${n(height)}" width="${n(width)}" height="${n(height)}" ` +
    `font-family="${esc(THEME.fontFamily)}" role="img" aria-label="${esc(title)}">` +
    el('title', {}, esc(title)) +
    el('rect', { x: 0, y: 0, width, height, fill: THEME.paper, 'data-role': 'background' }) +
    head +
    body +
    foot +
    '</svg>'
  );
}

/** 標題那一行需要的最小寬度。 */
export function titleWidth(title: string): number {
  return textWidth(title, THEME.titleSize) * 1.05 + THEME.margin * 2;
}

/** 標題下方內容起點的 y。 */
export const CONTENT_TOP = THEME.margin + THEME.titleSize + THEME.titleGap;
