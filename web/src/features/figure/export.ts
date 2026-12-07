/**
 * 把圖匯出成檔案或圖片（#3302）：全在瀏覽器裡做，伺服器不裝瀏覽器或 Playwright。
 *
 * - **svg**：補一塊白底（圖在對話裡是透明的）。
 * - **png／jpg**：把 SVG 當 `<img>` 載入、畫進 canvas、`toBlob`。png 與 jpg 一律先鋪白底。解析度是顯示的 {@link EXPORT_SCALE} 倍。
 * - **複製為圖片**：寫 `image/png` 進剪貼簿。`navigator.clipboard.write` 只在安全來源有（`https`、`localhost`）；
 *   內網用 `http://主機:埠` 連進來沒有，沒有退路（`execCommand` 寫不了圖片），回 `'unavailable'` 由呼叫端講清楚，並指到下載。
 */

import { svgDataUrl, svgSize } from '@/features/figure/figure-view';

export type ExportFormat = 'svg' | 'png' | 'jpg';

/** 點陣匯出相對於圖本身尺寸的倍率。 */
export const EXPORT_SCALE = 2;

/** 單邊像素上限：瀏覽器的 canvas 太大會靜靜給空白。 */
export const MAX_CANVAS_SIDE = 8192;

/** 匯出與複製補的底色：圖在對話裡是透明底，離開對話的圖（檔案、剪貼簿）一律白底。 */
export const EXPORT_BACKGROUND = 'white';

/** 在 SVG 最底下補一塊白底；原字串不動，只在開頭標籤與 `<title>` 之後插一個矩形。 */
export function withBackground(svg: string): string {
  return svg.replace(
    /(<svg\b[^>]*>)(<title>.*?<\/title>)?/s,
    (_, open: string, title: string | undefined) =>
      `${open}${title ?? ''}<rect x="0" y="0" width="100%" height="100%" fill="${EXPORT_BACKGROUND}"/>`,
  );
}

/** 倍率：不讓任何一邊超過 {@link MAX_CANVAS_SIDE}。 */
export function exportScale(width: number, height: number): number {
  return Math.min(EXPORT_SCALE, MAX_CANVAS_SIDE / Math.max(width, height));
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('圖載入不了'));
    image.src = src;
  });
}

function canvasBlob(canvas: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob === null ? reject(new Error('轉不出圖片')) : resolve(blob)),
      type,
      quality,
    );
  });
}

/** 轉成指定格式的檔案內容。 */
export async function figureBlob(svg: string, format: ExportFormat): Promise<Blob> {
  if (format === 'svg')
    return new Blob([withBackground(svg)], { type: 'image/svg+xml;charset=utf-8' });
  const size = svgSize(svg);
  if (size === undefined) throw new Error('讀不到圖的尺寸');
  const scale = exportScale(size.width, size.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(size.width * scale));
  canvas.height = Math.max(1, Math.round(size.height * scale));
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('這個瀏覽器不能畫圖');
  context.fillStyle = EXPORT_BACKGROUND;
  context.fillRect(0, 0, canvas.width, canvas.height);
  const image = await loadImage(svgDataUrl(svg));
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return format === 'png'
    ? canvasBlob(canvas, 'image/png')
    : canvasBlob(canvas, 'image/jpeg', 0.92);
}

/** 讓瀏覽器下載一個 Blob。 */
export function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export type CopyImageResult = 'ok' | 'unavailable' | 'failed';

/** 把圖複製成剪貼簿裡的圖片。 */
export async function copyFigureImage(svg: string): Promise<CopyImageResult> {
  const clipboard = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (
    clipboard === undefined ||
    typeof clipboard.write !== 'function' ||
    typeof ClipboardItem === 'undefined' ||
    !window.isSecureContext
  ) {
    return 'unavailable';
  }
  try {
    const blob = await figureBlob(svg, 'png');
    await clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    return 'ok';
  } catch {
    return 'failed';
  }
}
