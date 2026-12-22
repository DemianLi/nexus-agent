import { useEffect } from 'react';
import type { RefObject } from 'react';

/**
 * 按住對話捲軸的 thumb 時，捲動範圍不變（[#4292](https://github.com/DemianLi/nexus-agent/issues/4292)）。
 *
 * **為什麼**：Chrome 的原生 thumb 拖曳，兩次指標移動之間捲動範圍（`scrollHeight`）一變，緊接著的那次移動就不捲。
 * 串流時內容一直長高，拖到一半停一下，之後每一次移動都落在範圍變過之後，畫面就停在原地。
 *
 * 主鍵按在 viewport 的捲軸那一條時，內容元素的 `max-height` 夾住，`window` 收到放開才拿掉；這段時間新長出來的內容不畫。
 * - 裁切靠內容元素常駐的 `overflow-y: clip`（`transcript.tsx`）。按下時才切換 `overflow` 的話，Chrome 一樣會丟掉下一次移動。
 * - 夾在上一次排版量到的高度（`ResizeObserver`），不是按下這一刻重排出來的：這一幀剛長出來、還沒畫的那段不算進去，
 *   Chrome 開始拖曳時記的範圍才跟夾住的一樣。
 * - 拖到夾住的底才放開時，解開後要自己捲到底：primitive 用每一則訊息的底邊判斷到底了沒，裁掉的內容也算，
 *   按住時拖到底它不會回到貼底。
 */

const CONTENT = '[data-slot="message-scroller-content"]';
/** 離底多近算到底：同 `@shadcn/react` message-scroller 的 `scrollEdgeThreshold` 預設值。 */
const AT_END = 8;

interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

const inside = (box: Box, x: number, y: number): boolean =>
  x >= box.left && x < box.right && y >= box.top && y < box.bottom;

export function onScrollbar(border: Box, client: Box, x: number, y: number): boolean {
  return inside(border, x, y) && !inside(client, x, y);
}

function clientBox(element: HTMLElement): Box {
  const rect = element.getBoundingClientRect();
  const left = rect.left + element.clientLeft;
  const top = rect.top + element.clientTop;
  return { left, top, right: left + element.clientWidth, bottom: top + element.clientHeight };
}

export function useThumbDragHold(viewportRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const viewport = viewportRef.current;
    const content = viewport?.querySelector<HTMLElement>(CONTENT);
    if (!viewport || !content) return;
    let held = false;
    let painted: number | undefined;
    const sizes =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver((entries) => {
            painted = entries.at(-1)?.borderBoxSize[0]?.blockSize;
          });
    sizes?.observe(content);

    const release = () => {
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      window.removeEventListener('blur', release);
      const atEnd =
        held && viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop <= AT_END;
      content.style.maxHeight = '';
      held = false;
      if (atEnd) viewport.scrollTop = viewport.scrollHeight;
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
      held = true;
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
