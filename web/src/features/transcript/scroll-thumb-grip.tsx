import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';

import { dragScrollTop, locateThumb, type Thumb } from '@/features/transcript/scroll-thumb';

/** `deltaMode` 是像素、行時，一單位捲幾 px；是頁時捲一個畫面高。 */
const WHEEL_UNIT: readonly (number | undefined)[] = [1, 16];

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
 * 只蓋 thumb：軌道翻頁、箭頭鈕、右鍵仍是原生的。算不出 thumb 在哪時不出現，拖曳照原生（`locateThumb`）。
 */
export function ScrollThumbGrip({ viewport }: { viewport: RefObject<HTMLElement | null> }) {
  const grip = useRef<HTMLDivElement>(null);
  const place = useRef<() => void>(undefined);

  useEffect(() => {
    const view = viewport.current;
    const node = grip.current;
    if (view === null || node === null) return;

    /**
     * 貼底中。內容長高到 `@shadcn/react` 捲到底之間，thumb 會短暫離開底部；這段期間把手往下蓋到走得到的盡頭，
     * 按下去照貼底算，指標不會落在軌道上。往上捲，或長高之後沒有跟著捲，就不算了。
     */
    let pinned = false;
    let seen = 0;
    let thumb: Thumb | undefined;
    const update = () => {
      thumb = locateThumb(metrics(view), navigator.userAgent);
      node.hidden = thumb === undefined;
      pinned = rangeOf(view) - view.scrollTop <= 1 || (pinned && view.scrollTop >= seen);
      seen = view.scrollTop;
      if (thumb === undefined) return;
      const left = view.offsetLeft + (view.clientLeft > 0 ? 0 : view.clientWidth);
      const bottom = (pinned ? thumb.last : thumb.top) + thumb.length;
      node.style.width = `${String(view.offsetWidth - view.clientWidth)}px`;
      node.style.height = `${String(bottom - thumb.top)}px`;
      node.style.translate = `${String(left)}px ${String(view.offsetTop + thumb.top)}px`;
    };
    place.current = update;

    /** `@shadcn/react` 在長高的下一格捲到底，它的 rAF 排得比這個早：同一格就跟上，不等 `scroll`。 */
    let frame = 0;
    const resized = () => {
      update();
      const before = view.scrollTop;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (view.scrollTop === before) pinned = false;
        update();
      });
    };

    /** `grab`：指標在 thumb 上緣下面多少，寫成 thumb 長度的比例（內容長高，thumb 會變短）。`top` 帶小數，不累積捨入。 */
    let drag: { id: number; y: number; grab: number; top: number } | undefined;
    const press = (event: PointerEvent) => {
      if (drag !== undefined || event.button > 1) return;
      update();
      if (thumb === undefined) return;
      const y = event.clientY - view.getBoundingClientRect().top;
      const grab = (y - (pinned ? thumb.last : thumb.top)) / thumb.length;
      drag = { id: event.pointerId, y, grab: Math.min(1, Math.max(0, grab)), top: view.scrollTop };
      node.setPointerCapture(event.pointerId);
    };
    const move = (event: PointerEvent) => {
      if (drag?.id !== event.pointerId) return;
      if (event.buttons === 0) {
        drag = undefined;
        return;
      }
      const now = locateThumb(metrics(view), navigator.userAgent);
      if (now === undefined) return;
      const y = event.clientY - view.getBoundingClientRect().top;
      const offset = drag.grab * now.length;
      drag.top = dragScrollTop({
        from: drag.y - offset,
        to: y - offset,
        first: now.first,
        last: now.last,
        scrollTop: Math.abs(view.scrollTop - drag.top) < 1 ? drag.top : view.scrollTop,
        range: rangeOf(view),
      });
      drag.y = y;
      view.scrollTop = drag.top;
    };
    const release = (event: PointerEvent) => {
      if (drag?.id === event.pointerId) drag = undefined;
    };

    /** 把手不在捲動區裡，滾輪要轉過去：`@shadcn/react` 與往前翻都聽捲動區的 `wheel`。 */
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      view.dispatchEvent(new WheelEvent('wheel', event));
      const unit = WHEEL_UNIT[event.deltaMode] ?? view.clientHeight;
      view.scrollBy({ top: event.deltaY * unit, behavior: 'instant' });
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
    node.addEventListener('wheel', wheel, { signal, passive: false });
    view.addEventListener('pointerdown', yieldTo(true), { signal });
    window.addEventListener('pointerup', yieldTo(false), { signal, capture: true });
    window.addEventListener('pointercancel', yieldTo(false), { signal, capture: true });
    view.addEventListener('scroll', update, { signal, passive: true });
    view.addEventListener('pointermove', update, { signal, passive: true });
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

  // 訊息變了就重算：等 `ResizeObserver` 的話，這一格畫面的把手還在舊位置。
  useLayoutEffect(() => place.current?.());

  return (
    <div
      ref={grip}
      aria-hidden
      hidden
      data-slot="scroll-thumb-grip"
      className="absolute top-0 left-0 touch-none"
    />
  );
}
