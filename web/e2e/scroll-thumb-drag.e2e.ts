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

async function streaming(): Promise<Page> {
  serve = await startE2eServe([
    { content: paragraphs('舊訊息', 40) },
    { content: paragraphs('串流', 600), tokenDelayMs: 4 },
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
  await page.getByText('串流 第 30 段。').first().waitFor();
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

    // 機制：按住時範圍一變，Chrome 就丟掉下一次移動（`use-thumb-drag-hold.ts` 檔頭）。
    expect
      .soft(
        heights.filter((at) => at !== held),
        `機制層：${trace}`,
      )
      .toEqual([]);

    // 使用者看得到的：停一下之後不會再也拖不動。按下前範圍剛變過時 Chrome 仍可能丟掉一步，丟了下一步就要接上。
    const moved = tops.map((at, i) => at < (i === 0 ? start : tops[i - 1]!));
    const stuck = moved.filter((ok, i) => !ok && (i === STEPS - 1 || !moved[i + 1])).length;
    expect.soft(stuck, `使用者層：${trace}`).toBe(0);

    await expect.poll(() => height(page), { timeout: 5_000 }).toBeGreaterThan(held);
  });

  // 按住時內容夾在當下的高度（`use-thumb-drag-hold.ts`），放開沒解開的話新內容就一直看不到。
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
});
