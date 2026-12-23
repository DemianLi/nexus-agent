import type { Browser, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';

import { launchWithClassicScrollbars } from './classic-scrollbar';
import { startE2eServe, SUBMIT_RECORD_ROW, type E2eServe, type ScriptTurn } from './serve';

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

function expectIdle(page: Page): Promise<void> {
  return expect
    .poll(() => page.getByRole('main').getByRole('status').textContent(), { timeout: 30_000 })
    .toBe('就緒');
}

async function open(turns: readonly ScriptTurn[], extraRows?: string): Promise<Page> {
  serve = await startE2eServe(turns, extraRows);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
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

/** thumb 現在的中心，與拖到底還要往下幾 px。 */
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

    // 內容長高和按下落在同一格畫面時，Chrome 仍會丟掉一步；丟了，下一步就要接上。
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
    const painted = await page
      .locator(`${VIEWPORT} [data-message-id]`)
      .last()
      .evaluate((item) => {
        const { left, bottom } = item.getBoundingClientRect();
        return Array.from({ length: 36 }, (_, i) => i + 1).filter((below) =>
          item.contains(document.elementFromPoint(left + 20, bottom + below)),
        );
      });
    expect(painted, '夾住的那一則不畫到下緣外').toEqual([]);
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

describe('按住 thumb 時版面變了（#4292）', () => {
  /** 按住 thumb 之後滑鼠不能再動，所以從 DOM 按鈕。 */
  const clickInPage = (page: Page, name: string): Promise<void> =>
    page.evaluate((wanted) => {
      const button = [...document.querySelectorAll('button')].findLast((each) =>
        (each.getAttribute('aria-label') ?? each.textContent).includes(wanted),
      );
      if (!button) throw new Error(`畫面上沒有「${wanted}」`);
      button.click();
    }, name);

  /** 這段字的上緣離對話區頂端多遠。 */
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
    const locate = page.getByRole('button', { name: /在對話裡定位/ });
    await locate.last().waitFor();
    const rounds = await locate.count();
    await page.getByRole('textbox', { name: '要說的話' }).fill('第 3 問');
    await press(page);
    await clickInPage(page, '送出');
    await page.getByText('答3 第 13 段。').first().waitFor({ state: 'attached' });
    await expectIdle(page);
    await expect.poll(() => locate.count()).toBeGreaterThan(rounds);
    const go = () => locate.last().evaluate((button) => (button as HTMLElement).click());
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

  test('夾住的核准卡換成結果：看得到換上的那一則，讀到的位置不動', async () => {
    const page = await open(
      [
        { content: paragraphs('答0', 40) },
        {
          content: paragraphs('答1', 6),
          toolCalls: [
            { name: 'submit_record', args: { file_path: '/v.csv', record: { 姓名: '阿明' } } },
          ],
        },
        { content: paragraphs('答2', 40), tokenDelayMs: 15 },
      ],
      SUBMIT_RECORD_ROW,
    );
    await talk(page, 1);
    await send(page, '登記');
    await page.getByRole('button', { name: '全部核准' }).waitFor();
    await page.waitForTimeout(500);
    await scrollToDistance(page, 200);
    await press(page);
    const at = await top(page);
    const range = await height(page);
    await clickInPage(page, '全部核准');
    await page.getByText('答2 第 5 段。').first().waitFor({ state: 'attached' });
    expect.soft(await top(page), '按住時').toBe(at);
    expect.soft(await height(page), '按住時的捲動範圍').toBeGreaterThanOrEqual(range);
    await page.mouse.up();
    await page.waitForTimeout(500);
    expect.soft(await top(page), '放開後').toBe(at);
  });

  test('接上新的一則之後往上拖：放開時停在拖到的地方，藏起來的那幾則放開才出現', async () => {
    const page = await open([
      { content: paragraphs('答0', 40) },
      { content: paragraphs('答1', 200), tokenDelayMs: 15 },
    ]);
    await talk(page, 1);
    await page.getByRole('textbox', { name: '要說的話' }).fill('再說');
    const { x, y } = await press(page);
    const range = await height(page);
    await clickInPage(page, '送出');
    await page.getByText('答1 第 3 段。').first().waitFor({ state: 'attached' });
    expect.soft(await page.getByText('答1 第 3 段。').first().isVisible(), '按住時').toBe(false);
    for (let i = 1; i <= 5; i += 1) {
      await page.mouse.move(x, y - 30 * i);
      await page.waitForTimeout(150);
    }
    expect.soft(await height(page), '按住時的捲動範圍').toBe(range);
    const at = await top(page);
    await page.mouse.up();
    await page.waitForTimeout(1500);
    expect(await height(page)).toBeGreaterThan(range);
    expect(await page.getByText('答1 第 3 段。').count()).toBe(1);
    expect(await page.getByText('答1 第 3 段。').isVisible()).toBe(true);
    expect(await top(page)).toBe(at);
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
});
