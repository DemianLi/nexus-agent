import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { onScrollbar, useThumbDragHold } from '@/features/transcript/use-thumb-drag-hold';

const box = (left: number, top: number, width: number, height: number) => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
});

describe('onScrollbar', () => {
  const border = box(0, 0, 615, 600);
  const client = box(0, 0, 600, 600);

  it('client 區外、border box 裡算捲軸', () => {
    expect(onScrollbar(border, client, 607, 300)).toBe(true);
    expect(onScrollbar(border, client, 600, 599)).toBe(true);
  });

  it('client 區裡、border box 外都不算', () => {
    expect(onScrollbar(border, client, 599, 300)).toBe(false);
    expect(onScrollbar(border, client, 615, 300)).toBe(false);
    expect(onScrollbar(border, client, 607, 600)).toBe(false);
    expect(onScrollbar(border, client, 607, -1)).toBe(false);
  });

  it('捲軸在左邊（RTL）也認得', () => {
    expect(onScrollbar(border, box(15, 0, 600, 600), 7, 300)).toBe(true);
  });
});

interface Item {
  readonly element: HTMLElement;
  top: number;
  height: number;
}

function mount({ clientLeft = 0, clientTop = 0 } = {}) {
  const viewport = document.createElement('div');
  const content = document.createElement('div');
  content.dataset.slot = 'message-scroller-content';
  viewport.append(content);
  document.body.append(viewport);
  viewport.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 615, height: 600 });
  let clientWidth = 600;
  Object.defineProperty(viewport, 'clientWidth', { get: () => clientWidth });
  Object.defineProperty(viewport, 'clientHeight', { value: 600 });
  Object.defineProperty(viewport, 'clientLeft', { value: clientLeft });
  Object.defineProperty(viewport, 'clientTop', { value: clientTop });
  const add = (top: number): Item => {
    const element = document.createElement('div');
    element.dataset.messageId = `m${String(content.childElementCount)}`;
    content.append(element);
    const item = { element, top, height: 400 };
    element.getBoundingClientRect = () =>
      DOMRect.fromRect({
        x: 0,
        y: item.top,
        width: 600,
        height: Math.min(item.height, parseFloat(element.style.maxHeight || 'Infinity')),
      });
    return item;
  };
  const items = [add(-400), add(0), add(400)];
  const ref = { current: viewport };
  const hook = renderHook(() => useThumbDragHold(ref));
  return {
    viewport,
    items,
    add,
    ...hook,
    around: hook.result.current,
    resizeTo: (width: number) => (clientWidth = width),
    heights: () =>
      [...content.children].map((node) => {
        const element = node as HTMLElement;
        return element.hasAttribute('data-thumb-hold') ? element.style.maxHeight : '';
      }),
    leftovers: () =>
      [...content.children].filter(
        (node) =>
          node.hasAttribute('data-thumb-hold') || (node as HTMLElement).style.maxHeight !== '',
      ),
  };
}

const press = (target: HTMLElement, clientX = 607, button = 0, clientY = 300) =>
  target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX, clientY, button }));

function stubResizeObserver() {
  const stub = {
    observed: [] as Element[],
    disconnected: false,
    report: () => {},
  };
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(callback: () => void) {
        stub.report = callback;
      }
      observe(element: Element) {
        stub.observed.push(element);
      }
      disconnect() {
        stub.disconnected = true;
      }
    },
  );
  return stub;
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('useThumbDragHold', () => {
  it('主鍵按在捲軸上：看得見的到最後一則各自夾在原高，上面看不見的不夾', () => {
    const { viewport, heights } = mount();
    press(viewport);
    expect(heights()).toEqual(['', '400px', '400px']);
  });

  it('只夾一則一則的訊息：裡面的元素、訊息以外的子元素不夾', () => {
    const { viewport, items, add, heights } = mount();
    const inner = document.createElement('div');
    inner.dataset.messageId = 'inner';
    items[1]!.element.append(inner);
    inner.getBoundingClientRect = () => DOMRect.fromRect({ width: 600, height: 100 });
    delete add(800).element.dataset.messageId;
    press(viewport);
    expect(heights()).toEqual(['', '400px', '400px', '']);
    expect(inner.style.maxHeight).toBe('');
  });

  it('按在內容上、或不是主鍵：不夾', () => {
    const { viewport, heights } = mount();
    press(viewport, 300);
    press(viewport, 607, 2);
    expect(heights()).toEqual(['', '', '']);
  });

  it('捲軸在左邊（RTL）：按在左邊那一條才夾', () => {
    const { viewport, heights } = mount({ clientLeft: 15 });
    press(viewport, 607);
    expect(heights()).toEqual(['', '', '']);
    press(viewport, 7);
    expect(heights()).toEqual(['', '400px', '400px']);
  });

  it('畫面有上框線：內容從框線下面算起', () => {
    const { viewport, heights } = mount({ clientTop: 10 });
    press(viewport, 300, 0, 599);
    expect(heights()).toEqual(['', '', '']);
    press(viewport, 300, 0, 5);
    expect(heights()).toEqual(['', '400px', '400px']);
  });

  it('按住時再按一次：不重夾，之後接上的不算進去', () => {
    const { viewport, add, heights } = mount();
    press(viewport);
    add(800);
    press(viewport);
    expect(heights()).toEqual(['', '400px', '400px', '']);
  });

  it.each(['pointerup', 'pointercancel', 'blur'])(
    'window 收到 %s 就放開，再按夾新的高度',
    (type) => {
      const { viewport, items, heights, leftovers } = mount();
      press(viewport);
      window.dispatchEvent(new Event(type));
      expect(heights()).toEqual(['', '', '']);
      expect(leftovers()).toEqual([]);
      items[2]!.height = 700;
      press(viewport);
      expect(heights()).toEqual(['', '400px', '700px']);
    },
  );

  it.each(['pointerup', 'pointercancel'])('%s 被別的元件攔下也放開', (type) => {
    const { viewport, heights } = mount();
    viewport.addEventListener(type, (event) => event.stopPropagation());
    press(viewport);
    viewport.dispatchEvent(new Event(type, { bubbles: true }));
    expect(heights()).toEqual(['', '', '']);
  });

  it('按住時程式捲動：照沒夾的版面捲，捲完照新的位置夾回去', () => {
    const { viewport, items, around, heights } = mount();
    press(viewport);
    items[2]!.height = 700;
    const during = around(() => {
      const seen = heights();
      items[0]!.top = 0;
      items[1]!.top = 400;
      items[2]!.top = 800;
      return seen;
    });
    expect(during).toEqual(['', '', '']);
    expect(heights()).toEqual(['400px', '400px', '700px']);
  });

  it('沒按著時程式捲動：只捲，不夾', () => {
    const { around, heights } = mount();
    expect(around(() => 'done')).toBe('done');
    expect(heights()).toEqual(['', '', '']);
  });

  it('沒按著時重畫：不夾', () => {
    const { heights, rerender } = mount();
    rerender();
    expect(heights()).toEqual(['', '', '']);
  });

  it('按住時夾住的那一則換掉：新的那一則照它的高度夾', () => {
    const { viewport, items, add, heights, rerender } = mount();
    press(viewport);
    items[2]!.element.remove();
    add(400).height = 250;
    rerender();
    expect(heights()).toEqual(['', '400px', '250px']);
  });

  it('按住時重畫、但夾住的都還在：不重夾', () => {
    const { viewport, add, heights, rerender } = mount();
    press(viewport);
    add(800);
    rerender();
    expect(heights()).toEqual(['', '400px', '400px', '']);
  });

  it('按住時畫面變窄：照新的寬度排出來的高度重夾；寬度沒變不重夾', () => {
    const resize = stubResizeObserver();
    const { viewport, items, heights, resizeTo } = mount();
    expect(resize.observed).toEqual([viewport]);
    press(viewport);
    items[2]!.height = 700;
    resize.report();
    expect(heights()).toEqual(['', '400px', '400px']);
    resizeTo(400);
    resize.report();
    expect(heights()).toEqual(['', '400px', '700px']);
    items[2]!.height = 900;
    resize.report();
    expect(heights()).toEqual(['', '400px', '700px']);
  });

  it('按住時卸載：放開、不再量，之後再按不夾', () => {
    const resize = stubResizeObserver();
    const { viewport, heights, unmount } = mount();
    press(viewport);
    unmount();
    expect(heights()).toEqual(['', '', '']);
    expect(resize.disconnected).toBe(true);
    press(viewport);
    expect(heights()).toEqual(['', '', '']);
  });

  it('沒有 ResizeObserver：照樣夾，卸載也放開', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    const { viewport, heights, unmount } = mount();
    press(viewport);
    expect(heights()).toEqual(['', '400px', '400px']);
    unmount();
    expect(heights()).toEqual(['', '', '']);
  });

  it('viewport 還沒掛上、或裡面還沒有內容元素：不量，程式捲動照捲', () => {
    const resize = stubResizeObserver();
    const viewport = document.createElement('div');
    for (const current of [null, viewport]) {
      const { result } = renderHook(() => useThumbDragHold({ current }));
      expect(result.current(() => 'done')).toBe('done');
    }
    expect(resize.observed).toEqual([]);
  });
});
