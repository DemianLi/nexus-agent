import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

/**
 * 按住對話捲軸的 thumb 時，下面長出來的內容先不佔高度（[#4292](https://github.com/DemianLi/nexus-agent/issues/4292)）。
 *
 * **為什麼**：Chrome 的原生 thumb 拖曳，兩次指標移動之間捲動範圍（`scrollHeight`）一變，緊接著的那次移動就不捲。
 * 串流時內容一直長高，拖到一半停一下，之後每一次移動都落在範圍變過之後，畫面就停在原地。
 *
 * 主鍵按在 viewport 的捲軸那一條時，看得見的那幾則到最後一則各自夾在原高，之後接上的先不顯示（`styles/scrollbar.css`），
 * `window` 收到放開才解開。
 * - 夾每一則，不夾整個內容元素：訊息的位置要跟捲動範圍對得上。primitive 用訊息的底邊判斷到底了沒、接上更早一頁時補位置，
 *   瀏覽器在上面的內容長高時也補位置；範圍單獨夾住的話，這幾個都會被截掉。
 * - 看得見的上面那幾則不夾：它們長高時照平常補位置。
 * - 裁切靠內容元素常駐的 `overflow-y: clip`（`transcript.tsx`）與夾住那幾則的 `clip-path`，按下時不切換 `overflow`：
 *   那樣 Chrome 一樣會丟掉下一次移動。
 */

const CONTENT = '[data-slot="message-scroller-content"]';
/** 夾住的那幾則帶的屬性，`styles/scrollbar.css` 用它裁切、藏起後面接上的。 */
const HOLD = 'data-thumb-hold';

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

/** 照真正的版面捲：按著的話先解開，捲完再夾回去。 */
export type AroundHold = <T>(scroll: () => T) => T;

/** @returns 程式要捲到別處時包住那次捲動用的函式（{@link AroundHold}）。 */
export function useThumbDragHold(viewportRef: RefObject<HTMLElement | null>): AroundHold {
  const hold = useRef<{ around: AroundHold; sync: () => void } | undefined>(undefined);
  // 夾住的那一則換掉了（例如工具卡完成後併成一段）：在 primitive 的 MutationObserver 之前重夾，它才照真正的高度捲。
  useLayoutEffect(() => hold.current?.sync());
  useEffect(() => {
    const viewport = viewportRef.current;
    const content = viewport?.querySelector<HTMLElement>(CONTENT);
    if (!viewport || !content) return;
    let held: HTMLElement[] | undefined;
    let width = 0;

    const lift = () => {
      for (const item of held ?? []) {
        item.removeAttribute(HOLD);
        item.style.maxHeight = '';
      }
    };
    const clamp = () => {
      const { top } = viewport.getBoundingClientRect();
      width = viewport.clientWidth;
      const visible = [...content.querySelectorAll<HTMLElement>(':scope > [data-message-id]')]
        .map((item) => ({ item, box: item.getBoundingClientRect() }))
        .filter(({ box }) => box.bottom > top);
      for (const { item, box } of visible) {
        item.setAttribute(HOLD, '');
        item.style.maxHeight = `${String(box.height)}px`;
      }
      held = visible.map(({ item }) => item);
    };
    const around: AroundHold = (scroll) => {
      if (!held) return scroll();
      lift();
      const result = scroll();
      clamp();
      return result;
    };
    const again = () => around(() => undefined);
    hold.current = {
      around,
      sync: () => {
        if (held?.some((item) => !item.isConnected)) again();
      },
    };
    const resize =
      typeof ResizeObserver === 'undefined'
        ? undefined
        : new ResizeObserver(() => {
            if (viewport.clientWidth !== width) again();
          });
    resize?.observe(viewport);

    const release = () => {
      lift();
      held = undefined;
    };
    const press = (event: PointerEvent) => {
      if (event.button !== 0 || held) return;
      const { clientX: x, clientY: y } = event;
      if (onScrollbar(viewport.getBoundingClientRect(), clientBox(viewport), x, y)) clamp();
    };

    const listening = new AbortController();
    const { signal } = listening;
    viewport.addEventListener('pointerdown', press, { signal });
    window.addEventListener('pointerup', release, { capture: true, signal });
    window.addEventListener('pointercancel', release, { capture: true, signal });
    window.addEventListener('blur', release, { signal });
    return () => {
      listening.abort();
      resize?.disconnect();
      release();
    };
  }, [viewportRef]);
  return useCallback((scroll) => (hold.current ? hold.current.around(scroll) : scroll()), []);
}
