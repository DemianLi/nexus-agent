/** 捲動區裡跟捲軸有關的尺寸（CSS px）。`barWidth` 是捲軸佔掉的寬。 */
export interface ScrollMetrics {
  readonly clientHeight: number;
  readonly scrollHeight: number;
  readonly scrollTop: number;
  readonly barWidth: number;
}

/** 原生直向 thumb 的位置（CSS px，從捲動區上緣算）。 */
export interface Thumb {
  readonly top: number;
  readonly length: number;
  /** thumb 走得到的範圍：`first` 是捲到頂時的 `top`，`last` 是捲到底時的。 */
  readonly first: number;
  readonly last: number;
}

/**
 * Chrome 細捲軸（`scrollbar-width: thin`）的箭頭鈕高與 thumb 最短長度，寫成捲軸寬的倍數：瀏覽器縮放時三者等比變，
 * 而頁面只量得到捲軸寬。數字在 Chrome 159 量的，`scroll-thumb.test.ts` 有原始讀數。
 */
const MAC = { button: 0, shortest: 16 / 11 };
const OTHERS = { button: 12 / 10, shortest: 11 / 10 };

/**
 * 算出原生 thumb 畫在哪。算不出來就回 `undefined`：沒得捲、捲軸不佔寬（浮層捲軸）、軌道放不下 thumb，
 * 或不是 Chromium（別的引擎捲軸長相沒量過）。
 */
export function locateThumb(view: ScrollMetrics, userAgent: string): Thumb | undefined {
  const range = view.scrollHeight - view.clientHeight;
  if (range <= 0 || view.barWidth <= 0 || !userAgent.includes('Chrome/')) return undefined;
  const { button, shortest } = userAgent.includes('Mac OS X') ? MAC : OTHERS;
  const first = button * view.barWidth;
  const track = view.clientHeight - 2 * first;
  const length = Math.max(
    shortest * view.barWidth,
    (track * view.clientHeight) / view.scrollHeight,
  );
  if (length >= track) return undefined;
  const last = first + track - length;
  return { top: first + ((last - first) * view.scrollTop) / range, length, first, last };
}

/** 拖曳的一步。`from`、`to` 是 thumb 上緣跟著指標該到的位置，座標同 `first`、`last`。 */
export interface DragStep {
  readonly from: number;
  readonly to: number;
  readonly first: number;
  readonly last: number;
  readonly scrollTop: number;
  readonly range: number;
}

/**
 * 拖曳一步之後的 `scrollTop`：照「指標到那一端還剩多少」對「內容到那一端還剩多少」等比捲。
 * 按住時內容一直長高，thumb 會離開指標；等比捲不會往回跳，指標到底時內容也剛好到底。
 * 往上移絕不往下捲，反過來也是：視窗縮小後指標可能落在軌道外，這時不捲，等它回到軌道裡。
 */
export function dragScrollTop({ from, to, first, last, scrollTop, range }: DragStep): number {
  const start = Math.min(last, Math.max(first, from));
  if (to < from) return to <= first ? 0 : scrollTop * Math.min(1, (to - first) / (start - first));
  if (to > from) {
    return to >= last
      ? range
      : range - (range - scrollTop) * Math.min(1, (last - to) / (last - start));
  }
  return scrollTop;
}
