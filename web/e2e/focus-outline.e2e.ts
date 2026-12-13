import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from 'vitest';

import { startE2eServe, type E2eServe } from './serve';
import { shot } from './shot';

/**
 * 對話捲動區的焦點外框看得到（#4039）。量兩件事：外框的矩形落在每個會裁切的祖先裡，
 * 而且四邊中點的像素真的是外框色（捲動區的淡出 mask、蓋在上面的子層都只有像素量得到）。
 */

let browser: Browser;
let serve: E2eServe;

beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const content = Array.from({ length: 60 }, (_, i) => `回覆第 ${String(i)} 段。`).join('\n\n');
  serve = await startE2eServe([{ content }]);
});

afterAll(async () => {
  await browser.close();
  await serve.close();
});

const VIEWPORT = '[data-slot="message-scroller-viewport"]';

interface Outline {
  /** 外框超出哪些會裁切的祖先（空陣列＝都在裡面）。 */
  readonly clipped: string[];
  /** 四邊中點的像素跟外框色的最大色差（0–255）。 */
  readonly offColor: Record<'top' | 'right' | 'bottom' | 'left', number>;
}

/** 量焦點元素或它最近、畫了外框的祖先。 */
async function outline(page: Page): Promise<Outline> {
  // 等進場與轉場跑完再截，不量到半透明、還在位移的那一格。無限循環的與跟著捲動走的（邊緣淡出）不會結束，不等。
  await page.evaluate(() =>
    Promise.all(
      document
        .getAnimations()
        .filter(
          (a) =>
            a.timeline instanceof DocumentTimeline &&
            a.effect?.getComputedTiming().endTime !== Infinity,
        )
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
  const png = (await page.screenshot()).toString('base64');
  return page.evaluate(async (data) => {
    let drawn: Element | null = document.activeElement;
    while (drawn !== null && getComputedStyle(drawn).outlineStyle === 'none') {
      drawn = drawn.parentElement;
    }
    if (drawn === null) throw new Error('焦點與它的祖先都沒有畫外框');
    const style = getComputedStyle(drawn);
    const width = parseFloat(style.outlineWidth);
    const grow = parseFloat(style.outlineOffset) + width;
    const box = drawn.getBoundingClientRect();
    const rect = {
      top: box.top - grow,
      right: box.right + grow,
      bottom: box.bottom + grow,
      left: box.left - grow,
    };
    const clipped: string[] = [];
    for (let el = drawn.parentElement; el !== null; el = el.parentElement) {
      const s = getComputedStyle(el);
      if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
      const clip = el.getBoundingClientRect();
      if (
        rect.top < clip.top - 0.5 ||
        rect.right > clip.right + 0.5 ||
        rect.bottom > clip.bottom + 0.5 ||
        rect.left < clip.left - 0.5
      ) {
        clipped.push(el.getAttribute('data-slot') ?? el.tagName);
      }
    }
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const canvas = new OffscreenCanvas(image.width, image.height);
    const draw = canvas.getContext('2d', { willReadFrequently: true })!;
    draw.fillStyle = style.outlineColor;
    draw.fillRect(0, 0, 1, 1);
    const want = draw.getImageData(0, 0, 1, 1).data;
    draw.drawImage(image, 0, 0);
    const off = (x: number, y: number): number => {
      // 截圖是裝置像素。
      const k = devicePixelRatio;
      const got = draw.getImageData(Math.floor(x * k), Math.floor(y * k), 1, 1).data;
      return Math.max(...[0, 1, 2].map((i) => Math.abs(got[i]! - want[i]!)));
    };
    const x = (rect.left + rect.right) / 2;
    const y = (rect.top + rect.bottom) / 2;
    const half = width / 2;
    return {
      clipped,
      offColor: {
        top: off(x, rect.top + half),
        right: off(rect.right - half, y),
        bottom: off(x, rect.bottom - half),
        left: off(rect.left + half, y),
      },
    };
  }, png);
}

function expectVisible(measured: Outline, when: string): void {
  expect.soft(measured.clipped, `${when}：外框超出會裁切的祖先`).toEqual([]);
  for (const [side, off] of Object.entries(measured.offColor)) {
    expect.soft(off, `${when}：${side} 邊的像素不是外框色`).toBeLessThan(24);
  }
}

const focused = (page: Page): Promise<string | null> =>
  page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null);

describe('對話捲動區的焦點外框（#4039）', () => {
  test('375／768／1280：貼底、捲到中段都看得到完整外框', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await serve.signIn(page);
    await page.goto(serve.url);
    const composer = page.getByRole('textbox', { name: '要說的話' });
    await composer.fill('說一段長的');
    await page.getByRole('button', { name: '送出', exact: true }).click();
    await expect
      .poll(() => page.getByRole('main').getByRole('status').textContent(), { timeout: 30_000 })
      .toBe('就緒');

    const viewport = page.locator(VIEWPORT);
    const button = page.getByRole('button', { name: '捲到最新的訊息' });
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 720 });

      // 進入路徑一：鍵盤按「捲到最新的訊息」，落地時貼底（頂端淡出開著）。
      await viewport.hover();
      await page.mouse.wheel(0, -4000);
      await expect.poll(() => button.getAttribute('data-active')).toBe('true');
      await button.focus();
      await page.keyboard.press('Enter');
      await expect
        .poll(() => viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
        .toBeLessThan(10);
      await expect.poll(() => button.getAttribute('data-active')).toBe('false');
      await expect.poll(() => focused(page)).toBe('對話訊息');
      await page.mouse.move(0, 0);
      await shot(page, `focus-outline-bottom-${String(width)}`);
      expectVisible(await outline(page), `${String(width)} 貼底`);

      // 進入路徑二：從輸入框 Shift+Tab 走回捲動區，再停在中段（上下兩端都淡出）。
      await composer.focus();
      for (let i = 0; i < 60 && (await focused(page)) !== '對話訊息'; i += 1) {
        await page.keyboard.press('Shift+Tab');
      }
      expect(await focused(page)).toBe('對話訊息');
      await viewport.evaluate((el) => (el.scrollTop = (el.scrollHeight - el.clientHeight) / 2));
      await expect.poll(() => button.getAttribute('data-active')).toBe('true');
      await shot(page, `focus-outline-middle-${String(width)}`);
      expectVisible(await outline(page), `${String(width)} 中段`);
    }
  });

  // 回覆是一個程式碼框：`pre` 停得上焦點，外層 `.md-code` 會裁切。另起一台 serve，腳本從頭吃。
  test('markdown 程式碼框聚焦時看得到完整外框', async () => {
    const codeServe = await startE2eServe([{ content: '```\nnpm run build\n```' }]);
    onTestFinished(() => codeServe.close());
    // 這個框的左緣會落在半像素上：用兩倍的裝置像素量，取樣點才不會踩到反鋸齒。
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 2,
    });
    await codeServe.signIn(page);
    await page.goto(codeServe.url);
    await page.getByRole('textbox', { name: '要說的話' }).fill('給我指令');
    await page.getByRole('button', { name: '送出', exact: true }).click();
    const code = page.locator('.md-code pre');
    await code.waitFor();
    await expect
      .poll(() => page.getByRole('main').getByRole('status').textContent(), { timeout: 30_000 })
      .toBe('就緒');
    // 先按一次鍵盤，程式聚焦才算 `:focus-visible`。
    await page.keyboard.press('Shift');
    await code.focus();
    await page.mouse.move(0, 0);
    await shot(page, 'focus-outline-code');
    expectVisible(await outline(page), '程式碼框');
  });
});
