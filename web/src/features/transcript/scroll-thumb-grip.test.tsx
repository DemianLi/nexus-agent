import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ScrollThumbGrip } from '@/features/transcript/scroll-thumb-grip';

/**
 * jsdom 不排版也不畫捲軸：尺寸照 Windows 的 Chrome 給（捲軸寬 10、箭頭鈕 12）。蓋不蓋得準真的 thumb、串流中拖不拖得動在
 * `e2e/scroll-thumb-drag.e2e.ts`。
 */
const HEIGHT = 424;
const TRACK = 400;
const RANGE = 1000 - HEIGHT;

let view: HTMLElement;
let scrollHeight: number;
let barWidth: number;
let resized: () => void;
let frames: FrameRequestCallback[];

beforeEach(() => {
  scrollHeight = 1000;
  barWidth = 10;
  frames = [];
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(
    'Mozilla/5.0 (Windows NT 10.0) Chrome/159',
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => {
    frames = [];
  });
  view = document.createElement('div');
  view.tabIndex = 0;
  document.body.append(view);
  Object.defineProperties(view, {
    clientHeight: { get: () => HEIGHT },
    scrollHeight: { get: () => scrollHeight },
    offsetWidth: { get: () => 300 },
    clientWidth: { get: () => 300 - barWidth },
    scrollTop: { value: 0, writable: true },
  });
  view.scrollBy = ((options: ScrollToOptions) => {
    view.scrollTop += options.top ?? 0;
  }) as typeof view.scrollBy;
});

afterEach(() => {
  cleanup();
  view.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount() {
  const { container, unmount } = render(<ScrollThumbGrip viewport={{ current: view }} />);
  const grip = container.querySelector<HTMLElement>('[data-slot="scroll-thumb-grip"]')!;
  grip.setPointerCapture = vi.fn();
  return { grip, unmount };
}

const box = (grip: HTMLElement) => ({
  top: Number.parseFloat(grip.style.translate.split(' ')[1]!),
  height: Number.parseFloat(grip.style.height),
});

const pointer = (type: string, clientY: number, init: PointerEventInit = {}) =>
  new PointerEvent(type, { bubbles: true, pointerId: 1, button: 0, buttons: 1, clientY, ...init });

function scrollTo(top: number): void {
  view.scrollTop = top;
  view.dispatchEvent(new Event('scroll'));
}

/** 內容長高，primitive 沒有跟著捲；`follow` 時在下一格捲到底。 */
function grow(by: number, follow: boolean): void {
  scrollHeight += by;
  resized();
  if (follow) view.scrollTop = scrollHeight - HEIGHT;
  for (const frame of frames.splice(0)) frame(0);
}

describe('ScrollThumbGrip', () => {
  it('蓋在 thumb 上，跟著捲動走；捲軸不佔寬時收起來', () => {
    const { grip } = mount();
    expect(grip.hidden).toBe(false);
    expect(box(grip)).toEqual({ top: 12, height: TRACK * (HEIGHT / 1000) });
    scrollTo(RANGE / 2);
    expect(box(grip).top).toBeCloseTo(12 + (TRACK - box(grip).height) / 2);
    barWidth = 0;
    resized();
    expect(grip.hidden).toBe(true);
  });

  it('拖到哪捲到哪；放開之後再移動不捲', () => {
    const { grip } = mount();
    scrollTo(RANGE / 2);
    const middle = box(grip).top + box(grip).height / 2;
    grip.dispatchEvent(pointer('pointerdown', middle));
    const travel = TRACK - box(grip).height;
    grip.dispatchEvent(pointer('pointermove', middle - travel / 4));
    expect(view.scrollTop).toBeCloseTo(RANGE / 4);
    grip.dispatchEvent(pointer('pointermove', middle + travel));
    expect(view.scrollTop).toBe(RANGE);
    grip.dispatchEvent(pointer('lostpointercapture', middle));
    grip.dispatchEvent(pointer('pointermove', 0));
    expect(view.scrollTop).toBe(RANGE);
  });

  it('兩步之間內容長高：下一步照樣捲', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    grip.dispatchEvent(pointer('pointerdown', 380));
    grip.dispatchEvent(pointer('pointermove', 340));
    const first = view.scrollTop;
    expect(first).toBeLessThan(RANGE);
    grow(500, false);
    grip.dispatchEvent(pointer('pointermove', 330));
    expect(view.scrollTop).toBeLessThan(first);
  });

  it('沒收到放開（移動時已經沒按著）：不再捲', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    grip.dispatchEvent(pointer('pointerdown', 380));
    grip.dispatchEvent(pointer('pointermove', 100, { buttons: 0 }));
    grip.dispatchEvent(pointer('pointermove', 100));
    expect(view.scrollTop).toBe(RANGE);
  });

  it('只認第一根指標；右鍵不拖', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    grip.dispatchEvent(pointer('pointerdown', 380, { button: 2, buttons: 2 }));
    grip.dispatchEvent(pointer('pointermove', 100, { buttons: 2 }));
    expect(view.scrollTop).toBe(RANGE);
    grip.dispatchEvent(pointer('pointerdown', 380));
    grip.dispatchEvent(pointer('pointerdown', 380, { pointerId: 2 }));
    grip.dispatchEvent(pointer('pointermove', 100, { pointerId: 2 }));
    grip.dispatchEvent(pointer('lostpointercapture', 100, { pointerId: 2 }));
    expect(view.scrollTop).toBe(RANGE);
    grip.dispatchEvent(pointer('pointermove', 300));
    expect(view.scrollTop).toBeLessThan(RANGE);
  });

  it('貼底時長高：捲到底之前把手就蓋到盡頭，捲到底的同一格跟上', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    scrollHeight += 300;
    resized();
    expect(box(grip).top + box(grip).height).toBeCloseTo(12 + TRACK);
    expect(box(grip).height).toBeGreaterThan((TRACK * HEIGHT) / scrollHeight + 10);
    view.scrollTop = scrollHeight - HEIGHT;
    for (const frame of frames.splice(0)) frame(0);
    expect(box(grip).height).toBeCloseTo((TRACK * HEIGHT) / scrollHeight);
  });

  it('長高之後沒有跟著捲、或往上捲了：只蓋 thumb', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    grow(300, false);
    expect(box(grip).height).toBeCloseTo((TRACK * HEIGHT) / scrollHeight);
    grow(0, true);
    scrollTo(view.scrollTop - 100);
    expect(box(grip).height).toBeCloseTo((TRACK * HEIGHT) / scrollHeight);
  });

  it('滾輪轉給捲動區：聽得到事件，也照單位捲；Ctrl 滾輪留給瀏覽器縮放', () => {
    const { grip } = mount();
    const heard = vi.fn();
    view.addEventListener('wheel', heard);
    const roll = (init: WheelEventInit) => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
      grip.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(roll({ deltaY: 30 })).toBe(true);
    expect(view.scrollTop).toBe(30);
    roll({ deltaY: 2, deltaMode: 1 });
    expect(view.scrollTop).toBe(62);
    roll({ deltaY: 1, deltaMode: 2 });
    expect(view.scrollTop).toBe(62 + HEIGHT);
    expect(heard).toHaveBeenCalledTimes(3);
    expect(roll({ deltaY: 30, ctrlKey: true })).toBe(false);
    expect(heard).toHaveBeenCalledTimes(3);
  });

  it('按下去焦點到捲動區，選取的字留著', () => {
    const { grip } = mount();
    const event = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    grip.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(view);
  });

  it('在捲動區裡按著時讓開，放開或中斷就回來', () => {
    const { grip } = mount();
    for (const end of ['pointerup', 'pointercancel']) {
      view.dispatchEvent(pointer('pointerdown', 50));
      expect(grip.style.pointerEvents).toBe('none');
      act(() => void window.dispatchEvent(pointer(end, 50)));
      expect(grip.style.pointerEvents).toBe('');
    }
  });

  it('卸下之後不再動捲動區', () => {
    const { grip, unmount } = mount();
    unmount();
    grip.dispatchEvent(new WheelEvent('wheel', { deltaY: 30 }));
    expect(view.scrollTop).toBe(0);
  });
});
