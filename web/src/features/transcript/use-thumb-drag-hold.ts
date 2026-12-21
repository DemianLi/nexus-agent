import { useEffect } from 'react';
import type { RefObject } from 'react';

/**
 * 按住對話捲軸的 thumb 時，捲動範圍不變（[#4292](https://github.com/DemianLi/nexus-agent/issues/4292)）。
 *
 * **為什麼**：Chrome 的原生 thumb 拖曳，兩次指標移動之間捲動範圍（`scrollHeight`）一變，緊接著的那次移動就不捲。
 * 串流時內容一直長高，拖到一半停一下，之後每一次移動都落在範圍變過之後，畫面就停在原地。一個只會長高的純 div 也一樣，
 * 跟頁面怎麼寫無關（對照寫在 #4292）。
 *
 * **怎麼做**：主鍵按在 viewport 的捲軸那一條（border box 裡、client 區外）時，內容元素設 `max-height`，放開才拿掉。
 * 這段時間新長出來的內容先裁掉不畫，放開後照常排版；還在貼底的話，primitive 的尺寸監聽會捲到底。
 * - 裁切靠內容元素常駐的 `overflow-y: clip`（`transcript.tsx`）。按下時才切換 `overflow` 的話，Chrome 一樣會丟掉下一次移動。
 * - 夾在上一次排版量到的高度（`ResizeObserver`），不是按下這一刻重排出來的：這一幀剛長出來、還沒畫的那段不算進去，
 *   Chrome 開始拖曳時記的範圍才跟夾住的一樣。
 * - 放開聽在 `window`：拖到 viewport 外才放開、或切走視窗時，事件不一定送到 viewport。
 *
 * 剩下的：上一幀畫出了新長的內容、貼底還沒跟上時按下去，primitive 接著把位置捲到底，Chrome 會丟掉按下後的第一次移動，
 * 之後照常。浮層捲軸（不佔寬，例如 mac 沒接滑鼠）沒有捲軸那一條可按，這裡不管。
 */

const CONTENT = '[data-slot="message-scroller-content"]';

interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const inside = (box: Box, x: number, y: number): boolean =>
  x >= box.left && x < box.right && y >= box.top && y < box.bottom;

/** 點落在捲軸上：在元素的 border box 裡、client 區（不含捲軸）外。 */
export function onScrollbar(border: Box, client: Box, x: number, y: number): boolean {
  return inside(border, x, y) && !inside(client, x, y);
}

function clientBox(element: HTMLElement): Box {
  const rect = element.getBoundingClientRect();
  const left = rect.left + element.clientLeft;
  const top = rect.top + element.clientTop;
  return { left, top, right: left + element.clientWidth, bottom: top + element.clientHeight };
}

/** 掛在對話區：`viewportRef` 是 `MessageScrollerViewport`。 */
export function useThumbDragHold(viewportRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    let held: HTMLElement | null = null;
    const content = viewport.querySelector<HTMLElement>(CONTENT);
    let painted: number | undefined;
    const sizes =
      typeof ResizeObserver === 'undefined' || !content
        ? undefined
        : new ResizeObserver((entries) => {
            painted = entries.at(-1)?.borderBoxSize[0]?.blockSize;
          });
    if (content) sizes?.observe(content);

    const release = () => {
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      window.removeEventListener('blur', release);
      if (!held) return;
      held.style.maxHeight = '';
      held = null;
    };

    const press = (event: PointerEvent) => {
      if (event.button !== 0 || held) return;
      if (
        !onScrollbar(
          viewport.getBoundingClientRect(),
          clientBox(viewport),
          event.clientX,
          event.clientY,
        )
      )
        return;
      if (!content) return;
      held = content;
      content.style.maxHeight = `${String(painted ?? content.getBoundingClientRect().height)}px`;
      window.addEventListener('pointerup', release, true);
      window.addEventListener('pointercancel', release, true);
      window.addEventListener('blur', release);
    };

    viewport.addEventListener('pointerdown', press);
    return () => {
      viewport.removeEventListener('pointerdown', press);
      sizes?.disconnect();
      release();
    };
  }, [viewportRef]);
}
