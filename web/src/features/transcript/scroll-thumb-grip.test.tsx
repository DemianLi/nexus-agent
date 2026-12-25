import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ScrollThumbGrip } from '@/features/transcript/scroll-thumb-grip';

/**
 * jsdom 不排版也不畫捲軸：尺寸照 Windows 的 Chrome 給（捲軸寬 10、箭頭鈕 12）。蓋不蓋得準真的 thumb、串流中拖不拖得動在
 * `e2e/scroll-thumb-drag.e2e.ts`。
 */
const HEIGHT = 424;
const TRACK = 400;
const FIRST = 12;
const RANGE = 1000 - HEIGHT;
const VIEW_TOP = 50;
const OFFSET = { left: 7, top: 9 };

let view: HTMLElement;
let scrollHeight: number;
let barWidth: number;
let clientLeft: number;
let resized: () => void;
let observed: Element[];
let frames: FrameRequestCallback[];

beforeEach(() => {
  scrollHeight = 1000;
  barWidth = 10;
  clientLeft = 0;
  observed = [];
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
      observe(target: Element) {
        observed.push(target);
      }
      disconnect() {
        observed = [];
      }
    },
  );
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => {
    frames = [];
  });
  view = document.createElement('div');
  view.tabIndex = 0;
  view.append(document.createElement('p'));
  document.body.append(view);
  let scrollTop = 0;
  Object.defineProperties(view, {
    clientHeight: { get: () => HEIGHT },
    scrollHeight: { get: () => scrollHeight },
    offsetWidth: { get: () => 300 },
    clientWidth: { get: () => 300 - barWidth },
    clientLeft: { get: () => clientLeft },
    offsetLeft: { get: () => OFFSET.left },
    offsetTop: { get: () => OFFSET.top },
    // 瀏覽器把 `scrollTop` 對齊到裝置像素：這裡當成整數。
    scrollTop: {
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Math.round(value);
      },
    },
  });
  view.getBoundingClientRect = () => new DOMRect(0, VIEW_TOP, 300, HEIGHT);
  view.scrollBy = vi.fn((options: ScrollToOptions) => {
    view.scrollTop += options.top ?? 0;
  }) as unknown as typeof view.scrollBy;
});

afterEach(() => {
  cleanup();
  view.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount() {
  const viewport = { current: view };
  const { container, rerender, unmount } = render(<ScrollThumbGrip viewport={viewport} />);
  const grip = container.querySelector<HTMLElement>('[data-slot="scroll-thumb-grip"]')!;
  const capture = vi.fn();
  grip.setPointerCapture = capture;
  return { grip, capture, viewport, rerender, unmount };
}

const lengthOf = (height: number) => (TRACK * HEIGHT) / height;

function box(grip: HTMLElement) {
  const [left, top] = grip.style.translate.split(' ').map(Number.parseFloat);
  return {
    left: left! - OFFSET.left,
    width: Number.parseFloat(grip.style.width),
    top: top! - OFFSET.top,
    bottom: top! - OFFSET.top + Number.parseFloat(grip.style.height),
  };
}

const pointer = (type: string, y: number, init: PointerEventInit = {}) =>
  new PointerEvent(type, {
    bubbles: true,
    pointerId: 1,
    button: 0,
    buttons: 1,
    clientY: VIEW_TOP + y,
    ...init,
  });

function scrollTo(top: number): void {
  view.scrollTop = top;
  view.dispatchEvent(new Event('scroll'));
}

const runFrames = () => {
  for (const frame of frames.splice(0)) frame(0);
};

describe('把手的位置', () => {
  it('蓋在 thumb 上，跟著捲動走；捲軸不佔寬時收起來', () => {
    const { grip } = mount();
    expect(grip.hidden).toBe(false);
    expect(box(grip)).toEqual({ left: 290, width: 10, top: FIRST, bottom: FIRST + lengthOf(1000) });
    scrollTo(RANGE / 2);
    expect(box(grip).top).toBeCloseTo(FIRST + (TRACK - lengthOf(1000)) / 2);
    barWidth = 0;
    resized();
    expect(grip.hidden).toBe(true);
  });

  it('捲軸在左邊（RTL）：把手也在左邊', () => {
    clientLeft = 10;
    const { grip } = mount();
    expect(box(grip).left).toBe(0);
  });

  it('報讀看不到它', () => {
    expect(mount().grip.getAttribute('aria-hidden')).toBe('true');
  });

  it('重畫多了一塊 ResizeObserver 沒在看的內容（「載入更早的對話」）：重算', () => {
    const { grip, viewport, rerender } = mount();
    scrollHeight = 2000;
    rerender(<ScrollThumbGrip viewport={viewport} />);
    expect(box(grip).bottom - box(grip).top).toBeCloseTo(lengthOf(2000));
  });

  it('重畫、捲動區沒換：不重新聽', () => {
    const { viewport, rerender } = mount();
    const listen = vi.spyOn(view, 'addEventListener');
    rerender(<ScrollThumbGrip viewport={viewport} />);
    expect(listen).not.toHaveBeenCalled();
  });

  it('捲動區與裡面的內容，哪個變高都算；卸下就停', () => {
    const { unmount } = mount();
    expect(observed).toEqual([view, view.firstElementChild]);
    resized();
    unmount();
    expect(observed).toEqual([]);
    expect(frames).toEqual([]);
  });

  it('沒有 ResizeObserver、捲動區還沒掛上：不出錯', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const { grip, unmount } = mount();
    expect(box(grip).top).toBe(FIRST);
    unmount();
    expect(() => render(<ScrollThumbGrip viewport={{ current: null }} />)).not.toThrow();
  });

  it('貼底時長高：捲到底之前把手就蓋到盡頭，捲到底的同一格跟上', () => {
    const { grip } = mount();
    // 離底 1px 以內也是貼底：縮放時 `scrollTop` 到不了整數的底。
    scrollTo(RANGE - 1);
    scrollHeight = 1300;
    resized();
    expect(box(grip).bottom).toBeCloseTo(FIRST + TRACK);
    expect(box(grip).top).toBeCloseTo(
      FIRST + ((TRACK - lengthOf(1300)) * (RANGE - 1)) / (1300 - HEIGHT),
    );
    view.scrollTop = 1300 - HEIGHT;
    runFrames();
    expect(box(grip).top).toBeCloseTo(FIRST + TRACK - lengthOf(1300));
    expect(box(grip).bottom).toBeCloseTo(FIRST + TRACK);
  });

  it('長高之後跟著捲了、但還沒到底：把手仍蓋到盡頭', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    scrollHeight = 1300;
    resized();
    view.scrollTop = RANGE + 100;
    runFrames();
    expect(box(grip).bottom).toBeCloseTo(FIRST + TRACK);
    expect(box(grip).bottom - box(grip).top).toBeGreaterThan(lengthOf(1300) + 1);
  });

  it('長高之後沒有跟著捲、或往上捲了：只蓋 thumb', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    scrollHeight = 1300;
    resized();
    runFrames();
    expect(box(grip).bottom - box(grip).top).toBeCloseTo(lengthOf(1300));
    scrollTo(1300 - HEIGHT);
    scrollTo(1300 - HEIGHT - 100);
    expect(box(grip).bottom - box(grip).top).toBeCloseTo(lengthOf(1300));
  });
});

describe('拖曳', () => {
  it('拖到哪捲到哪；放開之後再移動不捲', () => {
    const { grip, capture } = mount();
    scrollTo(RANGE / 2);
    const start = box(grip).top + 40;
    const travel = TRACK - lengthOf(1000);
    grip.dispatchEvent(pointer('pointerdown', start));
    expect(capture).toHaveBeenCalledWith(1);
    grip.dispatchEvent(pointer('pointermove', start - travel / 4));
    expect(view.scrollTop).toBe(RANGE / 4);
    grip.dispatchEvent(pointer('pointermove', start));
    expect(view.scrollTop).toBe(RANGE / 2);
    grip.dispatchEvent(pointer('pointermove', start + travel));
    expect(view.scrollTop).toBe(RANGE);
    grip.dispatchEvent(pointer('lostpointercapture', start));
    grip.dispatchEvent(pointer('pointermove', 0));
    expect(view.scrollTop).toBe(RANGE);
  });

  it('一次不到一像素慢慢拖：不累積捨入', () => {
    const { grip } = mount();
    scrollTo(RANGE / 2);
    const start = box(grip).top + 40;
    const travel = TRACK - lengthOf(1000);
    grip.dispatchEvent(pointer('pointerdown', start));
    for (let i = 1; i <= 200; i += 1) grip.dispatchEvent(pointer('pointermove', start - i / 10));
    expect(view.scrollTop).toBe(Math.round(RANGE / 2 - (20 * RANGE) / travel));
  });

  it('兩步之間內容長高：下一步照新的範圍接著捲', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    const start = FIRST + TRACK - lengthOf(1000) / 2;
    grip.dispatchEvent(pointer('pointerdown', start));
    scrollHeight = 2000;
    grip.dispatchEvent(pointer('pointermove', start - 50));
    const middle = FIRST + lengthOf(2000) / 2;
    const expected = RANGE * ((start - 50 - middle) / (start - middle));
    expect(view.scrollTop).toBe(Math.round(expected));
  });

  it('按住時位置被別的事改了（例如接上更早一頁）：從新的位置接著捲', () => {
    const { grip } = mount();
    scrollTo(RANGE / 2);
    const start = box(grip).top + 40;
    const travel = TRACK - lengthOf(1000);
    grip.dispatchEvent(pointer('pointerdown', start));
    view.scrollTop = RANGE / 4;
    grip.dispatchEvent(pointer('pointermove', start - travel / 4));
    expect(view.scrollTop).toBe(RANGE / 8);
  });

  it('貼底、還沒捲到底時按在 thumb 上：照貼底算', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    scrollHeight = 2000;
    resized();
    const last = FIRST + TRACK - lengthOf(2000);
    const start = last + 10;
    grip.dispatchEvent(pointer('pointerdown', start));
    view.scrollTop = 2000 - HEIGHT;
    grip.dispatchEvent(pointer('pointermove', start - (last - FIRST) / 2));
    expect(view.scrollTop).toBe((2000 - HEIGHT) / 2);
  });

  it('貼底、還沒捲到底時按在 thumb 還沒跟上的那一段：一樣照貼底算', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    scrollHeight = 1300;
    resized();
    const last = FIRST + TRACK - lengthOf(1300);
    const start = last - 20;
    expect(box(grip).top).toBeLessThan(start);
    grip.dispatchEvent(pointer('pointerdown', start));
    view.scrollTop = 1300 - HEIGHT;
    grip.dispatchEvent(pointer('pointermove', start - (last - FIRST) / 2));
    expect(view.scrollTop).toBe((1300 - HEIGHT) / 2);
  });

  it('按下前內容剛長高、還沒通知：照新的 thumb 算抓在哪', () => {
    const { grip } = mount();
    scrollTo(0);
    scrollHeight = 2000;
    const start = FIRST + lengthOf(2000) / 2;
    grip.dispatchEvent(pointer('pointerdown', start));
    grip.dispatchEvent(pointer('pointermove', start + (TRACK - lengthOf(2000)) / 2));
    expect(view.scrollTop).toBe((2000 - HEIGHT) / 2);
  });

  it('捲軸突然不佔寬（接上觸控板）：按下不抓，拖到一半也不捲', () => {
    const { grip, capture } = mount();
    scrollTo(RANGE);
    grip.dispatchEvent(pointer('pointerdown', 380));
    barWidth = 0;
    grip.dispatchEvent(pointer('pointermove', 100));
    expect(view.scrollTop).toBe(RANGE);
    grip.dispatchEvent(pointer('lostpointercapture', 100));
    grip.dispatchEvent(pointer('pointerdown', 380));
    expect(capture).toHaveBeenCalledTimes(1);
  });

  it('沒收到放開（移動時已經沒按著）：不再捲', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    grip.dispatchEvent(pointer('pointerdown', 380));
    grip.dispatchEvent(pointer('pointermove', 100, { buttons: 0 }));
    grip.dispatchEvent(pointer('pointermove', 100));
    expect(view.scrollTop).toBe(RANGE);
  });

  it('只認第一根指標；中鍵也拖，右鍵不拖', () => {
    const { grip } = mount();
    scrollTo(RANGE);
    grip.dispatchEvent(pointer('pointerdown', 380, { button: 2, buttons: 2 }));
    grip.dispatchEvent(pointer('pointermove', 100, { buttons: 2 }));
    expect(view.scrollTop).toBe(RANGE);
    grip.dispatchEvent(pointer('pointerdown', 380, { button: 1, buttons: 4 }));
    grip.dispatchEvent(pointer('pointerdown', 380, { pointerId: 2 }));
    grip.dispatchEvent(pointer('pointermove', 100, { pointerId: 2 }));
    grip.dispatchEvent(pointer('lostpointercapture', 100, { pointerId: 2 }));
    expect(view.scrollTop).toBe(RANGE);
    grip.dispatchEvent(pointer('pointermove', 300, { buttons: 4 }));
    expect(view.scrollTop).toBeLessThan(RANGE);
  });
});

describe('其他操作', () => {
  /** jsdom 不捲元素：給接滾輪的捲動盒一個記得住的 `scrollTop`，再讓把手重算一次。 */
  function mountRoller() {
    const mounted = mount();
    const roller = mounted.grip.firstElementChild as HTMLElement;
    Object.defineProperty(roller, 'scrollTop', { writable: true, value: 0 });
    view.dispatchEvent(new Event('scroll'));
    /** 瀏覽器把滾輪捲在 `roller` 上。 */
    const rolled = (by: number) => {
      roller.scrollTop += by;
      roller.dispatchEvent(new Event('scroll'));
    };
    return { ...mounted, roller, rolled };
  }

  it('滾輪事件另派一份給捲動區，不攔下原本的；外層只聽到一次；Ctrl 滾輪不轉', () => {
    const { roller } = mountRoller();
    const heard = vi.fn();
    const outside = vi.fn();
    view.addEventListener('wheel', heard);
    document.body.addEventListener('wheel', outside);
    const roll = (init: WheelEventInit) => {
      const event = new WheelEvent('wheel', { bubbles: true, cancelable: true, ...init });
      roller.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(roll({ deltaY: 30, shiftKey: true })).toBe(false);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(heard.mock.calls[0]![0]).toMatchObject({ deltaY: 30, shiftKey: true });
    expect(outside).toHaveBeenCalledTimes(1);
    expect(roll({ deltaY: 30, ctrlKey: true })).toBe(false);
    expect(heard).toHaveBeenCalledTimes(1);
    document.body.removeEventListener('wheel', outside);
  });

  const scrollView = (to: number): void => {
    view.scrollTop = to;
    view.dispatchEvent(new Event('scroll'));
  };

  it('瀏覽器在把手裡捲了多少，捲動區就捲多少', () => {
    const { rolled } = mountRoller();
    scrollView(200);
    rolled(30);
    rolled(20);
    expect(view.scrollTop).toBe(250);
    rolled(-60);
    expect(view.scrollTop).toBe(190);
  });

  it('捲動盒跟捲動區一樣高、一樣長、停在同一個位置：動畫到邊界的收法才跟原生一樣', () => {
    const { roller } = mountRoller();
    scrollView(500);
    expect(roller.style.height).toBe(`${String(HEIGHT)}px`);
    expect((roller.firstElementChild as HTMLElement).style.height).toBe(
      `${String(view.scrollHeight)}px`,
    );
    expect(roller.scrollTop).toBe(500);
    // 捲得動的元素沒有 `tabindex` 時 Chrome 會讓它進 Tab 順序；它藏在 `aria-hidden` 裡。
    expect(roller.getAttribute('tabindex')).toBe('-1');
  });

  it('別的事捲了捲動區：捲動盒跟過去，不倒過來叫捲動區捲（會取消進行中的平滑捲動）', () => {
    const { roller } = mountRoller();
    scrollView(500);
    roller.dispatchEvent(new Event('scroll'));
    expect(view.scrollBy).not.toHaveBeenCalled();
  });

  it('自己轉過去造成的捲動不回寫捲動盒：進行中的滾輪動畫不被打斷', () => {
    const { roller, rolled } = mountRoller();
    scrollView(200);
    rolled(30);
    roller.scrollTop = 260;
    view.dispatchEvent(new Event('scroll'));
    expect(roller.scrollTop).toBe(260);
    roller.dispatchEvent(new Event('scroll'));
    expect(view.scrollTop).toBe(260);
  });

  it('收起來再出現：捲動盒丟掉的位置補回來', () => {
    const { roller } = mountRoller();
    scrollView(200);
    barWidth = 0;
    view.dispatchEvent(new Event('scroll'));
    roller.scrollTop = 0;
    barWidth = 10;
    view.dispatchEvent(new Event('scroll'));
    expect(roller.scrollTop).toBe(200);
    roller.dispatchEvent(new Event('scroll'));
    expect(view.scrollTop).toBe(200);
  });

  it('右鍵選單開著時收不到放開：選單一開把手就回來', () => {
    const { grip } = mount();
    view.dispatchEvent(pointer('pointerdown', 50, { button: 2, buttons: 2 }));
    expect(grip.style.pointerEvents).toBe('none');
    view.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    expect(grip.style.pointerEvents).toBe('');
  });

  it('卸下就停聽', () => {
    const listen = [Element.prototype, window].map((each) => vi.spyOn(each, 'addEventListener'));
    const { unmount } = mount();
    const ours = listen
      .flatMap((spy) => spy.mock.calls)
      .map(([, , options]) => options)
      .filter((options) => typeof options === 'object' && options.signal !== undefined);
    expect(ours).toHaveLength(11);
    unmount();
    for (const options of ours) expect(options).toHaveProperty('signal.aborted', true);
  });

  it('卸下之後不再動捲動區', () => {
    const { grip, unmount } = mount();
    unmount();
    const roller = grip.firstElementChild as HTMLElement;
    Object.defineProperty(roller, 'scrollTop', { value: 30 });
    roller.dispatchEvent(new Event('scroll'));
    expect(view.scrollTop).toBe(0);
  });
});
