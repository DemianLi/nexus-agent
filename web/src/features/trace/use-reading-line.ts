/**
 * 守住讀者正在看的那一行：它上面的內容不管什麼時候改高度（新的一輪插進來、之後一格一格長高），它在視窗裡的位置都不動。
 * 瀏覽器自己的 scroll anchoring 在捲到最上面時不作用、Safari 沒有，所以面板關掉它（`overflow-anchor: none`），全部自己補。
 *
 * **讀者在看哪一行**：面板裡剛點過或聚焦過的那一行（還看得見、讀者也還沒離開面板）；沒有、但已經往下捲了，就是視窗裡最上面那一行。停在最上面
 * 又沒碰過任何一行，就是沒在看哪一行，新的內容照常出現在最上面。
 *
 * **位置用內容座標記**（離內容頂端多遠），所以跟讀者自己怎麼捲無關：內容座標變了多少，捲動量就加多少。
 *
 * @module
 */

import { useCallback, useLayoutEffect, useRef } from 'react';
import type { RefObject } from 'react';

const LINES =
  '[data-testid="trace-row"], [data-testid="trace-turn-head"], [data-testid="trace-digest"]';

interface Held {
  /** 那一行現在的元素。標頭會整顆換掉，所以標頭記組的鍵、每次重找。 */
  readonly find: () => HTMLElement | undefined;
  /** 上次量到離內容頂端多遠。 */
  at: number;
}

const groupOf = (pane: HTMLElement, key: string) =>
  [...pane.querySelectorAll<HTMLElement>('[data-turn-key]')].find(
    (element) => element.dataset['turnKey'] === key,
  );

export function useReadingLine(
  pane: RefObject<HTMLElement | null>,
  body: RefObject<HTMLElement | null>,
  tail: RefObject<HTMLElement | null>,
) {
  const held = useRef<Held | undefined>(undefined);
  /** 讀者最後點過或聚焦過的那一行。捲出視窗就不算了。 */
  const touched = useRef<Held['find'] | undefined>(undefined);

  const finderOf = useCallback(
    (element: HTMLElement): Held['find'] => {
      const key = element.closest<HTMLElement>('[data-turn-key]')?.dataset['turnKey'];
      if (key !== undefined && element.matches('[data-testid="trace-turn-head"]')) {
        return () => {
          const box = pane.current;
          if (box === null) return undefined;
          return (
            groupOf(box, key)?.querySelector<HTMLElement>('[data-testid="trace-turn-head"]') ??
            undefined
          );
        };
      }
      return () => (element.isConnected ? element : undefined);
    },
    [pane],
  );

  const contentTop = useCallback(
    (element: HTMLElement) => {
      const box = pane.current!;
      return element.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
    },
    [pane],
  );

  const pick = useCallback(() => {
    const box = pane.current;
    if (box === null || box.clientHeight === 0) return;
    const frame = box.getBoundingClientRect();
    const visible = (element: HTMLElement) => {
      const rect = element.getBoundingClientRect();
      return rect.bottom > frame.top && rect.top < frame.bottom;
    };
    let find = touched.current;
    const engaged = find?.();
    if (engaged === undefined || !visible(engaged)) {
      touched.current = undefined;
      const first =
        box.scrollTop > 0
          ? [...box.querySelectorAll<HTMLElement>(LINES)].find(
              // 最新一輪的大標頭在下一輪進來時會縮成一列，拿它當基準的話，底下每一行都跟著移。
              (element) => visible(element) && element.closest('[data-latest] > header') === null,
            )
          : undefined;
      find = first === undefined ? undefined : finderOf(first);
    }
    const line = find?.();
    held.current =
      find === undefined || line === undefined ? undefined : { find, at: contentTop(line) };
  }, [pane, finderOf, contentTop]);

  const settle = useCallback(() => {
    const box = pane.current;
    const inner = body.current;
    const spare = tail.current;
    // 分頁藏著時量到的全是 0，照著記會在打開時跳一段。
    if (box === null || inner === null || spare === null || box.clientHeight === 0) return;
    const line = held.current?.find();
    let want = box.scrollTop;
    if (held.current !== undefined && line !== undefined) {
      const at = contentTop(line);
      want += at - held.current.at;
      held.current.at = at;
    }
    // 內容比要停的地方短時，尾端墊到剛好夠長；用不到的墊高同一步收掉。`scrollHeight` 最小就是視窗高，不能拿來算內容高。
    const padding = parseFloat(getComputedStyle(box).paddingTop) || 0;
    const content = inner.offsetHeight + padding * 2;
    spare.style.height = `${Math.max(0, want + box.clientHeight - content)}px`;
    box.scrollTop = want;
    // 照現在的版面重記：剛按過按鈕、或記著的那一行不見了，也在這裡接上。
    pick();
  }, [pane, body, tail, contentTop, pick]);

  // 每次畫完先補一次；之後的高度變化（串流長高、展開、字型載入）由 `ResizeObserver` 在版面算好、畫出來之前補。
  useLayoutEffect(settle);

  useLayoutEffect(() => {
    const box = pane.current!;
    const inner = body.current!;
    const onTouch = (event: Event) => {
      const target = event.target as HTMLElement;
      // 面板自己拿到焦點或被點到空白處，不算在看哪一行。
      if (target === box) return;
      touched.current = finderOf(target.closest<HTMLElement>(LINES) ?? target);
      pick();
    };
    const onScroll = () => {
      settle();
      pick();
    };
    // 焦點移到面板外、或在面板外按下去，就是讀者離開了：放掉那一行。只是視窗失焦不會有這兩種事件。
    const onLeave = (event: Event) => {
      if (box.contains(event.target as Node)) return;
      touched.current = undefined;
      pick();
    };
    document.addEventListener('pointerdown', onLeave);
    document.addEventListener('focusin', onLeave);
    // 按的不是任何一行（顯示更早的輪、摘要、列）：這一下造成的版面變動不補，不然按鈕被留在原位，新展開的全跑到視窗上面。
    // 版面照按下後的樣子重記；沒有重畫、沒有改高度的按鈕由下一格畫面重記。
    let frame = 0;
    const onPress = (event: Event) => {
      if ((event.target as HTMLElement).closest(LINES) !== null) return;
      held.current = undefined;
      frame = requestAnimationFrame(pick);
    };
    box.addEventListener('click', onPress);
    box.addEventListener('pointerdown', onTouch);
    box.addEventListener('focusin', onTouch);
    box.addEventListener('scroll', onScroll, { passive: true });
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => settle());
    observer?.observe(inner);
    return () => {
      document.removeEventListener('pointerdown', onLeave);
      document.removeEventListener('focusin', onLeave);
      cancelAnimationFrame(frame);
      box.removeEventListener('click', onPress);
      box.removeEventListener('pointerdown', onTouch);
      box.removeEventListener('focusin', onTouch);
      box.removeEventListener('scroll', onScroll);
      observer?.disconnect();
    };
  }, [pane, body, settle, pick, finderOf]);

  /** 讀者是不是正點著或聚焦著某一行。 */
  return useCallback(() => touched.current?.() !== undefined, []);
}
