import { chromium, type Browser, type Page, type WebSocketRoute } from 'playwright-core';
import { afterAll, beforeAll, expect, test } from 'vitest';

import { closePages } from './close-pages';
import { E2E_ACCOUNT, E2E_OTHER_ACCOUNT, startE2eServe, type E2eAccounts } from './serve';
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
    snap: (name: string) => Promise<void>,
  ) => Promise<void>,
  accounts?: E2eAccounts,
): Promise<void> {
  const serve = await startE2eServe([{ content: '好。' }], '', undefined, accounts);
  try {
    for (const width of WIDTHS) {
      for (const scheme of SCHEMES) {
        const context = await browser.newContext({
          viewport: { width, height: width === 375 ? 780 : 800 },
          colorScheme: scheme,
        });
        const page = await context.newPage();
        await setup(page, serve.url, serve, (extra) => shot(page, `${extra}-${width}-${scheme}`));
        await shot(page, `${name}-${width}-${scheme}`);
        await closePages(browser);
      }
    }
  } finally {
    await closePages(browser);
    await serve.close();
  }
}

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

test('登入頁可以改用重設符記登入：鍵盤 Tab 到切換鈕、Enter 切過去', async () => {
  await eachMode('token-login', async (page, url) => {
    await page.goto(url);
    await page.getByLabel('帳號').waitFor();
    for (let i = 0; i < 3; i += 1) await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement?.textContent)).toBe('改用重設符記登入');
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { name: '用重設符記登入' }).waitFor();
    expect(await page.evaluate(() => document.activeElement?.getAttribute('autocomplete'))).toBe(
      'username',
    );
    await page.getByLabel('重設符記').waitFor();
  });
});

test('serve 要求換密碼時強制改密碼（login 回應為攔截）', async () => {
  await eachMode('force-change', async (page, url) => {
    await page.route('**/auth/login', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ mustChangePassword: true }),
      }),
    );
    await page.goto(url);
    await page.getByLabel('帳號').fill('someone');
    await page.getByLabel('密碼', { exact: true }).fill('initial-password-1');
    await page.getByRole('button', { name: '登入', exact: true }).click();
    await page.getByLabel('新密碼', { exact: true }).waitFor();
  });
});

async function waitReady(page: Page): Promise<void> {
  await page
    .getByRole('main')
    .getByRole('status')
    .filter({ hasText: /^就緒$/u })
    .waitFor();
}

test('對話頁與登出鈕', async () => {
  await eachMode('conversation', async (page, url, serve) => {
    await serve.signIn(page);
    await page.goto(url);
    await page.getByRole('textbox', { name: '要說的話' }).waitFor();
    await waitReady(page);
  });
});

async function signInThroughPage(
  page: Page,
  account: { readonly id: string; readonly password: string },
): Promise<void> {
  await page.getByLabel('帳號').fill(account.id);
  await page.getByLabel('密碼', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登入', exact: true }).click();
  await page.waitForURL((target) => !target.pathname.endsWith('/login'));
  await page.getByRole('textbox', { name: '要說的話' }).waitFor();
}

async function expireSession(page: Page, url: string): Promise<void> {
  const origin = new URL(url).origin;
  await page.request.post(`${origin}/auth/logout`, { headers: { origin }, data: {} });
}

/** 要在頁面開 socket 之前掛。 */
async function routeMux(page: Page): Promise<WebSocketRoute[]> {
  const open: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/threads\/mux$/u, (socket) => {
    socket.connectToServer();
    open.push(socket);
  });
  return open;
}

/** serve 關掉下行的那一下不傳到頁面。要在頁面開 socket 之前掛。 */
async function holdMux(page: Page): Promise<void> {
  await page.routeWebSocket(/\/threads\/mux$/u, (socket) => {
    socket.connectToServer().onClose(() => undefined);
  });
}

async function dropMux(open: WebSocketRoute[]): Promise<void> {
  await Promise.all(open.splice(0).map((socket) => socket.close()));
}

test('對話中途失效：回到登入頁，同一個帳號登回來草稿還在、焦點在輸入框', async () => {
  await eachMode('relogin-same', async (page, url, _serve, snap) => {
    const mux = await routeMux(page);
    await page.goto(url);
    await signInThroughPage(page, E2E_ACCOUNT);
    await waitReady(page);
    await page.waitForLoadState('networkidle');
    await page.getByRole('textbox', { name: '要說的話' }).fill('打到一半的字');
    await expireSession(page, url);
    await dropMux(mux);
    await page.waitForURL(/\/login$/u);
    await page.getByText('登入已失效，請重新登入。登入後回到原本的對話。').waitFor();
    await snap('relogin-login-page');
    expect(await page.getByRole('dialog').count()).toBe(0);
    expect(await page.locator('body').innerText()).not.toMatch(/401|unauthorized/iu);

    await signInThroughPage(page, E2E_ACCOUNT);
    const box = page.getByRole('textbox', { name: '要說的話' });
    await expect.poll(() => box.inputValue()).toBe('打到一半的字');
    await expect.poll(() => box.evaluate((el) => el === document.activeElement)).toBe(true);
  });
});

test('別處登出、這個分頁閒著：serve 關掉它的下行，幾秒內自己回到登入頁（#3845）', async () => {
  await eachMode('relogin-idle', async (page, url) => {
    await page.goto(url);
    await signInThroughPage(page, E2E_ACCOUNT);
    await waitReady(page);
    await page.waitForLoadState('networkidle');
    await page.getByRole('textbox', { name: '要說的話' }).fill('閒著時打的字');
    await expireSession(page, url);
    await page.waitForURL(/\/login$/u, { timeout: 5_000 });
    await page.getByText('登入已失效，請重新登入。登入後回到原本的對話。').waitFor();

    await signInThroughPage(page, E2E_ACCOUNT);
    const box = page.getByRole('textbox', { name: '要說的話' });
    await expect.poll(() => box.inputValue()).toBe('閒著時打的字');
  });
});

test('按送出才發現失效：送出的那一句不丟，同一個帳號登回來放回輸入框', async () => {
  await eachMode('relogin-submit', async (page, url) => {
    await holdMux(page);
    await page.goto(url);
    await signInThroughPage(page, E2E_ACCOUNT);
    await waitReady(page);
    await page.getByRole('textbox', { name: '要說的話' }).fill('按送出那一句');
    await expireSession(page, url);
    await page.getByRole('button', { name: '送出' }).click();
    await page.waitForURL(/\/login$/u);

    await signInThroughPage(page, E2E_ACCOUNT);
    const box = page.getByRole('textbox', { name: '要說的話' });
    await expect.poll(() => box.inputValue()).toBe('按送出那一句');
  });
});

test('對話中途失效後換別的帳號登入：看不到前一個人的草稿，回上一頁也看不到', async () => {
  await eachMode(
    'relogin-other',
    async (page, url) => {
      await holdMux(page);
      await page.goto(url);
      await signInThroughPage(page, E2E_ACCOUNT);
      await page.getByRole('textbox', { name: '要說的話' }).fill('前一頁的字');
      await page.goto(`${url}?next=1`);
      await waitReady(page);
      await page.getByRole('textbox', { name: '要說的話' }).fill('前一個人的字');
      expect(await page.evaluate(() => history.length)).toBeGreaterThan(1);
      await expireSession(page, url);
      await page.getByRole('button', { name: '送出' }).click();
      await page.waitForURL(/\/login$/u);

      await signInThroughPage(page, E2E_OTHER_ACCOUNT);
      const box = page.getByRole('textbox', { name: '要說的話' });
      expect(await box.inputValue()).toBe('');
      expect(await page.locator('body').innerText()).not.toContain('前一個人的字');

      await page.goBack();
      await page.getByRole('textbox', { name: '要說的話' }).waitFor();
      expect(page.url()).not.toBe('about:blank');
      const drafts = await page
        .locator('textarea')
        .evaluateAll((els) => els.map((e) => (e as HTMLTextAreaElement).value));
      expect(drafts).not.toContain('前一個人的字');
      expect(drafts).not.toContain('前一頁的字');
    },
    { otherAccount: true },
  );
});
