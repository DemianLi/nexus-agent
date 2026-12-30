/**
 * `useReadingLine` 的判斷。jsdom 沒有版面，這裡給一份假的：每一行的 `data-top` 是它在內容裡的位置、高 20，
 * 面板高 100，內容高是 `data-height`。真的版面由 `guard/` 的瀏覽器測試量。
 */

import { cleanup, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useReadingLine } from '@/features/trace/use-reading-line';

let paneHeight = 100;
let reading: () => boolean;

function Pane({
  tops,
  height = 400,
  head,
}: {
  tops: readonly number[];
  height?: number;
  /** 最新一輪大標頭在內容裡的位置；沒給就沒有。 */
  head?: number;
}) {
  const pane = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const tail = useRef<HTMLDivElement>(null);
  reading = useReadingLine(pane, body, tail);
  return (
    <div ref={pane} data-testid="pane" tabIndex={0}>
      <div ref={body} data-height={height}>
        {head !== undefined && (
          <section data-turn-key="latest" data-latest="">
            <header data-testid="trace-turn-head" data-top={head} />
          </section>
        )}
        {tops.map((top, index) =>
          Number.isNaN(top) ? null : (
            <div key={index} data-testid="trace-row" data-top={top} tabIndex={-1}>
              {index}
            </div>
          ),
        )}
      </div>
      <div ref={tail} data-testid="tail" />
    </div>
  );
}

beforeEach(() => {
  paneHeight = 100;
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => paneHeight);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (
    this: HTMLElement,
  ) {
    return Number(this.dataset['height'] ?? 0);
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const element = this as HTMLElement;
    const own = element.dataset['top'];
    const box = element.closest<HTMLElement>('[data-testid="pane"]')!;
    const top = own === undefined || !element.isConnected ? 0 : Number(own) - box.scrollTop;
    const size = own === undefined ? paneHeight : 20;
    return { top, bottom: top + size } as DOMRect;
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function mount(tops: readonly number[], height?: number, head?: number) {
  const extra = head === undefined ? {} : { head };
  const view = render(
    <Pane tops={tops} {...extra} {...(height === undefined ? {} : { height })} />,
  );
  const pane = view.getByTestId('pane');
  // 照瀏覽器：藏著時寫捲動量沒有作用，捲動量不會是負的。
  let scrolled = 0;
  Object.defineProperty(pane, 'scrollTop', {
    get: () => scrolled,
    set: (value: number) => {
      if (paneHeight !== 0) scrolled = Math.max(0, value);
    },
  });
  const rows = () => view.queryAllByTestId('trace-row');
  return {
    pane,
    rows,
    tail: view.getByTestId('tail'),
    update: (next: readonly number[], size?: number) =>
      view.rerender(
        <Pane tops={next} {...extra} {...(size === undefined ? {} : { height: size })} />,
      ),
    scrollTo: (top: number) => {
      pane.scrollTop = top;
      pane.dispatchEvent(new Event('scroll'));
    },
  };
}

describe('useReadingLine', () => {
  it('停在最上面、沒碰過任何一行：上面長高不跟著捲', () => {
    const view = mount([0, 20]);
    view.scrollTo(0);
    view.update([50, 70]);
    expect(view.pane.scrollTop).toBe(0);
    expect(reading()).toBe(false);
  });

  it('點過的那一行：上面每次長高都停在原位', () => {
    const view = mount([0, 20]);
    view.rows()[1]!.focus();
    expect(reading()).toBe(true);
    view.update([50, 70]);
    expect(view.pane.scrollTop).toBe(50);
    view.update([80, 100]);
    expect(view.pane.scrollTop).toBe(80);
  });

  it('只按下、沒拿到焦點（Safari 點按鈕不聚焦）也算', () => {
    const view = mount([0, 20]);
    view.rows()[1]!.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(reading()).toBe(true);
  });

  it('不拿最新一輪的大標頭當基準：它下一次會縮成一列', () => {
    const view = mount([60], 400, 0);
    view.scrollTo(10);
    view.update([100]);
    expect(view.pane.scrollTop).toBe(50);
  });

  it('面板自己拿到焦點不算在看哪一行', () => {
    const view = mount([0, 20]);
    view.pane.focus();
    expect(reading()).toBe(false);
    view.update([50, 70]);
    expect(view.pane.scrollTop).toBe(0);
  });

  it('捲下去、沒碰過任何一行：認視窗裡最上面那一行', () => {
    const view = mount([0, 60, 200]);
    view.scrollTo(50);
    view.update([0, 90, 230]);
    expect(view.pane.scrollTop).toBe(80);
  });

  it('點過的那一行捲出視窗就不算，改認看得見的那一行', () => {
    const view = mount([0, 200, 220]);
    view.rows()[0]!.focus();
    view.scrollTo(200);
    view.update([0, 250, 270]);
    expect(view.pane.scrollTop).toBe(250);
    expect(reading()).toBe(false);
  });

  it('認著的那一行被拿掉：不照它跳，改認看得見的下一行', () => {
    const view = mount([0, 60, 80]);
    view.scrollTo(50);
    view.update([0, NaN, 80]);
    expect(view.pane.scrollTop).toBe(50);
    view.update([0, NaN, 110]);
    expect(view.pane.scrollTop).toBe(80);
  });

  it('面板藏著（量到的高是 0）：不記也不捲', () => {
    const view = mount([0, 60]);
    view.scrollTo(50);
    paneHeight = 0;
    view.update([0, 0]);
    paneHeight = 100;
    view.update([0, 60]);
    expect(view.pane.scrollTop).toBe(50);
  });

  it('內容不夠長時尾端墊到剛好；夠長了、或捲回上面就收掉', () => {
    const view = mount([0, 20], 40);
    view.rows()[1]!.focus();
    view.update([50, 70], 90);
    expect(view.tail.style.height).toBe('60px');
    view.update([50, 70], 400);
    expect(view.tail.style.height).toBe('0px');
    view.update([50, 70], 90);
    view.scrollTo(0);
    expect(view.tail.style.height).toBe('10px');
  });

  it.each([
    ['焦點移到面板外', (outside: HTMLElement) => outside.focus()],
    [
      '在面板外按下去',
      (outside: HTMLElement) => outside.dispatchEvent(new Event('pointerdown', { bubbles: true })),
    ],
  ])('%s：放掉那一行，停在最上面就不再跟', (_name, leave) => {
    const view = mount([0, 20]);
    view.rows()[1]!.focus();
    const outside = document.body.appendChild(document.createElement('input'));
    leave(outside);
    expect(reading()).toBe(false);
    view.update([50, 70]);
    expect(view.pane.scrollTop).toBe(0);
    outside.remove();
  });

  it('離開時已經往下捲：改守視窗裡最上面那一行', () => {
    const view = mount([0, 60, 90]);
    view.scrollTo(50);
    view.rows()[2]!.focus();
    const outside = document.body.appendChild(document.createElement('input'));
    outside.focus();
    view.update([0, 90, 120]);
    expect(view.pane.scrollTop).toBe(80);
    outside.remove();
  });

  it('只有視窗失焦：那一行照樣守著', () => {
    const view = mount([0, 20]);
    view.rows()[1]!.focus();
    window.dispatchEvent(new Event('blur'));
    expect(reading()).toBe(true);
    view.update([50, 70]);
    expect(view.pane.scrollTop).toBe(50);
  });

  it('點過的那一行在視窗下方看不到：不算在看它', () => {
    const view = mount([0, 300]);
    view.rows()[1]!.focus();
    view.scrollTo(0);
    expect(reading()).toBe(false);
  });
});
