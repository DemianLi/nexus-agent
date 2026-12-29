import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test } from 'vitest';

import { closePages } from './close-pages';
import { startE2eServe, type E2eServe } from './serve';
import { shot } from './shot';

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

afterEach(async () => {
  await closePages(browser);
});

const VIEWPORT = '[data-slot="message-scroller-viewport"]';

interface Outline {
  readonly clipped: string[];
  readonly offColor: Record<'top' | 'right' | 'bottom' | 'left', number>;
}

async function finishAnimations(page: Page): Promise<void> {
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
}

async function outline(page: Page): Promise<Outline> {
  await finishAnimations(page);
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
      const dpr = devicePixelRatio;
      const got = draw.getImageData(Math.floor(x * dpr), Math.floor(y * dpr), 1, 1).data;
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

// 送出後狀態字要一會兒才離開「就緒」：只等「就緒」會在回覆出現前就往下走（#4066）。
async function replied(page: Page, last: string): Promise<void> {
  await page.getByText(last).first().waitFor();
  await expect
    .poll(() => page.getByRole('main').getByRole('status').textContent(), { timeout: 30_000 })
    .toBe('就緒');
}

const focused = (page: Page): Promise<string | null> =>
  page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null);

describe('對話捲動區的焦點外框（#4039）', () => {
  test('375／768／1280：貼底、捲到中段都看得到完整外框', async () => {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 2,
    });
    await serve.signIn(page);
    await page.goto(serve.url);
    const composer = page.getByRole('textbox', { name: '要說的話' });
    await composer.fill('說一段長的');
    await page.getByRole('button', { name: '送出', exact: true }).click();
    await replied(page, '回覆第 59 段。');

    const viewport = page.locator(VIEWPORT);
    const button = page.getByRole('button', { name: '捲到最新的訊息' });
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 720 });

      await viewport.hover();
      await expect
        .poll(
          async () => {
            await page.mouse.wheel(0, -4000);
            return button.getAttribute('data-active');
          },
          { timeout: 10_000 },
        )
        .toBe('true');
      await button.focus();
      await page.keyboard.press('Enter');
      await expect
        .poll(() => viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop), {
          timeout: 10_000,
        })
        .toBeLessThan(10);
      await expect
        .poll(() => button.getAttribute('data-active'), { timeout: 10_000 })
        .toBe('false');
      await expect.poll(() => focused(page), { timeout: 10_000 }).toBe('對話訊息');
      await page.mouse.move(0, 0);
      await shot(page, `focus-outline-bottom-${String(width)}`);
      expectVisible(await outline(page), `${String(width)} 貼底`);

      await composer.focus();
      for (let i = 0; i < 60 && (await focused(page)) !== '對話訊息'; i += 1) {
        await page.keyboard.press('Shift+Tab');
      }
      expect(await focused(page)).toBe('對話訊息');
      await viewport.evaluate((el) => (el.scrollTop = (el.scrollHeight - el.clientHeight) / 2));
      await expect.poll(() => button.getAttribute('data-active'), { timeout: 10_000 }).toBe('true');
      await shot(page, `focus-outline-middle-${String(width)}`);
      expectVisible(await outline(page), `${String(width)} 中段`);
    }
  });

  test('markdown 程式碼框聚焦時看得到完整外框', async () => {
    const codeServe = await startE2eServe([{ content: '```\nnpm run build\n```' }]);
    onTestFinished(() => codeServe.close());
    // DPR 1 下這個框的左緣落在半像素上，反鋸齒讓取樣點的色差超標。
    const page = await browser.newPage({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 2,
    });
    await codeServe.signIn(page);
    await page.goto(codeServe.url);
    await page.getByRole('textbox', { name: '要說的話' }).fill('給我指令');
    await page.getByRole('button', { name: '送出', exact: true }).click();
    await replied(page, 'npm run build');
    const code = page.locator('.md-code pre');
    // 先按一次鍵盤，程式聚焦才算 `:focus-visible`。
    await page.keyboard.press('Shift');
    await code.focus();
    await page.mouse.move(0, 0);
    await shot(page, 'focus-outline-code');
    expectVisible(await outline(page), '程式碼框');
  });
});
