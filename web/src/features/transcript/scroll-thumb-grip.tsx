import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import { dragScrollTop, locateThumb, type Thumb } from '@/features/transcript/scroll-thumb';

function metrics(view: HTMLElement) {
  return {
    clientHeight: view.clientHeight,
    scrollHeight: view.scrollHeight,
    scrollTop: view.scrollTop,
    barWidth: view.offsetWidth - view.clientWidth,
  };
}

const rangeOf = (view: HTMLElement) => view.scrollHeight - view.clientHeight;

/**
 * 對話捲軸的透明把手（#4292）：蓋在原生 thumb 上，自己接指標、設 `scrollTop`。畫面上的捲軸仍是原生的。
 *
 * Chrome 的原生 thumb 拖曳，兩次移動之間捲動範圍一變就丟掉下一次移動；串流時範圍一直變，拖一步停一下就再也不動。
 * 軌道翻頁、箭頭鈕仍是原生的。算不出 thumb 在哪時不出現，拖曳照原生（`locateThumb`）。
 */
export function ScrollThumbGrip({ viewport }: { viewport: RefObject<HTMLElement | null> }) {
  const grip = useRef<HTMLDivElement>(null);
  const sink = useRef<HTMLDivElement>(null);
  const place = useRef<() => void>(undefined);

  useEffect(() => {
    const view = viewport.current;
    const node = grip.current;
    const roller = sink.current;
    if (view === null || node === null || roller === null) return;

    /**
     * 貼底中。內容長高到 `@shadcn/react` 捲到底之間，thumb 會短暫離開底部；這段期間把手往下蓋到走得到的盡頭，
     * 按下去照貼底算，指標不會落在軌道上。
     */
    let pinned = false;
    let seen = 0;
    let thumb: Thumb | undefined;
    /** 上次轉給捲動區時 `roller` 的 `scrollTop`。 */
    let relayed = 0;
    /** `roller` 對齊著的捲動區 `scrollTop`；`NaN` 是要重新對齊。 */
    let mirrored = Number.NaN;
    const update = () => {
      thumb = locateThumb(metrics(view), navigator.userAgent);
      node.hidden = thumb === undefined;
      pinned = rangeOf(view) - view.scrollTop <= 1 || (pinned && view.scrollTop >= seen);
      seen = view.scrollTop;
      if (thumb === undefined) {
        // 藏起來的盒子不保證留著位置。
        mirrored = Number.NaN;
        return;
      }
      const left = view.offsetLeft + (view.clientLeft > 0 ? 0 : view.clientWidth);
      const bottom = (pinned ? thumb.last : thumb.top) + thumb.length;
      node.style.width = `${String(view.offsetWidth - view.clientWidth)}px`;
      node.style.height = `${String(bottom - thumb.top)}px`;
      node.style.translate = `${String(left)}px ${String(view.offsetTop + thumb.top)}px`;
      // 捲動盒照抄捲動區的高度、長度與位置：瀏覽器把滾輪一步限在捲動盒的高度內，動畫到邊界也收得一樣。
      roller.style.height = `${String(view.clientHeight)}px`;
      (roller.firstElementChild as HTMLElement).style.height = `${String(view.scrollHeight)}px`;
      // 只在捲動區被別的事捲走時對齊：改 `scrollTop` 會打斷進行中的滾輪動畫。
      if (!(Math.abs(view.scrollTop - mirrored) < 1)) {
        mirrored = view.scrollTop;
        roller.scrollTop = mirrored;
        relayed = roller.scrollTop;
      }
    };
    place.current = update;

    /** `@shadcn/react` 在長高的下一格捲到底，它的 rAF 排得比這個早：同一格就跟上，不等 `scroll`。 */
    let frame = 0;
    const resized = () => {
      update();
      const before = view.scrollTop;
      frame = requestAnimationFrame(() => {
        if (view.scrollTop === before) pinned = false;
        update();
      });
    };

    /** `top` 帶小數，不累積捨入。 */
    let drag: { id: number; y: number; grabRatio: number; top: number } | undefined;
    const press = (event: PointerEvent) => {
      if (drag !== undefined || event.button > 1) return;
      update();
      if (thumb === undefined) return;
      const y = event.clientY - view.getBoundingClientRect().top;
      const grabRatio = (y - (pinned ? thumb.last : thumb.top)) / thumb.length;
      drag = { id: event.pointerId, y, grabRatio, top: view.scrollTop };
      node.setPointerCapture(event.pointerId);
    };
    const move = (event: PointerEvent) => {
      if (drag?.id !== event.pointerId) return;
      if (event.buttons === 0) {
        drag = undefined;
        return;
      }
      update();
      if (thumb === undefined) return;
      const y = event.clientY - view.getBoundingClientRect().top;
      const offset = drag.grabRatio * thumb.length;
      drag.top = dragScrollTop({
        from: drag.y - offset,
        to: y - offset,
        first: thumb.first,
        last: thumb.last,
        scrollTop: Math.abs(view.scrollTop - drag.top) < 1 ? drag.top : view.scrollTop,
        range: rangeOf(view),
      });
      drag.y = y;
      view.scrollTop = drag.top;
    };
    const release = (event: PointerEvent) => {
      if (drag?.id === event.pointerId) drag = undefined;
    };

    /**
     * 把手不在捲動區裡，滾輪捲到的是 `roller`：把它捲掉的量轉給捲動區。交給瀏覽器捲，平滑動畫、Shift 轉橫向
     * 才跟原生一樣；事件另外派一份，`@shadcn/react` 與往前翻都聽捲動區的 `wheel`。
     */
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      event.stopPropagation();
      view.dispatchEvent(new WheelEvent('wheel', event));
    };
    const relay = () => {
      const moved = roller.scrollTop - relayed;
      relayed = roller.scrollTop;
      // 對齊捲動盒也會到這裡；就算捲 0，`scrollBy` 也會取消捲動區進行中的平滑捲動（「捲到最新」、按鍵）。
      if (moved === 0) return;
      view.scrollBy({ top: moved, behavior: 'instant' });
      mirrored = view.scrollTop;
    };
    /** 跟按原生捲軸一樣：焦點到對話區、不畫外框，選取的字留著。 */
    const focus = (event: MouseEvent) => {
      event.preventDefault();
      view.focus({ preventScroll: true, focusVisible: false } as FocusOptions);
    };
    /** 在對話區裡按著時讓開：按住軌道連續翻頁，要等原生捲軸看到指標在 thumb 上才停。 */
    const yieldTo = (native: boolean) => () => {
      node.style.pointerEvents = native ? 'none' : '';
    };

    const stop = new AbortController();
    const { signal } = stop;
    node.addEventListener('pointerdown', press, { signal });
    node.addEventListener('pointermove', move, { signal });
    node.addEventListener('lostpointercapture', release, { signal });
    node.addEventListener('mousedown', focus, { signal });
    node.addEventListener('wheel', wheel, { signal, passive: true });
    roller.addEventListener('scroll', relay, { signal, passive: true });
    view.addEventListener('pointerdown', yieldTo(true), { signal });
    window.addEventListener('pointerup', yieldTo(false), { signal, capture: true });
    window.addEventListener('pointercancel', yieldTo(false), { signal, capture: true });
    // 右鍵選單開著時放開的事件給了選單，頁面收不到 `pointerup`：選單一開就回來。
    window.addEventListener('contextmenu', yieldTo(false), { signal, capture: true });
    view.addEventListener('scroll', update, { signal, passive: true });
    const observer =
      typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(resized);
    for (const each of [view, ...view.children]) observer?.observe(each);
    update();
    return () => {
      stop.abort();
      observer?.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [viewport]);

  // 「載入更早的對話」那一塊直接掛在捲動區下、隨重畫增減，`ResizeObserver` 只看掛載時就在的子元素。
  useLayoutEffect(() => place.current?.());

  return (
    <div
      ref={grip}
      aria-hidden
      data-slot="scroll-thumb-grip"
      className="absolute top-0 left-0 touch-none overflow-clip"
    >
      <div
        ref={sink}
        tabIndex={-1}
        data-slot="scroll-thumb-grip-roller"
        className="touch-none overflow-x-hidden overflow-y-scroll overscroll-contain [scrollbar-width:none]"
      >
        <div />
      </div>
    </div>
  );
}
