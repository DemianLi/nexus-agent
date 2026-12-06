/**
 * 工具畫出的圖怎麼顯示（#3302）：選哪些條目、能不能顯示、轉成什麼樣的 `<img>` 來源、檔名與佔位字。
 *
 * **圖一律當圖片載入，不當網頁嵌入**：SVG 放在 `<img src="data:image/svg+xml…">`，瀏覽器對圖片模式的 SVG 不執行腳本、
 * 不載外部資源（`<img>` 的安全模式）。再加一道白名單：標籤與屬性名不在名單內的整張不顯示，名單與 harness 排版輸出的元素一致，
 * 所以那一側出了錯或資料被動過手腳，都到不了畫面。
 */

import type { ConversationEntry, ToolEntry, ToolFigure } from '@nexus/wire';
import { FIGURE_MAX_BYTES } from '@nexus/wire';

/** 畫圖工具的名字，同 `@nexus/plugin-diagram` 的 `DIAGRAM_TOOL_NAME`。 */
export const DIAGRAM = 'diagram';

const ALLOWED_TAGS: ReadonlySet<string> = new Set([
  'svg',
  'title',
  'rect',
  'text',
  'tspan',
  'line',
  'path',
  'polygon',
  'circle',
  'g',
  'defs',
  'marker',
]);

const ALLOWED_ATTRS: ReadonlySet<string> = new Set([
  'xmlns',
  'viewBox',
  'width',
  'height',
  'font-family',
  'role',
  'aria-label',
  'x',
  'y',
  'x1',
  'x2',
  'y1',
  'y2',
  'cx',
  'cy',
  'r',
  'rx',
  'dy',
  'd',
  'points',
  'fill',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-linejoin',
  'marker-end',
  'marker-start',
  'font-size',
  'font-weight',
  'text-anchor',
  'id',
  'refX',
  'refY',
  'markerWidth',
  'markerHeight',
  'orient',
  'data-role',
  'data-id',
  'data-from',
  'data-to',
]);

/** 一個標籤只認這一種寫法：屬性一律 ` name="值"`（雙引號、前面一個空白、值裡沒有 `<`、`>`）。單引號、沒引號或別的寫法整張不顯示。 */
const STRICT_TAG = /^<\/?([a-z][a-z0-9]*)((?: [\w:-]+="[^"<>]*")*)\s?\/?>$/;

const PAINT_ATTRS: ReadonlySet<string> = new Set(['fill', 'stroke', 'marker-end', 'marker-start']);

const PAINT_VALUE = /^(#[0-9A-Fa-f]{3,8}|none|url\(#[\w-]+\))$/;

/** 為什麼不顯示的那一句。 */
export const UNSAFE_FIGURE_TEXT = '這張圖的內容不在可顯示的範圍內，沒有顯示。';

/**
 * SVG 能不能放心當圖片顯示：開頭是 `<svg`、大小在上限內、標籤與屬性名都在白名單內、上色屬性只有色碼或指到文件內的 `url(#id)`。
 *
 * @returns `undefined` 表示可以顯示，否則是不顯示的原因。
 */
export function svgProblem(svg: string): string | undefined {
  if (!svg.startsWith('<svg ')) return UNSAFE_FIGURE_TEXT;
  if (new TextEncoder().encode(svg).length > FIGURE_MAX_BYTES) return UNSAFE_FIGURE_TEXT;
  for (const token of svg.matchAll(/<[^<>]*>/g)) {
    const tag = STRICT_TAG.exec(token[0]);
    if (tag === null || !ALLOWED_TAGS.has(tag[1]!)) return UNSAFE_FIGURE_TEXT;
    for (const attr of tag[2]!.matchAll(/ ([\w:-]+)="([^"<>]*)"/g)) {
      const name = attr[1]!;
      if (!ALLOWED_ATTRS.has(name)) return UNSAFE_FIGURE_TEXT;
      if (PAINT_ATTRS.has(name) && !PAINT_VALUE.test(attr[2]!)) return UNSAFE_FIGURE_TEXT;
    }
  }
  if (/[<>]/.test(svg.replace(/<[^<>]*>/g, ''))) return UNSAFE_FIGURE_TEXT;
  return undefined;
}

/** 一張可以顯示的圖，或不顯示的原因。 */
export type FigureDisplay =
  | {
      readonly kind: 'image';
      readonly src: string;
      readonly width: number;
      readonly height: number;
    }
  | { readonly kind: 'withheld'; readonly reason: string };

/** 圖的 `<img>` 來源：data URL，不經任何網路。 */
export function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** 讀 `viewBox` 的寬高；讀不到退回 `width`／`height`，再不行是 `undefined`。 */
export function svgSize(svg: string): { width: number; height: number } | undefined {
  const box = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg);
  if (box === null) return undefined;
  const width = Number(box[1]);
  const height = Number(box[2]);
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/** 這張圖怎麼畫：有 `withheld` 或沒過檢查的不畫，講原因。 */
export function displayOf(figure: ToolFigure): FigureDisplay {
  if (figure.svg === undefined)
    return { kind: 'withheld', reason: figure.withheld ?? UNSAFE_FIGURE_TEXT };
  const problem = svgProblem(figure.svg);
  if (problem !== undefined) return { kind: 'withheld', reason: problem };
  const size = svgSize(figure.svg);
  if (size === undefined) return { kind: 'withheld', reason: UNSAFE_FIGURE_TEXT };
  return { kind: 'image', src: svgDataUrl(figure.svg), ...size };
}

/** 對話裡這一格要不要畫成圖：成功的、帶 `figure` 的畫圖呼叫。 */
export function figureOf(entry: ConversationEntry): ToolFigure | undefined {
  if (entry.kind !== 'tool') return undefined;
  return toolFigure(entry);
}

export function toolFigure(entry: ToolEntry): ToolFigure | undefined {
  return entry.status === 'done' && entry.name === DIAGRAM ? entry.figure : undefined;
}

/** 複製或匯出整段對話時，圖換成的一行文字：不嵌入圖檔。 */
export function figurePlaceholder(title: string): string {
  return `〔圖：${title}〕`;
}

/** 下載的檔名：標題去掉檔名不能用的字，空的退回「圖」。 */
export function figureFileName(title: string, extension: 'svg' | 'png' | 'jpg'): string {
  const base = title
    // eslint-disable-next-line no-control-regex -- 檔名不能含控制字元
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${base === '' ? '圖' : base}.${extension}`;
}
