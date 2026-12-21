import { chromium, type Browser, type Locator, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';

import { startE2eServe, type E2eServe } from './serve';
import { shot } from './shot';

let browser: Browser;
let serve: E2eServe | undefined;

const DISABLE_FEATURES = '--disable-features=';

async function playwrightDisabledFeatures(): Promise<string> {
  // `Browser.getBrowserCommandLine` 要有 `--enable-automation` 才回。
  const probe = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--enable-automation'],
  });
  const session = await probe.newBrowserCDPSession();
  const { arguments: argv } = await session.send('Browser.getBrowserCommandLine');
  await probe.close();
  const found = argv.find((arg) => arg.startsWith(DISABLE_FEATURES));
  if (found === undefined) throw new Error(`Playwright 沒帶 ${DISABLE_FEATURES}`);
  return found;
}

beforeAll(async () => {
  const defaults = await playwrightDisabledFeatures();
  // 沒接滑鼠的 mac 用浮層捲軸，也要關掉。
  // Chrome 只認最後一個 `--disable-features`，所以併成一串換掉原本那個。
  browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    ignoreDefaultArgs: ['--hide-scrollbars', defaults],
    args: [`${defaults},OverlayScrollbar`],
  });
});

afterAll(async () => {
  await browser.close();
});

afterEach(async () => {
  for (const context of browser.contexts()) await context.close();
  await serve?.close();
  serve = undefined;
});

const paragraphs = (label: string, count: number): string =>
  Array.from({ length: count }, (_, i) => `${label} 第 ${String(i)} 段。`).join('\n\n');

const VIEWPORT = '[data-slot="message-scroller-viewport"]';

const SCROLL_SETTLE_TIMEOUT = { timeout: 10_000 };

interface Drag {
  deepest: number;
  rise: number;
  onThumb: boolean;
  thumb: () => { top: number; bottom: number };
}

async function streaming(): Promise<Page> {
  serve = await startE2eServe([
    { content: paragraphs('舊訊息', 40) },
    { content: paragraphs('串流', 600), tokenDelayMs: 4 },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await serve.signIn(page);
  await page.goto(serve.url);
  await send(page, '先說一段');
  await replied(page, '舊訊息 第 39 段。');
  await send(page, '再說一段長的');
  await page.getByText('串流 第 30 段。').first().waitFor();
  await expect.poll(() => distanceFromBottom(page), SCROLL_SETTLE_TIMEOUT).toBeLessThan(10);
  return page;
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByRole('textbox', { name: '要說的話' }).fill(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
}

// 送出後狀態字要一會兒才離開「就緒」：只等「就緒」會在回覆出現前就往下走（#4066）。
async function replied(page: Page, last: string): Promise<void> {
  await page.getByText(last).first().waitFor();
  await expect.poll(() => status(page), { timeout: 30_000 }).toBe('就緒');
}

function status(page: Page): Promise<string | null> {
  return page.getByRole('main').getByRole('status').textContent();
}

function distanceFromBottom(page: Page): Promise<number> {
  return page.locator(VIEWPORT).evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
}

const height = (page: Page): Promise<number> =>
  page.locator(VIEWPORT).evaluate((el) => el.scrollHeight);
const top = (page: Page): Promise<number> => page.locator(VIEWPORT).evaluate((el) => el.scrollTop);

async function activeWithDistance(page: Page, button: Locator): Promise<string> {
  const active = await button.getAttribute('data-active');
  return `${String(active)} dist=${String(await distanceFromBottom(page))}`;
}

function focusedLabel(page: Page): Promise<string> {
  return page.evaluate(
    () => document.activeElement?.getAttribute('aria-label') ?? document.activeElement!.tagName,
  );
}

// 負載下自動貼底跟不上時，貼底中的離底也會超過 300；鈕只在停止貼底後亮起，兩個一起看。
async function leftBottom(page: Page): Promise<{ active: string | null; far: boolean }> {
  const button = page.getByRole('button', { name: '捲到最新的訊息' });
  const dist = await distanceFromBottom(page);
  return { active: await button.getAttribute('data-active'), far: dist > 300 };
}

async function expectStaysUp(page: Page): Promise<void> {
  await expect
    .poll(() => leftBottom(page), SCROLL_SETTLE_TIMEOUT)
    .toEqual({ active: 'true', far: true });
  // 負載下使用者自己的捲動（滾輪、拖曳、聚焦）會比停止貼底晚落地：隔 300ms 讀兩次一樣才記。
  let at = await top(page);
  await expect
    .poll(async () => {
      await page.waitForTimeout(300);
      const now = await top(page);
      const still = now === at;
      at = now;
      return still;
    }, SCROLL_SETTLE_TIMEOUT)
    .toBe(true);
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

  test('按鍵', async () => {
    const page = await streaming();
    await page.locator(VIEWPORT).focus();
    await page.keyboard.press('PageUp');
    await expectStaysUp(page);
  });

  test('拖捲軸', async () => {
    const page = await streaming();
    const box = (await page.locator(VIEWPORT).boundingBox())!;
    const width = await page.locator(VIEWPORT).evaluate((el) => {
      const view = el as HTMLElement;
      const seen = window as unknown as Drag;
      seen.thumb = () => {
        const track = view.clientHeight;
        const thumb = (track * track) / view.scrollHeight;
        const top = (view.scrollTop / (view.scrollHeight - track)) * (track - thumb);
        return { top, bottom: top + thumb };
      };
      view.addEventListener('scroll', () => {
        seen.deepest = Math.max(seen.deepest, view.scrollTop);
        seen.rise = Math.max(seen.rise, seen.deepest - view.scrollTop);
      });
      window.addEventListener(
        'pointerdown',
        (event) => {
          const y = event.clientY - view.getBoundingClientRect().top;
          const { top, bottom } = seen.thumb();
          seen.onThumb = y >= top && y <= bottom;
        },
        { capture: true },
      );
      return view.offsetWidth - view.clientWidth;
    });
    expect(width).toBeGreaterThan(0);
    const x = box.x + box.width - width / 2;
    // 串流中 thumb 一直在動，按點取按下前一刻 thumb 的中心；負載下按下那一刻 thumb 已經移開、按到軌道，就放開重按。
    let onThumb = false;
    for (let i = 0; i < 5 && !onThumb; i += 1) {
      const center = await page.locator(VIEWPORT).evaluate((el) => {
        const seen = window as unknown as Drag;
        // 按下到拖曳的捲動事件到達之間，自動貼底還會往下捲：往上捲了多少從那之後最深的位置量。
        seen.deepest = el.scrollTop;
        seen.rise = 0;
        seen.onThumb = false;
        const { top, bottom } = seen.thumb();
        return (top + bottom) / 2;
      });
      await page.mouse.move(x, box.y + center);
      await page.mouse.down();
      onThumb = await page.evaluate(() => (window as unknown as Drag).onThumb);
      if (!onThumb) await page.mouse.up();
    }
    expect(onThumb, '按下時沒按在 thumb 上').toBe(true);
    await page.mouse.move(x, box.y + box.height / 4, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(1500);
    await shot(page, 'scroll-follow-dragged');
    const rise = await page.evaluate(() => (window as unknown as Drag).rise);
    expect(rise, '拖曳沒有讓對話往上捲').toBeGreaterThan(300);
    await expectStaysUp(page);
  });

  // Chrome 的尋找列自動化開不起來；它跟 `scrollIntoView` 一樣只發 scroll 事件，沒有滾輪、觸控、按鍵。
  test('頁內尋找（只有 scroll 事件的捲動）', async () => {
    const page = await streaming();
    await page
      .getByRole('region', { name: '對話訊息' })
      .getByText('舊訊息 第 3 段。')
      .evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await expectStaysUp(page);
  });

  test('Shift+Tab 把焦點帶到上面', async () => {
    const page = await streaming();
    await page.getByRole('textbox', { name: '要說的話' }).focus();
    for (let i = 0; i < 40; i += 1) {
      const { active, far } = await leftBottom(page);
      if (active === 'true' && far) break;
      await page.keyboard.press('Shift+Tab');
    }
    await expectStaysUp(page);
  });

  test('上面的內容變矮（瀏覽器的捲動錨定往上調）不算使用者往上捲', async () => {
    const page = await streaming();
    await page.locator(VIEWPORT).evaluate((el) => {
      const paragraphs = [...el.querySelectorAll<HTMLElement>('[data-message-id] p')];
      for (const p of paragraphs.slice(0, 20)) p.style.display = 'none';
      // 同一格裡下面也長高：錨定把位置往上調之後，離底不再是 0。
      const tail = document.createElement('div');
      tail.style.height = '200px';
      [...el.querySelectorAll('[data-message-id]')].at(-1)!.append(tail);
    });
    await page.waitForTimeout(1500);
    await expect.poll(() => distanceFromBottom(page), SCROLL_SETTLE_TIMEOUT).toBeLessThan(10);
  });

  test('按「捲到最新」之後重新貼底', async () => {
    const page = await streaming();
    await page.locator(VIEWPORT).evaluate((el) => (el.scrollTop -= 400));
    await expectStaysUp(page);
    await page.getByRole('button', { name: '捲到最新的訊息' }).click();
    await expect.poll(() => distanceFromBottom(page), SCROLL_SETTLE_TIMEOUT).toBeLessThan(10);
    const before = await height(page);
    await page.waitForTimeout(1500);
    expect(await height(page)).toBeGreaterThan(before);
    await expect.poll(() => distanceFromBottom(page), SCROLL_SETTLE_TIMEOUT).toBeLessThan(10);
  });
});

describe('捲到最新的訊息鈕（#3931）', () => {
  test('鍵盤按下焦點落在對話的捲動區；1024 以下 44px、1024 起 28px', async () => {
    serve = await startE2eServe([{ content: paragraphs('舊訊息', 40) }]);
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    await serve.signIn(page);
    await page.goto(serve.url);
    await send(page, '說一段長的');
    await replied(page, '舊訊息 第 39 段。');

    const button = page.getByRole('button', { name: '捲到最新的訊息' });
    const measured: Record<number, { size: number[]; focused: string | null }> = {};
    for (const width of [375, 768, 1023, 1024, 1280]) {
      await page.setViewportSize({ width, height: 720 });
      await page.locator(VIEWPORT).hover();
      await page.mouse.wheel(0, -2000);
      await expect
        .poll(() => activeWithDistance(page, button), SCROLL_SETTLE_TIMEOUT)
        .toMatch(/^true /);
      await button.focus();
      await shot(page, `scroll-button-${String(width)}`);
      const size = await button.evaluate((el) => [
        (el as HTMLElement).offsetWidth,
        (el as HTMLElement).offsetHeight,
      ]);
      await page.keyboard.press('Enter');
      await expect.poll(() => distanceFromBottom(page), SCROLL_SETTLE_TIMEOUT).toBeLessThan(10);
      await shot(page, `scroll-button-pressed-${String(width)}`);
      measured[width] = { size, focused: await focusedLabel(page) };
    }
    expect(measured).toEqual({
      375: { size: [44, 44], focused: '對話訊息' },
      768: { size: [44, 44], focused: '對話訊息' },
      1023: { size: [44, 44], focused: '對話訊息' },
      1024: { size: [28, 28], focused: '對話訊息' },
      1280: { size: [28, 28], focused: '對話訊息' },
    });
  });

  test('觸控點按捲到底，焦點落在對話的捲動區', async () => {
    serve = await startE2eServe([{ content: paragraphs('舊訊息', 40) }]);
    const context = await browser.newContext({
      viewport: { width: 375, height: 720 },
      hasTouch: true,
    });
    const page = await context.newPage();
    await serve.signIn(page);
    await page.goto(serve.url);
    await send(page, '說一段長的');
    await replied(page, '舊訊息 第 39 段。');

    const button = page.getByRole('button', { name: '捲到最新的訊息' });
    await page.locator(VIEWPORT).hover();
    await page.mouse.wheel(0, -2000);
    await expect
      .poll(() => activeWithDistance(page, button), SCROLL_SETTLE_TIMEOUT)
      .toMatch(/^true /);
    await button.tap();
    await expect.poll(() => distanceFromBottom(page), SCROLL_SETTLE_TIMEOUT).toBeLessThan(10);
    await shot(page, 'scroll-button-tapped');
    expect(await focusedLabel(page)).toBe('對話訊息');
  });
});
