// @vitest-environment node
import { describe, expect, it } from 'vitest';

import { dragScrollTop, locateThumb } from '@/features/transcript/scroll-thumb';

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/159.0.0.0';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159.0.0.0';
const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/159.0.0.0';
const HEIGHT = 557;

/** `at`：捲到哪（0 是頂、1 是底）。 */
const view = (barWidth: number, scrollHeight: number, at: number) => ({
  clientHeight: HEIGHT,
  scrollHeight,
  scrollTop: (scrollHeight - HEIGHT) * at,
  barWidth,
});

/**
 * Chrome 159 截圖量到的 thumb 上下緣（CSS px）：[縮放, 捲軸寬, 內容高, 捲到哪, 上緣, 下緣]。
 * Windows 與 Linux、Chrome 與 Edge 的 thumb 讀數相同。
 */
const PAINTED_WITH_BUTTONS = [
  [1, 10, 3000, 0, 12, 111],
  [1, 10, 3000, 0.5, 229, 328],
  [1, 10, 3000, 1, 446, 545],
  [1, 10, 60000, 0, 12, 23],
  [1, 10, 60000, 0.5, 273, 284],
  [1, 10, 60000, 1, 534, 545],
  [0.5, 20, 3000, 0, 24, 118],
  [0.5, 20, 3000, 1, 440, 534],
  [0.5, 20, 60000, 0.5, 268, 290],
  [2, 5, 3000, 0, 6, 107],
  [2, 5, 3000, 1, 450, 551],
  [2, 5, 60000, 0.5, 275.5, 281],
] as const;

/** mac 沒有箭頭鈕；thumb 比最短長度長時，畫的比拿得到的每邊少約 0.3 個捲軸寬。 */
const PAINTED_ON_MAC = [
  [1, 11, 3000, 0, 3, 100],
  [1, 11, 3000, 0.5, 230, 327],
  [1, 11, 3000, 1, 457, 554],
  [0.5, 22, 3000, 1, 460, 552],
  [2, 5, 3000, 0.5, 228, 328.5],
] as const;
const PAINTED_ON_MAC_SHORTEST = [
  [1, 11, 60000, 0, 0, 16],
  [1, 11, 60000, 0.5, 270, 286],
  [1, 11, 60000, 1, 541, 557],
  [0.5, 22, 60000, 0.5, 262, 294],
  [2, 5, 60000, 1, 549, 557],
] as const;

/** 差不到一個裝置像素；放大時至少容 1px，頁面量到的捲軸寬是整數。 */
function expectPainted(actual: number, painted: number, zoom: number): void {
  expect(Math.abs(actual - painted), `${String(actual)} 對 ${String(painted)}`).toBeLessThanOrEqual(
    Math.max(1, 1 / zoom),
  );
}

describe('locateThumb', () => {
  it.each(PAINTED_WITH_BUTTONS)(
    '兩端有箭頭鈕的平台：縮放 %s、捲軸寬 %s、內容高 %s、捲到 %s',
    (zoom, barWidth, scrollHeight, at, top, bottom) => {
      for (const userAgent of [WINDOWS, LINUX]) {
        const thumb = locateThumb(view(barWidth, scrollHeight, at), userAgent)!;
        expectPainted(thumb.top, top, zoom);
        expectPainted(thumb.top + thumb.length, bottom, zoom);
      }
    },
  );

  it.each(PAINTED_ON_MAC)(
    'mac：縮放 %s、捲軸寬 %s、內容高 %s、捲到 %s',
    (zoom, barWidth, scrollHeight, at, top, bottom) => {
      const thumb = locateThumb(view(barWidth, scrollHeight, at), MAC)!;
      const inset = barWidth * 0.3;
      expectPainted(thumb.top + inset, top, zoom);
      expectPainted(thumb.top + thumb.length - inset, bottom, zoom);
    },
  );

  it.each(PAINTED_ON_MAC_SHORTEST)(
    'mac 最短的 thumb：縮放 %s、捲軸寬 %s、內容高 %s、捲到 %s',
    (zoom, barWidth, scrollHeight, at, top, bottom) => {
      const thumb = locateThumb(view(barWidth, scrollHeight, at), MAC)!;
      expectPainted(thumb.top, top, zoom);
      expectPainted(thumb.top + thumb.length, bottom, zoom);
    },
  );

  it('沒得捲、捲軸不佔寬、不是 Chromium：算不出來', () => {
    expect(locateThumb(view(10, HEIGHT, 0), WINDOWS)).toBeUndefined();
    expect(locateThumb(view(10, HEIGHT + 1, 0), WINDOWS)).toBeDefined();
    expect(locateThumb(view(0, 3000, 0), WINDOWS)).toBeUndefined();
    expect(
      locateThumb(view(10, 3000, 0), 'Mozilla/5.0 (Windows NT 10.0) Gecko/20100101 Firefox/150.0'),
    ).toBeUndefined();
  });

  it('矮到軌道放不下 thumb：算不出來', () => {
    const short = (clientHeight: number) =>
      locateThumb({ clientHeight, scrollHeight: 3000, scrollTop: 0, barWidth: 10 }, WINDOWS);
    expect(short(35)).toBeUndefined();
    expect(short(36)).toBeDefined();
  });
});

describe('dragScrollTop', () => {
  const step = { first: 10, last: 410, scrollTop: 1000, range: 2000 };

  it('照剩下的路等比捲：往上走一半，內容離頂也剩一半；往下同理', () => {
    expect(dragScrollTop({ ...step, from: 210, to: 110 })).toBe(500);
    expect(dragScrollTop({ ...step, from: 210, to: 310 })).toBe(1500);
  });

  it('thumb 因為內容長高離開了指標：往上不會往下捲，往下不會往上捲', () => {
    expect(dragScrollTop({ ...step, from: 350, to: 340 })).toBeLessThan(1000);
    expect(dragScrollTop({ ...step, from: 60, to: 70 })).toBeGreaterThan(1000);
  });

  it('指標沒有上下動：不捲', () => {
    for (const at of [350, -50, 900]) {
      expect(dragScrollTop({ ...step, from: at, to: at })).toBe(1000);
    }
  });

  it('到端點或超過：內容剛好到頂、到底', () => {
    for (const to of [10, -50]) expect(dragScrollTop({ ...step, from: 210, to })).toBe(0);
    expect(dragScrollTop({ ...step, from: 0, to: -5 })).toBe(0);
    for (const to of [410, 900]) expect(dragScrollTop({ ...step, from: 210, to })).toBe(2000);
    expect(dragScrollTop({ ...step, from: 420, to: 425 })).toBe(2000);
  });

  it('從端點外面拖回來：從端點算起', () => {
    expect(dragScrollTop({ ...step, scrollTop: 2000, from: 900, to: 210 })).toBe(1000);
    expect(dragScrollTop({ ...step, scrollTop: 0, from: -50, to: 210 })).toBe(1000);
  });

  it('指標在軌道外、還沒回到軌道裡：往回移不捲', () => {
    expect(dragScrollTop({ ...step, from: 900, to: 500 })).toBe(1000);
    expect(dragScrollTop({ ...step, from: -90, to: -50 })).toBe(1000);
  });
});
