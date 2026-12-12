/**
 * 串流中使用者往上捲要停止貼底（#3943）：真的 serve（腳本模型逐字串流）、出貨網頁、本機 Chrome。
 * jsdom 沒有排版，量不到。
 */
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';

import { startE2eServe, type E2eServe } from './serve';
import { shot } from './shot';

let browser: Browser;
let serve: E2eServe | undefined;

beforeAll(async () => {
  // 留著捲軸，才拖得到。
  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    ignoreDefaultArgs: ['--hide-scrollbars'],
  });
});

afterAll(async () => {
  await browser.close();
});

afterEach(async () => {
  // 串流中的分頁不關會一直在背景畫。
  for (const context of browser.contexts()) await context.close();
  await serve?.close();
  serve = undefined;
});

const paragraphs = (label: string, count: number): string =>
  Array.from({ length: count }, (_, i) => `${label} 第 ${String(i)} 段。`).join('\n\n');

const VIEWPORT = '[data-slot="message-scroller-viewport"]';

/**
 * 兩輪歷史之後，第三輪長回覆逐字串流；回傳時串流中、對話區貼在底部。
 * 第二輪是短的一句：畫面外給報讀的那份副本是最後一則回覆，`window.find` 才不會先找到它。
 */
async function streaming(): Promise<Page> {
  serve = await startE2eServe([
    { content: paragraphs('舊訊息', 40) },
    { content: '好的。' },
    { content: paragraphs('串流', 600), tokenDelayMs: 4 },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await serve.signIn(page);
  await page.goto(serve.url);
  for (const text of ['先說一段', '好']) {
    await send(page, text);
    await expect.poll(() => status(page), { timeout: 30_000 }).toBe('就緒');
  }
  await send(page, '再說一段長的');
  await page.getByText('串流 第 30 段。').first().waitFor();
  await expect.poll(() => gap(page)).toBeLessThan(10);
  return page;
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByRole('textbox', { name: '要說的話' }).fill(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
}

function status(page: Page): Promise<string | null> {
  return page.getByRole('main').getByRole('status').textContent();
}

/** 離最底還有幾 px。 */
function gap(page: Page): Promise<number> {
  return page
    .locator(VIEWPORT)
    .evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
}

const height = (page: Page): Promise<number> =>
  page.locator(VIEWPORT).evaluate((el) => el.scrollHeight);
const top = (page: Page): Promise<number> =>
  page.locator(VIEWPORT).evaluate((el) => el.scrollTop);

/** 往上捲之後，回覆繼續長，捲動位置一步都不動。一步內容長高約 134px，所以要量位置，不能只量離底多遠。 */
async function expectStaysUp(page: Page): Promise<void> {
  await expect.poll(() => gap(page)).toBeGreaterThan(300);
  // 拖曳與聚焦帶出的 scroll 事件晚一兩格才到。
  await page.waitForTimeout(300);
  const at = await top(page);
  const before = await height(page);
  await page.waitForTimeout(1500);
  expect(await height(page)).toBeGreaterThan(before);
  expect(await top(page)).toBe(at);
}

describe('串流中往上捲停止貼底', () => {
  test('滾輪', async () => {
    const page = await streaming();
    await page.locator(VIEWPORT).hover();
    await page.mouse.wheel(0, -400);
    await expectStaysUp(page);
  });

  test('拖捲軸', async () => {
    const page = await streaming();
    const box = (await page.locator(VIEWPORT).boundingBox())!;
    const x = box.x + box.width - 4;
    await page.mouse.move(x, box.y + box.height - 8);
    await page.mouse.down();
    await page.mouse.move(x, box.y + box.height / 2, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(1500);
    await shot(page, 'scroll-follow-dragged');
    await expectStaysUp(page);
  });

  // Chrome 的尋找列自動化開不起來；它跟 `scrollIntoView` 一樣只發 scroll 事件，沒有滾輪、觸控、按鍵。
  test('頁內尋找（只有 scroll 事件的捲動）', async () => {
    const page = await streaming();
    await page.getByRole('region', { name: '對話訊息' }).getByText('舊訊息 第 3 段。').evaluate((el) =>
      el.scrollIntoView({ block: 'center' }),
    );
    await expectStaysUp(page);
  });

  test('Shift+Tab 把焦點帶到上面', async () => {
    const page = await streaming();
    await page.getByRole('textbox', { name: '要說的話' }).focus();
    // 一直往回跳，直到焦點把畫面帶到第一則回覆那裡。
    for (let i = 0; i < 40 && (await gap(page)) <= 300; i += 1) {
      await page.keyboard.press('Shift+Tab');
    }
    await expectStaysUp(page);
  });

  test('上面的內容變矮（瀏覽器的捲動錨定往上調）不算使用者往上捲', async () => {
    const page = await streaming();
    await page.locator(VIEWPORT).evaluate((el) => {
      // 第一則回覆在畫面上方、看不到的地方。
      const paragraphs = [...el.querySelectorAll<HTMLElement>('[data-message-id] p')];
      for (const p of paragraphs.slice(0, 20)) p.style.display = 'none';
      // 同一格裡下面也長高：錨定把位置往上調之後，離底不再是 0。
      const tail = document.createElement('div');
      tail.style.height = '200px';
      [...el.querySelectorAll('[data-message-id]')].at(-1)!.append(tail);
    });
    await page.waitForTimeout(1500);
    // 回覆一次長高一段，取樣可能落在還沒捲到底的那一格，所以 poll；真的脫離貼底時差距只會越來越大。
    await expect.poll(() => gap(page)).toBeLessThan(10);
  });

  test('捲回底部之後重新貼底', async () => {
    const page = await streaming();
    await page.locator(VIEWPORT).evaluate((el) => (el.scrollTop -= 400));
    await expectStaysUp(page);
    await page.getByRole('button', { name: '捲到最新的訊息' }).click();
    await expect.poll(() => gap(page)).toBeLessThan(10);
    const before = await height(page);
    await page.waitForTimeout(1500);
    expect(await height(page)).toBeGreaterThan(before);
    await expect.poll(() => gap(page)).toBeLessThan(10);
  });
});
