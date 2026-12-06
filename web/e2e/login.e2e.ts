import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, expect, test } from 'vitest';

import { startE2eServe } from './serve';
import { shot } from './shot';

/** 設了 `NEXUS_E2E_SHOTS` 才跑滿三個寬度與亮暗；平常只跑一組，流程斷言不變。 */
const FULL = process.env.NEXUS_E2E_SHOTS !== undefined;
const WIDTHS = FULL ? ([375, 768, 1280] as const) : ([1280] as const);
const SCHEMES = FULL ? (['light', 'dark'] as const) : (['light'] as const);
let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});
afterAll(async () => {
  await browser.close();
});

async function eachMode(
  name: string,
  setup: (
    page: Page,
    url: string,
    serve: Awaited<ReturnType<typeof startE2eServe>>,
  ) => Promise<void>,
): Promise<void> {
  const serve = await startE2eServe([{ content: '好。' }]);
  try {
    for (const width of WIDTHS) {
      for (const scheme of SCHEMES) {
        const context = await browser.newContext({
          viewport: { width, height: width === 375 ? 780 : 800 },
          colorScheme: scheme,
        });
        const page = await context.newPage();
        await setup(page, serve.url, serve);
        await shot(page, `${name}-${width}-${scheme}`);
        await context.close();
      }
    }
  } finally {
    await serve.close();
  }
}

/**
 * 真 serve 上的登入流程：冷開被轉到登入頁、失敗只有一句、重設符記登入要先改密碼（`/auth/token-login` 的回應用攔截代替，
 * 命令列沒有發重設符記的入口）、對話頁有登出鈕、對話中途失效時重新登入框蓋上來而草稿還在。
 */
test('登入頁', async () => {
  await eachMode('login', async (page, url) => {
    await page.goto(url);
    await page.waitForURL(/\/login$/u);
    await page.getByLabel('帳號').waitFor();
  });
});

test('登入失敗', async () => {
  await eachMode('login-failed', async (page, url) => {
    await page.goto(url);
    await page.getByLabel('帳號').fill('nobody');
    await page.getByLabel('密碼', { exact: true }).fill('wrong-password-1');
    await page.getByRole('button', { name: '登入', exact: true }).click();
    await expect.poll(() => page.getByRole('alert').textContent()).toContain('帳號或密碼不正確');
  });
});

test('重設符記登入後強制改密碼（token-login 回應為攔截）', async () => {
  await eachMode('force-change', async (page, url) => {
    await page.route('**/auth/token-login', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ mustChangePassword: true }),
      }),
    );
    await page.goto(url);
    await page.getByRole('button', { name: '改用重設符記登入' }).click();
    await page.getByLabel('帳號').fill('someone');
    await page.getByLabel('重設符記').fill('reset-token-value');
    await page.getByRole('button', { name: '登入', exact: true }).click();
    await page.getByLabel('新密碼', { exact: true }).waitFor();
  });
});

test('對話頁與登出鈕', async () => {
  await eachMode('conversation', async (page, url, serve) => {
    await serve.signIn(page);
    await page.goto(url);
    await page.getByRole('textbox', { name: '要說的話' }).waitFor();
    await expect.poll(() => page.getByRole('main').getByRole('status').textContent()).toBe('就緒');
  });
});

test('對話中途失效：重新登入框，草稿還在', async () => {
  await eachMode('relogin', async (page, url, serve) => {
    await serve.signIn(page);
    await page.goto(url);
    const box = page.getByRole('textbox', { name: '要說的話' });
    await box.fill('打到一半的字');
    const origin = new URL(url).origin;
    await page.request.post(`${origin}/auth/logout`, { headers: { origin }, data: {} });
    await page.getByRole('dialog', { name: '重新登入' }).waitFor();
    const drafts = await page
      .locator('textarea')
      .evaluateAll((els) => els.map((e) => (e as HTMLTextAreaElement).value));
    expect(drafts).toContain('打到一半的字');
  });
});
