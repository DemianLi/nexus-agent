import type { Browser, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';

import { launchWithClassicScrollbars } from './classic-scrollbar';
import { startE2eServe, type E2eServe } from './serve';

let browser: Browser;
let serve: E2eServe | undefined;

beforeAll(async () => {
  browser = await launchWithClassicScrollbars();
});

afterAll(async () => {
  await browser.close();
});

afterEach(async () => {
  for (const context of browser.contexts()) await context.close();
  await serve?.close();
  serve = undefined;
});

const VIEWPORT = '[data-slot="message-scroller-viewport"]';
const STEPS = 10;
const PAUSE_MS = 300;

const paragraphs = (label: string, count: number): string =>
  Array.from({ length: count }, (_, i) => `${label} 第 ${String(i)} 段。`).join('\n\n');

async function send(page: Page, text: string): Promise<void> {
  await page.getByRole('textbox', { name: '要說的話' }).fill(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
}

function distanceFromBottom(page: Page): Promise<number> {
  return page.locator(VIEWPORT).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
}

const top = (page: Page): Promise<number> => page.locator(VIEWPORT).evaluate((el) => el.scrollTop);
const height = (page: Page): Promise<number> =>
  page.locator(VIEWPORT).evaluate((el) => el.scrollHeight);

async function streaming({ tokenDelayMs = 4, until = 30 } = {}): Promise<Page> {
  serve = await startE2eServe([
    { content: paragraphs('舊訊息', 40) },
    { content: paragraphs('串流', 600), tokenDelayMs },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await serve.signIn(page);
  await page.goto(serve.url);
  await send(page, '先說一段');
  await page.getByText('舊訊息 第 39 段。').first().waitFor();
  await expect
    .poll(() => page.getByRole('main').getByRole('status').textContent(), { timeout: 30_000 })
    .toBe('就緒');
  await send(page, '再說一段長的');
  await page
    .getByText(`串流 第 ${String(until)} 段。`)
    .first()
    .waitFor();
  await expect.poll(() => distanceFromBottom(page), { timeout: 10_000 }).toBeLessThan(10);
  return page;
}

/** 按住 thumb：捲軸那條的正中，離底一個捲軸寬再上去 20px（有些平台底下有一顆跟捲軸一樣高的箭頭鈕）。 */
async function pressThumb(page: Page): Promise<{ x: number; y: number; endY: number }> {
  const box = (await page.locator(VIEWPORT).boundingBox())!;
  const barWidth = await page
    .locator(VIEWPORT)
    .evaluate((el) => (el as HTMLElement).offsetWidth - (el as HTMLElement).clientWidth);
  expect(barWidth).toBeGreaterThan(0);
  const x = box.x + box.width - barWidth / 2;
  const y = box.y + box.height - barWidth - 20;
  await page.mouse.move(x, y);
  await page.mouse.down();
  return { x, y, endY: box.y + box.height / 4 };
}

describe('串流中拖捲軸 thumb（#4292）', () => {
  test(`拖 ${String(STEPS)} 步、每步停 ${String(PAUSE_MS)}ms：按住期間捲動範圍不變，拖曳不卡住`, async () => {
    const page = await streaming();
    const { x, y, endY } = await pressThumb(page);
    const start = await top(page);
    const held = await height(page);
    const tops: number[] = [];
    const heights: number[] = [];
    for (let i = 1; i <= STEPS; i += 1) {
      await page.mouse.move(x, y + ((endY - y) * i) / STEPS);
      await page.waitForTimeout(PAUSE_MS);
      tops.push(await top(page));
      heights.push(await height(page));
    }
    await page.mouse.up();
    const trace = `起點 ${String(start)}，每步之後 ${tops.join(',')}；範圍 ${String(held)}，每步之後 ${heights.join(',')}`;

    expect
      .soft(
        heights.filter((at) => at !== held),
        `機制層：${trace}`,
      )
      .toEqual([]);

    // 按下前範圍剛變過時 Chrome 仍可能丟掉一步，丟了下一步就要接上。
    const moved = tops.map((at, i) => at < (i === 0 ? start : tops[i - 1]!));
    const stuck = moved.filter((ok, i) => !ok && (i === STEPS - 1 || !moved[i + 1])).length;
    expect.soft(stuck, `使用者層：${trace}`).toBe(0);

    await expect.poll(() => height(page), { timeout: 5_000 }).toBeGreaterThan(held);
  });

  test('拖到對話區外才放開：放開後內容照常長高，位置留在拖到的地方', async () => {
    const page = await streaming();
    const { x, y, endY } = await pressThumb(page);
    for (let i = 1; i <= 2; i += 1) {
      await page.mouse.move(x, y + ((endY - y) * i) / STEPS);
      await page.waitForTimeout(PAUSE_MS);
    }
    const box = (await page.locator(VIEWPORT).boundingBox())!;
    await page.mouse.move(box.x - 40, endY);
    await page.mouse.up();
    await page.waitForTimeout(PAUSE_MS);
    const at = await top(page);
    const before = await height(page);
    await page.waitForTimeout(1500);
    expect(await height(page)).toBeGreaterThan(before);
    expect(await top(page)).toBe(at);
  });

  test('按住 thumb 不動再放開：仍然貼底', async () => {
    const page = await streaming();
    await pressThumb(page);
    await page.waitForTimeout(1000);
    await page.mouse.up();
    const before = await height(page);
    await page.waitForTimeout(1500);
    expect(await height(page)).toBeGreaterThan(before);
    await expect.poll(() => distanceFromBottom(page), { timeout: 10_000 }).toBeLessThan(10);
  });

  /** 往上捲 500px，再按住 thumb 正中往下拖；`part` 是拖到底所需距離的幾倍。回傳按住時離底多遠。 */
  async function scrollUpThenDragDown(page: Page, part: number): Promise<number> {
    const box = (await page.locator(VIEWPORT).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -500);
    await expect.poll(() => distanceFromBottom(page)).toBeGreaterThan(400);
    await page.waitForTimeout(500);
    const { x, y, toEnd } = await page.locator(VIEWPORT).evaluate((node) => {
      const el = node as HTMLElement;
      const rect = el.getBoundingClientRect();
      const scale = rect.height / el.scrollHeight;
      return {
        x: rect.right - (el.offsetWidth - el.clientWidth) / 2,
        y: rect.top + (el.scrollTop + el.clientHeight / 2) * scale,
        toEnd: (el.scrollHeight - el.clientHeight - el.scrollTop) * scale,
      };
    });
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let i = 1; i <= 20; i += 1) {
      await page.mouse.move(x, y + (toEnd * part * i) / 20);
      await page.waitForTimeout(15);
    }
    await page.waitForTimeout(100);
    return distanceFromBottom(page);
  }

  test('往上捲之後拖回底部再放開：重新貼底', async () => {
    const page = await streaming({ tokenDelayMs: 30, until: 10 });
    expect(await scrollUpThenDragDown(page, 1.5)).toBeLessThan(1);
    await page.mouse.up();
    const before = await height(page);
    await page.waitForTimeout(1500);
    expect(await height(page)).toBeGreaterThan(before);
    await expect.poll(() => distanceFromBottom(page), { timeout: 2_000 }).toBeLessThan(10);
  });

  test('往下拖但沒到底就放開：停在放開的地方', async () => {
    const page = await streaming({ tokenDelayMs: 30, until: 10 });
    expect(await scrollUpThenDragDown(page, 0.6)).toBeGreaterThan(50);
    const at = await top(page);
    await page.mouse.up();
    const before = await height(page);
    await page.waitForTimeout(1500);
    expect(await height(page)).toBeGreaterThan(before);
    expect(await top(page)).toBe(at);
  });
});
