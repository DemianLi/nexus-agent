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

function mount(): { viewport: HTMLElement; content: HTMLElement; unmount: () => void } {
  const viewport = document.createElement('div');
  const content = document.createElement('div');
  content.dataset.slot = 'message-scroller-content';
  viewport.append(content);
  document.body.append(viewport);
  viewport.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 615, height: 600 });
  Object.defineProperty(viewport, 'clientWidth', { value: 600 });
  Object.defineProperty(viewport, 'clientHeight', { value: 600 });
  content.getBoundingClientRect = () => DOMRect.fromRect({ x: 0, y: 0, width: 600, height: 2400 });
  const { unmount } = renderHook(() => useThumbDragHold({ current: viewport }));
  return { viewport, content, unmount };
}

const press = (target: HTMLElement, clientX: number, button = 0) =>
  target.dispatchEvent(
    new MouseEvent('pointerdown', { bubbles: true, clientX, clientY: 300, button }),
  );

const held = (content: HTMLElement) => [content.style.maxHeight];

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('useThumbDragHold', () => {
  it('有 ResizeObserver：夾在上一次排版量到的高度，不是按下這一刻的', () => {
    let report: ResizeObserverCallback = () => undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: ResizeObserverCallback) {
          report = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const { viewport, content } = mount();
    report(
      [{ borderBoxSize: [{ blockSize: 2300 }] } as unknown as ResizeObserverEntry],
      {} as ResizeObserver,
    );
    press(viewport, 607);
    expect(held(content)).toEqual(['2300px']);
  });

  it('主鍵按在捲軸上：夾住當下的高度（沒有 ResizeObserver 時）', () => {
    const { viewport, content } = mount();
    press(viewport, 607);
    expect(held(content)).toEqual(['2400px']);
  });

  it('按在內容上、或不是主鍵：不夾', () => {
    const { viewport, content } = mount();
    press(viewport, 300);
    press(viewport, 607, 2);
    expect(held(content)).toEqual(['']);
  });

  it('按住時再按一次：不重夾，留在第一次的高度', () => {
    const { viewport, content } = mount();
    press(viewport, 607);
    content.getBoundingClientRect = () =>
      DOMRect.fromRect({ x: 0, y: 0, width: 600, height: 2500 });
    press(viewport, 607);
    expect(held(content)).toEqual(['2400px']);
  });

  it('viewport 裡還沒有內容元素：不量也不聽', () => {
    const observe = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe = observe;
        disconnect() {}
      },
    );
    const viewport = document.createElement('div');
    document.body.append(viewport);
    renderHook(() => useThumbDragHold({ current: viewport }));
    expect(observe).not.toHaveBeenCalled();
  });

  it('viewport 還沒掛上：什麼都不做', () => {
    expect(() => renderHook(() => useThumbDragHold({ current: null }))).not.toThrow();
  });

  it.each(['pointerup', 'pointercancel', 'blur'])('window 收到 %s 就放開', (type) => {
    const { viewport, content } = mount();
    press(viewport, 607);
    window.dispatchEvent(new Event(type));
    expect(held(content)).toEqual(['']);
  });

  it('按住時卸載：放開，之後再按不夾', () => {
    const { viewport, content, unmount } = mount();
    press(viewport, 607);
    unmount();
    expect(held(content)).toEqual(['']);
    press(viewport, 607);
    expect(held(content)).toEqual(['']);
  });

  it.each([
    { from: 8, to: 2600 },
    { from: 9, to: 1791 },
  ])('離夾住的底 $from px 放開：捲到 $to', ({ from, to }) => {
    const { viewport, content } = mount();
    Object.defineProperty(viewport, 'scrollHeight', {
      get: () => (content.style.maxHeight === '' ? 2600 : 2400),
    });
    press(viewport, 607);
    viewport.scrollTop = 2400 - 600 - from;
    window.dispatchEvent(new Event('pointerup'));
    expect(viewport.scrollTop).toBe(to);
  });

  it('沒按著就卸載：在底也不捲', () => {
    const { viewport, unmount } = mount();
    Object.defineProperty(viewport, 'scrollHeight', { value: 2400 });
    viewport.scrollTop = 1800;
    unmount();
    expect(viewport.scrollTop).toBe(1800);
  });
});
