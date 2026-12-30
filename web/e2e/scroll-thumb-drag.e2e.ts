import type { Browser, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';

import { launchWithClassicScrollbars } from './classic-scrollbar';
import { closePages } from './close-pages';
import { startE2eServe, type E2eServe, type ScriptTurn } from './serve';

let browser: Browser;
let serve: E2eServe | undefined;

beforeAll(async () => {
  browser = await launchWithClassicScrollbars();
});

afterAll(async () => {
  await browser.close();
});

afterEach(async () => {
  await closePages(browser);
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

function expectIdle(page: Page): Promise<void> {
  return expect
    .poll(() => page.getByRole('main').getByRole('status').textContent(), { timeout: 30_000 })
    .toBe('就緒');
}

async function open(turns: readonly ScriptTurn[], hasTouch = false): Promise<Page> {
  serve = await startE2eServe(turns);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, hasTouch });
  await serve.signIn(page);
  await page.goto(serve.url);
  return page;
}

async function streaming({ tokenDelayMs = 4, until = 30 } = {}): Promise<Page> {
  const page = await open([
    { content: paragraphs('舊訊息', 40) },
    { content: paragraphs('串流', 600), tokenDelayMs },
  ]);
  await send(page, '先說一段');
  await page.getByText('舊訊息 第 39 段。').first().waitFor();
  await expectIdle(page);
  await send(page, '再說一段長的');
  await page
    .getByText(`串流 第 ${String(until)} 段。`)
    .first()
    .waitFor();
  await expect.poll(() => distanceFromBottom(page), { timeout: 10_000 }).toBeLessThan(10);
  return page;
}

async function steering(lines: number): Promise<Page> {
  const page = await open([
    { content: paragraphs('舊訊息', 40) },
    { content: paragraphs('串流', 900), tokenDelayMs: 15 },
    { content: '好。' },
  ]);
  await send(page, '先說一段');
  await page.getByText('舊訊息 第 39 段。').first().waitFor();
  await expectIdle(page);
  await send(page, '再說一段長的');
  await page.getByText('串流 第 10 段。').first().waitFor();
  await page
    .getByRole('textbox', { name: '要說的話' })
    .fill(Array.from({ length: lines }, (_, i) => `插話 第 ${String(i)} 行`).join('\n'));
  await page.keyboard.press('ControlOrMeta+Enter');
  await page
    .getByText(/插話 第 0 行/)
    .first()
    .waitFor();
  await page.waitForTimeout(700);
  return page;
}

/** 離底讓出一段：Windows、Linux 的捲軸底下有一顆箭頭鈕。 */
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

function thumbAt(page: Page): Promise<{ x: number; y: number; toEnd: number }> {
  return page.locator(VIEWPORT).evaluate((node) => {
    const el = node as HTMLElement;
    const rect = el.getBoundingClientRect();
    const scale = rect.height / el.scrollHeight;
    return {
      x: rect.right - (el.offsetWidth - el.clientWidth) / 2,
      y: rect.top + (el.scrollTop + el.clientHeight / 2) * scale,
      toEnd: (el.scrollHeight - el.clientHeight - el.scrollTop) * scale,
    };
  });
}

describe('串流中拖捲軸 thumb（#4292）', () => {
  test(`拖 ${String(STEPS)} 步、每步停 ${String(PAUSE_MS)}ms：每一步都捲`, async () => {
    const page = await streaming();
    const { x, y, endY } = await pressThumb(page);
    const start = await top(page);
    const range = await height(page);
    const tops: number[] = [];
    for (let i = 1; i <= STEPS; i += 1) {
      await page.mouse.move(x, y + ((endY - y) * i) / STEPS);
      await page.waitForTimeout(PAUSE_MS);
      tops.push(await top(page));
    }
    expect(await height(page), '拖的時候內容要一直長高').toBeGreaterThan(range);
    await page.mouse.up();
    const stuck = tops.filter((at, i) => at >= (i === 0 ? start : tops[i - 1]!));
    expect(stuck, `起點 ${String(start)}，每步之後 ${tops.join(',')}`).toEqual([]);
  });

  test('串流的那一則在上面時往上拖：每一步都離底更遠', async () => {
    const page = await steering(45);
    const thumb = await thumbAt(page);
    await page.mouse.move(thumb.x, thumb.y);
    await page.mouse.down();
    // 上面長高時瀏覽器會把 `scrollTop` 加上去保住位置，所以看離底多遠。
    const distances = [await distanceFromBottom(page)];
    for (let i = 1; i <= STEPS; i += 1) {
      await page.mouse.move(thumb.x, thumb.y - 12 * i);
      await page.waitForTimeout(PAUSE_MS);
      distances.push(await distanceFromBottom(page));
    }
    await page.mouse.up();
    const stuck = distances.slice(1).filter((at, i) => at <= distances[i]! + 1);
    expect(stuck, distances.join(',')).toEqual([]);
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

  async function scrollUpThenDragDown(page: Page, ratioToEnd: number): Promise<number> {
    const box = (await page.locator(VIEWPORT).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -500);
    await expect.poll(() => distanceFromBottom(page)).toBeGreaterThan(400);
    await page.waitForTimeout(500);
    const { x, y, toEnd } = await thumbAt(page);
    await page.mouse.move(x, y);
    await page.mouse.down();
    for (let i = 1; i <= 20; i += 1) {
      await page.mouse.move(x, y + (toEnd * ratioToEnd * i) / 20);
      await page.waitForTimeout(15);
    }
    await page.waitForTimeout(100);
    return distanceFromBottom(page);
  }

  test('往上捲之後拖回底部再放開：重新貼底', async () => {
    const page = await streaming({ tokenDelayMs: 30, until: 10 });
    await scrollUpThenDragDown(page, 1.5);
    await expect.poll(() => distanceFromBottom(page), { timeout: 2_000 }).toBeLessThan(1);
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

  test('在對話裡開過右鍵選單之後拖 thumb：每一步都捲', async () => {
    const page = await streaming();
    await page.waitForTimeout(300);
    const box = (await page.locator(VIEWPORT).boundingBox())!;
    const { x } = await thumbAt(page);
    const y = box.y + box.height - 30;
    const session = await page.context().newCDPSession(page);
    const mouse = (
      type: 'mousePressed' | 'mouseMoved' | 'mouseReleased',
      at: readonly [number, number],
      button: 'left' | 'right' | 'none',
      buttons: number,
    ) =>
      session.send('Input.dispatchMouseEvent', {
        type,
        x: at[0],
        y: at[1],
        button,
        buttons,
        clickCount: 1,
      });
    // 選單開著時放開右鍵，事件給了選單，頁面收不到 `pointerup`：這裡不送放開。
    await mouse('mousePressed', [x - 300, box.y + 100], 'right', 2);
    await mouse('mouseMoved', [x, y], 'none', 0);
    await mouse('mousePressed', [x, y], 'left', 1);
    const tops = [await top(page)];
    for (let i = 1; i <= STEPS; i += 1) {
      await mouse('mouseMoved', [x, y - 40 * i], 'left', 1);
      await page.waitForTimeout(PAUSE_MS);
      tops.push(await top(page));
    }
    await mouse('mouseReleased', [x, y - 40 * STEPS], 'left', 0);
    const stuck = tops.slice(1).filter((at, i) => at >= tops[i]!);
    expect(stuck, `起點與每步之後 ${tops.join(',')}`).toEqual([]);
  });
});

describe('按住 thumb 時版面變了（#4292）', () => {
  /** 按住 thumb 時不能用 Playwright 的點擊：它會移動滑鼠再放開主鍵。所以從 DOM 按鈕。 */
  const clickInPage = (page: Page, name: string): Promise<void> =>
    page.evaluate((wanted) => {
      const button = [...document.querySelectorAll('button')].findLast((each) =>
        (each.getAttribute('aria-label') ?? each.textContent).includes(wanted),
      );
      if (!button) throw new Error(`畫面上沒有「${wanted}」`);
      button.click();
    }, name);

  const offsetOf = (page: Page, text: string): Promise<number> =>
    page
      .getByText(text, { exact: true })
      .first()
      .evaluate((node, viewport) => {
        const from = document.querySelector(viewport)!.getBoundingClientRect().top;
        return Math.round(node.getBoundingClientRect().top - from);
      }, VIEWPORT);

  async function scrollToDistance(page: Page, distance: number): Promise<void> {
    await page.locator(VIEWPORT).evaluate((el, away) => {
      el.scrollTop = el.scrollHeight - el.clientHeight - away;
    }, distance);
    await page.waitForTimeout(300);
  }

  async function press(page: Page): Promise<{ x: number; y: number; toEnd: number }> {
    const thumb = await thumbAt(page);
    await page.mouse.move(thumb.x, thumb.y);
    await page.mouse.down();
    await page.waitForTimeout(100);
    return thumb;
  }

  async function talk(page: Page, rounds: number): Promise<void> {
    for (let i = 0; i < rounds; i += 1) {
      await send(page, `第 ${String(i)} 問`);
      await page
        .getByText(`答${String(i)} 第 0 段。`)
        .first()
        .waitFor();
      await expectIdle(page);
    }
  }

  const answers = (count: number, length: number): ScriptTurn[] =>
    Array.from({ length: count }, (_, i) => ({ content: paragraphs(`答${String(i)}`, length) }));

  test('接上更早一頁：讀到的位置不動，放開後也不動', async () => {
    const page = await open(answers(60, 3));
    await talk(page, 56);
    await page.reload();
    await page.getByText('答55 第 2 段。').first().waitFor();
    await page.waitForTimeout(500);
    await scrollToDistance(page, 1500);
    const text = '答50 第 0 段。';
    await press(page);
    const at = await offsetOf(page, text);
    const items = page.locator(`${VIEWPORT} [data-message-id]`);
    const before = await items.count();
    await clickInPage(page, '載入更早的對話');
    await expect.poll(() => items.count(), { timeout: 10_000 }).toBeGreaterThan(before);
    await page.waitForTimeout(300);
    expect.soft(await offsetOf(page, text), '按住時').toBe(at);
    await page.mouse.up();
    await page.waitForTimeout(500);
    expect.soft(await offsetOf(page, text), '放開後').toBe(at);
  });

  test('上面的工具段展開：讀到的位置不動，放開後也不動', async () => {
    const ls = { name: 'ls', args: { path: '/' } };
    const page = await open([
      { content: '看一下。', toolCalls: [ls, ls] },
      { content: paragraphs('答0', 3) },
      { content: paragraphs('答1', 40) },
    ]);
    await talk(page, 2);
    await page.reload();
    await page.getByText('答1 第 39 段。').first().waitFor();
    await page.waitForTimeout(500);
    await scrollToDistance(page, 40);
    const text = '答1 第 38 段。';
    await press(page);
    const at = await offsetOf(page, text);
    await clickInPage(page, '列出了');
    await page
      .getByRole('button', { name: /列出了/, expanded: true })
      .first()
      .waitFor({ state: 'attached' });
    await page.waitForTimeout(300);
    expect.soft(await offsetOf(page, text), '按住時').toBe(at);
    await page.mouse.up();
    await page.waitForTimeout(500);
    expect.soft(await offsetOf(page, text), '放開後').toBe(at);
  });

  test('按住時才接上的那一輪，從觀測分頁定位：捲得到，放開後留在那裡', async () => {
    const page = await open(answers(4, 14));
    await talk(page, 3);
    await clickInPage(page, '打開右側欄');
    await clickInPage(page, '觀測');
    // 最新一輪在最上面展開，更早的收成一列。
    const traced = page.locator(
      '[data-testid="trace-turn"][data-latest] [data-testid="trace-row"]',
    );
    await traced.last().waitFor();
    const groups = page.getByTestId('trace-turn');
    const rounds = await groups.count();
    await page.getByRole('textbox', { name: '要說的話' }).fill('第 3 問');
    await press(page);
    await clickInPage(page, '送出');
    await page.getByText('答3 第 13 段。').first().waitFor({ state: 'attached' });
    await expectIdle(page);
    await expect.poll(() => groups.count()).toBeGreaterThan(rounds);
    // 最後一列是回覆：定位鈕在展開區，收著就先打開。滑鼠還按著，所以都用 DOM 的 click。
    const last = traced.last();
    await last.evaluate((row) => row.querySelector('button')!.click());
    const go = () =>
      last.getByTestId('trace-locate').evaluate((button) => (button as HTMLElement).click());
    await go();
    await page.waitForTimeout(700);
    const held = await top(page);
    await page.mouse.up();
    await page.waitForTimeout(500);
    const released = await top(page);
    await go();
    await page.waitForTimeout(700);
    const right = await top(page);
    // 新的一則出現時從下面 8px 滑上來（`motion-rise-in`），定位量到的可能是滑到一半的位置。
    expect.soft(Math.abs(held - right), '按住時').toBeLessThan(10);
    expect.soft(Math.abs(released - right), '放開後').toBeLessThan(10);
  });

  test('接上新的一則之後拖到底：放開時重新貼底', async () => {
    const page = await open([
      { content: paragraphs('答0', 40) },
      { content: paragraphs('答1', 200), tokenDelayMs: 15 },
    ]);
    await talk(page, 1);
    await scrollToDistance(page, 500);
    await page.getByRole('textbox', { name: '要說的話' }).fill('再說');
    const { x, y, toEnd } = await press(page);
    await clickInPage(page, '送出');
    await page.getByText('答1 第 3 段。').first().waitFor({ state: 'attached' });
    for (let i = 1; i <= 10; i += 1) {
      await page.mouse.move(x, y + (toEnd * 1.5 * i) / 10);
      await page.waitForTimeout(30);
    }
    const before = await height(page);
    await page.mouse.up();
    await page.waitForTimeout(1500);
    expect(await height(page)).toBeGreaterThan(before);
    await expect.poll(() => distanceFromBottom(page), { timeout: 2_000 }).toBeLessThan(10);
  });

  test('往下拖過正在長的那一則：按住與放開都停在讀到的那一行', async () => {
    const page = await steering(90);
    await page.locator(VIEWPORT).evaluate((el) => {
      const steer = [...el.querySelectorAll('[data-message-id]')].at(-1)!;
      el.scrollTop += steer.getBoundingClientRect().top - el.getBoundingClientRect().top - 250;
    });
    await page.waitForTimeout(400);
    const { x, y } = await press(page);
    const down = await page
      .locator(VIEWPORT)
      .evaluate((el) => (700 * el.clientHeight) / el.scrollHeight);
    for (let i = 1; i <= 10; i += 1) {
      await page.mouse.move(x, y + (down * i) / 10);
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(200);
    const steerTop = () =>
      page.locator(VIEWPORT).evaluate((el) => {
        const steer = [...el.querySelectorAll('[data-message-id]')].at(-1)!;
        return steer.getBoundingClientRect().top - el.getBoundingClientRect().top;
      });
    const at = await steerTop();
    expect(at, '拖進插話裡').toBeLessThan(0);
    const range = await height(page);
    await page.waitForTimeout(1500);
    expect(await height(page)).toBeGreaterThan(range);
    expect.soft(Math.abs((await steerTop()) - at), '按住時').toBeLessThanOrEqual(2);
    await page.mouse.up();
    await page.waitForTimeout(1000);
    expect.soft(Math.abs((await steerTop()) - at), '放開後').toBeLessThanOrEqual(2);
  });

  test('畫面上緣以上的部分長高：讀到的位置不動，也不變成貼底', async () => {
    const ls = { name: 'ls', args: { path: '/' } };
    const page = await open([
      { content: '看一下。', toolCalls: Array.from({ length: 30 }, () => ls) },
      { content: '完成。' },
    ]);
    await send(page, '看');
    await page.getByText('完成。', { exact: true }).first().waitFor();
    await expectIdle(page);
    await clickInPage(page, '列出了');
    await page.waitForTimeout(500);
    await scrollToDistance(page, 40);
    const read = async () => [await offsetOf(page, '完成。'), await distanceFromBottom(page)];
    const before = await read();
    const range = await height(page);
    await press(page);
    await page.locator(VIEWPORT).evaluate((el) => {
      const closed = el.querySelectorAll<HTMLElement>('button[aria-expanded="false"]');
      for (const row of [...closed].slice(0, 3)) row.click();
    });
    await page.waitForTimeout(500);
    expect(await height(page)).toBeGreaterThan(range);
    expect.soft(await read(), '按住時').toEqual(before);
    await page.mouse.up();
    await page.waitForTimeout(500);
    expect.soft(await read(), '放開後').toEqual(before);
  });
});

async function expectReleased(page: Page): Promise<void> {
  const parked = await page.locator(VIEWPORT).evaluate((el) => {
    el.scrollTop = (el.scrollHeight - el.clientHeight) / 2;
    return el.scrollTop;
  });
  await page.waitForTimeout(300);
  await page.mouse.move(500, 200);
  await page.mouse.move(520, 350);
  await page.waitForTimeout(200);
  expect(await top(page), '放開後移動滑鼠').toBe(parked);
  const { x, y } = await thumbAt(page);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y - 30, { steps: 3 });
  await page.waitForTimeout(200);
  await page.mouse.up();
  expect(await top(page), '再拖一次').toBeLessThan(parked - 50);
}

describe('按住 thumb 時畫面變了（#4292）', () => {
  test('縮小視窗：照新的尺寸接著捲，放開不殘留', async () => {
    const page = await streaming({ tokenDelayMs: 15 });
    const { x, y } = await pressThumb(page);
    await page.mouse.move(x, y - 40, { steps: 4 });
    await page.setViewportSize({ width: 900, height: 600 });
    await page.waitForTimeout(500);
    const resized = await top(page);
    const box = (await page.locator(VIEWPORT).boundingBox())!;
    await page.mouse.move(x, box.y + box.height / 3, { steps: 4 });
    await page.waitForTimeout(200);
    expect(await top(page), '縮小後接著拖').toBeLessThan(resized);
    await page.mouse.up();
    await expectReleased(page);
  });

  test('切到別的對話再放開：不殘留', async () => {
    const page = await streaming({ tokenDelayMs: 15 });
    const { x, y } = await pressThumb(page);
    await page.mouse.move(x, y - 40, { steps: 4 });
    const click = (name: string) =>
      page.evaluate((wanted) => {
        const found = [...document.querySelectorAll<HTMLElement>('a, button')].find((each) =>
          (each.getAttribute('aria-label') ?? each.textContent).trim().startsWith(wanted),
        );
        if (!found) throw new Error(`畫面上沒有「${wanted}」`);
        found.click();
      }, name);
    await click('新對話');
    await page.locator('[data-slot="conversation-empty"]').waitFor();
    await page.mouse.move(x, y - 80, { steps: 4 });
    await page.mouse.up();
    await click('先說一段');
    await page.getByText('串流 第 30 段。').first().waitFor();
    await page.waitForTimeout(500);
    await expectReleased(page);
  });

  test('拖到視窗外：照樣捲，在外面放開不殘留', async () => {
    const page = await streaming({ tokenDelayMs: 15 });
    const { x, y } = await pressThumb(page);
    await page.mouse.move(x, y - 40, { steps: 4 });
    const inside = await top(page);
    await page.mouse.move(1400, y - 160, { steps: 4 });
    await page.waitForTimeout(200);
    expect(await top(page), '指標在視窗外').toBeLessThan(inside);
    await page.mouse.up();
    await expectReleased(page);
  });
});

describe('把手蓋在原生捲軸上（#4292）', () => {
  async function settled(hasTouch = false): Promise<Page> {
    const page = await open([{ content: paragraphs('答', 150) }], hasTouch);
    await send(page, '說');
    await page.getByText('答 第 149 段。').first().waitFor();
    await expectIdle(page);
    await page.waitForTimeout(500);
    return page;
  }
  const scrollTo = async (page: Page, to: number): Promise<void> => {
    await page.locator(VIEWPORT).evaluate((el, at) => {
      el.scrollTop = at;
    }, to);
    await page.waitForTimeout(300);
  };

  /** 取最長的一段紅色：箭頭鈕也是同一色。 */
  async function paintedThumb(page: Page): Promise<{ top: number; bottom: number }> {
    const box = (await page.locator(VIEWPORT).boundingBox())!;
    const clip = { x: box.x + box.width - 12, y: box.y, width: 12, height: box.height };
    const shot = (await page.screenshot({ clip })).toString('base64');
    return page.evaluate(async (png) => {
      const image = new Image();
      image.src = `data:image/png;base64,${png}`;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0);
      const { data } = context.getImageData(0, 0, image.width, image.height);
      let best = { top: 0, bottom: 0 };
      let from: number | undefined;
      for (let y = 0; y <= image.height; y += 1) {
        let red = false;
        for (let x = 0; x < image.width && y < image.height; x += 1) {
          const at = (y * image.width + x) * 4;
          if (data[at]! - Math.max(data[at + 1]!, data[at + 2]!) > 60) red = true;
        }
        if (red) from ??= y;
        else if (from !== undefined) {
          if (y - from > best.bottom - best.top) best = { top: from, bottom: y };
          from = undefined;
        }
      }
      return best;
    }, shot);
  }

  test('把手蓋住畫出來的 thumb：頂、中間、底都對得上', async () => {
    const page = await settled();
    await page.addStyleTag({
      content: `${VIEWPORT} { scrollbar-color: #f00 transparent !important; }`,
    });
    const end = await page.locator(VIEWPORT).evaluate((el) => el.scrollHeight - el.clientHeight);
    for (const at of [0, end / 2, end]) {
      await scrollTo(page, at);
      const painted = await paintedThumb(page);
      const grip = await page.evaluate((viewport) => {
        const from = document.querySelector(viewport)!.getBoundingClientRect().top;
        const box = document
          .querySelector('[data-slot="scroll-thumb-grip"]')!
          .getBoundingClientRect();
        return { top: box.top - from, bottom: box.bottom - from };
      }, VIEWPORT);
      const trace = `捲到 ${String(at)}：畫 ${JSON.stringify(painted)}，把手 ${JSON.stringify(grip)}`;
      expect(painted.bottom - painted.top, trace).toBeGreaterThan(10);
      // mac 的 thumb 畫的比拿得到的每邊少 3px。
      expect(Math.abs(grip.top - painted.top), trace).toBeLessThan(4.5);
      expect(Math.abs(grip.bottom - painted.bottom), trace).toBeLessThan(4.5);
    }
  });

  test('軌道是原生的：點一下翻一頁，按住連續翻到指標', async () => {
    const page = await settled();
    await scrollTo(page, 0);
    const box = (await page.locator(VIEWPORT).boundingBox())!;
    const { x } = await thumbAt(page);
    await page.mouse.move(x, box.y + box.height * 0.6);
    await page.mouse.down();
    await page.waitForTimeout(60);
    await page.mouse.up();
    await page.waitForTimeout(500);
    const once = await top(page);
    expect(once).toBeGreaterThan(box.height * 0.7);
    expect(once).toBeLessThan(box.height);
    await page.mouse.down();
    await page.waitForTimeout(3000);
    await page.mouse.up();
    expect(await top(page)).toBeGreaterThan(once * 3);
  });

  test('在 thumb 上按 Shift 滾輪：對話不動', async () => {
    const page = await settled();
    await scrollTo(page, 2000);
    const { x, y } = await thumbAt(page);
    await page.mouse.move(x, y);
    await page.keyboard.down('Shift');
    await page.mouse.wheel(0, 120);
    await page.keyboard.up('Shift');
    await page.waitForTimeout(500);
    expect(await top(page)).toBe(2000);
  });

  /**
   * 這裡只能守「滾輪交給瀏覽器捲」：CDP 送的滾輪是精確像素，Chrome 本來就不做動畫，軌道上也是一格就到。
   * 真的滾輪的平滑動畫要 X11 輸入才看得到。
   */
  test('在 thumb 上滾一般滾輪：不攔下，交給瀏覽器捲', async () => {
    const page = await settled();
    await scrollTo(page, 2000);
    const { x, y } = await thumbAt(page);
    await page.evaluate(() => {
      document
        .querySelector('[data-slot="scroll-thumb-grip"]')!
        .addEventListener('wheel', (event) => {
          setTimeout(() => {
            document.body.dataset['prevented'] = String(event.defaultPrevented);
          });
        });
    });
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, 120);
    await expect.poll(() => top(page)).toBe(2120);
    expect(await page.evaluate(() => document.body.dataset['prevented'])).toBe('false');
  });

  test('在頂端往上滾 thumb：外層頁面不跟著捲', async () => {
    const page = await settled();
    await scrollTo(page, 0);
    // 嵌入版的宿主頁面捲得動；這裡讓整頁也捲得動。
    await page.addStyleTag({ content: 'html{overflow:auto!important}body{padding-bottom:2000px}' });
    await page.evaluate(() => window.scrollTo(0, 20));
    await page.waitForTimeout(300);
    const { x, y } = await thumbAt(page);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -60);
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => window.scrollY)).toBe(20);
  });

  test('串流貼底時在 thumb 上往上滾：停止貼底', async () => {
    const page = await streaming();
    const { x, y } = await thumbAt(page);
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, -300);
    await expect.poll(() => distanceFromBottom(page)).toBeGreaterThan(100);
    const at = await top(page);
    const range = await height(page);
    await page.waitForTimeout(1000);
    expect(await height(page)).toBeGreaterThan(range);
    expect(await top(page)).toBe(at);
  });

  test('觸控拖 thumb：照指標捲', async () => {
    const page = await settled(true);
    await scrollTo(page, 2000);
    const { x, y } = await thumbAt(page);
    const session = await page.context().newCDPSession(page);
    const touch = (type: 'touchStart' | 'touchMove', at: number) =>
      session.send('Input.dispatchTouchEvent', { type, touchPoints: [{ x, y: at }] });
    await touch('touchStart', y);
    for (let i = 1; i <= 10; i += 1) {
      await touch('touchMove', y + 4 * i);
      await page.waitForTimeout(16);
    }
    await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await page.waitForTimeout(500);
    const at = await top(page);
    expect(at).toBeGreaterThan(2250);
    expect(at).toBeLessThan(2500);
  });

  test('捲軸在左邊（RTL）：把手跟著到左邊，拖得動', async () => {
    const page = await settled();
    await page.locator(VIEWPORT).evaluate((el) => {
      el.parentElement!.dir = 'rtl';
    });
    await scrollTo(page, 2000);
    const { x, y } = await page.locator(VIEWPORT).evaluate((node) => {
      const el = node as HTMLElement;
      const box = el.getBoundingClientRect();
      const scale = box.height / el.scrollHeight;
      return {
        x: box.left + el.clientLeft / 2,
        y: box.top + (el.scrollTop + el.clientHeight / 2) * scale,
      };
    });
    expect(
      await page.evaluate(
        ([left, at]) =>
          document
            .elementFromPoint(left!, at!)
            ?.closest('[data-slot="scroll-thumb-grip"]')
            ?.getAttribute('data-slot'),
        [x, y],
      ),
    ).toBe('scroll-thumb-grip');
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 50, { steps: 5 });
    await page.waitForTimeout(200);
    await page.mouse.up();
    expect(await top(page)).toBeLessThan(1700);
  });

  test('把手只佔捲軸那一條，報讀看不到它', async () => {
    const page = await settled();
    const [grip, bar] = await page.evaluate((viewport) => {
      const el = document.querySelector<HTMLElement>(viewport)!;
      const box = document
        .querySelector('[data-slot="scroll-thumb-grip"]')!
        .getBoundingClientRect();
      const view = el.getBoundingClientRect();
      return [
        [box.left, box.right],
        [view.left + el.clientLeft + el.clientWidth, view.right],
      ];
    }, VIEWPORT);
    expect(grip).toEqual(bar);
    const session = await page.context().newCDPSession(page);
    const { nodes } = await session.send('Accessibility.getFullAXTree');
    const { root } = await session.send('DOM.getDocument');
    const { nodeId } = await session.send('DOM.querySelector', {
      nodeId: root.nodeId,
      selector: '[data-slot="scroll-thumb-grip"]',
    });
    const { node } = await session.send('DOM.describeNode', { nodeId });
    const seen = nodes.filter(
      (each) => !each.ignored && each.backendDOMNodeId === node.backendNodeId,
    );
    expect(seen).toEqual([]);
  });
});
