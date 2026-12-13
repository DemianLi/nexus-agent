import { chromium, type Browser, type Page } from 'playwright-core';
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

async function streaming(): Promise<Page> {
  serve = await startE2eServe([
    { content: paragraphs('舊訊息', 40) },
    { content: paragraphs('串流', 600), tokenDelayMs: 4 },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  await serve.signIn(page);
  await page.goto(serve.url);
  await send(page, '先說一段');
  await expect.poll(() => status(page), { timeout: 30_000 }).toBe('就緒');
  await send(page, '再說一段長的');
  await page.getByText('串流 第 30 段。').first().waitFor();
  await expect.poll(() => distanceFromBottom(page)).toBeLessThan(10);
  return page;
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByRole('textbox', { name: '要說的話' }).fill(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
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

async function expectStaysUp(page: Page): Promise<void> {
  await expect.poll(() => distanceFromBottom(page)).toBeGreaterThan(300);
  // 拖曳與聚焦帶出的 scroll 事件晚一兩格才到。
  await page.waitForTimeout(300);
  const at = await top(page);
  const before = await height(page);
  await page.waitForTimeout(1500);
  expect(await height(page)).toBeGreaterThan(before);
  expect(await top(page)).toBe(at);
}

// 診斷用（#4066），量完即撤。
type Probe = { wheel: number; scrolls: number[]; auto: number };

async function arm(page: Page): Promise<void> {
  await page.locator(VIEWPORT).evaluate((el) => {
    const w = window as unknown as { probe: Probe };
    w.probe = { wheel: 0, scrolls: [], auto: 0 };
    el.addEventListener('wheel', () => (w.probe.wheel += 1), { passive: true });
    el.addEventListener('scroll', () => w.probe.scrolls.push(Math.round(el.scrollTop)));
    new MutationObserver(() => {
      if (el.hasAttribute('data-autoscrolling')) w.probe.auto += 1;
    }).observe(el, { attributes: true, attributeFilter: ['data-autoscrolling'] });
  });
}

const reset = (page: Page): Promise<void> =>
  page.evaluate(() => {
    const p = (window as unknown as { probe: Probe }).probe;
    p.wheel = 0;
    p.scrolls.length = 0;
    p.auto = 0;
  });

const read = (page: Page): Promise<Probe> =>
  page.evaluate(() => (window as unknown as { probe: Probe }).probe);

async function measure(page: Page, label: string, delta: number): Promise<boolean> {
  const before = await top(page);
  await reset(page);
  const button = page.getByRole('button', { name: '捲到最新的訊息' });
  const started = Date.now();
  await page.mouse.wheel(0, delta);
  let active = false;
  while (!active && Date.now() - started < 8_000) {
    active = (await button.getAttribute('data-active')) === 'true';
    if (!active) await page.waitForTimeout(20);
  }
  const ms = Date.now() - started;
  await page.waitForTimeout(300);
  const p = await read(page);
  console.log(
    `PROBE ${label} active=${String(active)} ms=${String(ms)} wheel=${String(p.wheel)} frames=${String(p.scrolls.length)} before=${String(Math.round(before))} first=${String(p.scrolls[0])} auto=${String(p.auto)} dist=${String(await distanceFromBottom(page))} active300=${String(await button.getAttribute('data-active'))}`,
  );
  return active;
}

describe('probe 4066', () => {
  test('靜態：resize、hover、wheel、Enter', { timeout: 900_000 }, async () => {
    for (let round = 0; round < 30; round += 1) {
      serve = await startE2eServe([{ content: paragraphs('舊訊息', 40) }]);
      const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
      await serve.signIn(page);
      await page.goto(serve.url);
      await send(page, '說一段長的');
      await expect.poll(() => status(page), { timeout: 30_000 }).toBe('就緒');
      await arm(page);
      const button = page.getByRole('button', { name: '捲到最新的訊息' });
      for (const width of [375, 768, 1023, 1024, 1280]) {
        await page.setViewportSize({ width, height: 720 });
        await page.locator(VIEWPORT).hover();
        if (!(await measure(page, `static r${String(round)} w${String(width)}`, -2000))) break;
        await button.focus();
        await page.keyboard.press('Enter');
        await expect.poll(() => distanceFromBottom(page), { timeout: 10_000 }).toBeLessThan(10);
      }
      await page.context().close();
      await serve.close();
      serve = undefined;
    }
  });

  test('串流中 wheel', { timeout: 600_000 }, async () => {
    for (let round = 0; round < 8; round += 1) {
      const page = await streaming();
      await arm(page);
      await page.locator(VIEWPORT).hover();
      await measure(page, `streaming r${String(round)}`, -400);
      await page.context().close();
      await serve!.close();
      serve = undefined;
    }
  });
});
void shot;
void expectStaysUp;
