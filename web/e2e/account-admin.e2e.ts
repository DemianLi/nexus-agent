import {
  chromium,
  request as playwrightRequest,
  type APIRequestContext,
  type Browser,
  type Page,
} from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';

import { closePages } from './close-pages';
import { E2E_ACCOUNT, startE2eServe, type E2eServe } from './serve';
import { shot } from './shot';
import { openFromTopBar } from './top-bar';

const FULL = process.env.NEXUS_E2E_SHOTS !== undefined;
const WIDTHS = FULL ? ([375, 768, 1280] as const) : ([1280] as const);
const SCHEMES = FULL ? (['light', 'dark'] as const) : (['light'] as const);

const BUYER = { id: 'e2e-buyer', password: 'e2e-buyer-password-01' } as const;
const USERS = ['e2e-alice', 'e2e-bob'] as const;
const USER_PASSWORD = 'e2e-user-password-001';

let browser: Browser;
let serve: E2eServe;
beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  serve = await startE2eServe([{ content: '好。' }], '', undefined, { otherAccount: true });
  await seed(serve.url);
});
afterAll(async () => {
  await serve?.close();
  await browser?.close();
});

afterEach(async () => {
  await closePages(browser);
});

async function apiAs(
  origin: string,
  account: { readonly id: string; readonly password: string },
  changeTo?: string,
): Promise<APIRequestContext> {
  const api = await playwrightRequest.newContext({ baseURL: origin, extraHTTPHeaders: { origin } });
  const login = await api.post('auth/login', { data: account });
  expect(login.status()).toBe(200);
  if (changeTo !== undefined) {
    expect((await api.post('auth/password', { data: { password: changeTo } })).status()).toBe(200);
  }
  return api;
}

async function seed(url: string): Promise<void> {
  const origin = new URL(url).origin;
  const dev = await apiAs(origin, E2E_ACCOUNT);
  const created = await dev.post('auth/accounts', {
    data: { id: BUYER.id, role: 'buyer-admin', password: 'e2e-initial-pass-01' },
  });
  expect(created.status()).toBe(200);
  await dev.dispose();
  const buyer = await apiAs(
    origin,
    { id: BUYER.id, password: 'e2e-initial-pass-01' },
    BUYER.password,
  );
  for (const id of USERS) {
    const user = await buyer.post('auth/accounts', {
      data: { id, role: 'user', password: USER_PASSWORD },
    });
    expect(user.status()).toBe(200);
  }
  expect((await buyer.post('auth/accounts/e2e-bob/disable', { data: {} })).status()).toBe(200);
  await buyer.dispose();
}

async function signInThroughPage(
  page: Page,
  url: string,
  account: { readonly id: string; readonly password: string },
) {
  await page.goto(url);
  await page.waitForURL(/\/login$/u);
  await page.getByLabel('帳號').fill(account.id);
  await page.getByLabel('密碼', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登入', exact: true }).click();
  await page.getByLabel('要說的話').waitFor();
}

async function eachMode(run: (page: Page, snap: (name: string) => Promise<void>) => Promise<void>) {
  for (const width of WIDTHS) {
    for (const scheme of SCHEMES) {
      const context = await browser.newContext({
        viewport: { width, height: width === 375 ? 780 : 800 },
        colorScheme: scheme,
      });
      const page = await context.newPage();
      await run(page, (name) => shot(page, `${name}-${width}-${scheme}`));
      await closePages(browser);
    }
  }
}

function rowButtons(page: Page): Promise<string[]> {
  return page
    .getByRole('list', { name: '帳號清單' })
    .getByRole('button')
    .evaluateAll((buttons) => buttons.map((button) => button.getAttribute('aria-label') ?? ''));
}

test('買方管理員：只有一般使用者那幾列有操作鈕；停用之後狀態跟著變', async () => {
  await eachMode(async (page, snap) => {
    await signInThroughPage(page, serve.url, BUYER);
    await openFromTopBar(page, '帳號管理');
    const dialog = page.getByRole('dialog', { name: '帳號管理' });
    await dialog.getByRole('list', { name: '帳號清單' }).waitFor();
    const buttons = await rowButtons(page);
    expect(buttons.filter((name) => !USERS.some((id) => name.endsWith(` ${id}`)))).toEqual([]);
    expect(buttons).toContain('啟用 e2e-bob');
    await snap('account-admin-buyer');
  });
});

test('開發者管理員：管理員帳號有操作鈕、一般使用者沒有；發重設符記只顯示一次', async () => {
  await eachMode(async (page, snap) => {
    await signInThroughPage(page, serve.url, E2E_ACCOUNT);
    await openFromTopBar(page, '帳號管理');
    await page.getByRole('list', { name: '帳號清單' }).waitFor();
    const buttons = await rowButtons(page);
    expect(buttons.some((name) => USERS.some((id) => name.endsWith(` ${id}`)))).toBe(false);
    expect(buttons).toContain(`發重設符記 ${BUYER.id}`);
    expect(buttons.some((name) => name.endsWith(` ${E2E_ACCOUNT.id}`))).toBe(false);
    await snap('account-admin-dev');

    await page.getByRole('button', { name: '建立帳號' }).click();
    await page.getByRole('dialog', { name: '建立帳號' }).getByLabel('帳號').waitFor();
    await snap('account-admin-create');
    await page.keyboard.press('Escape');
    await page.getByRole('dialog', { name: '建立帳號' }).waitFor({ state: 'detached' });

    await page.getByRole('button', { name: '發重設符記 e2e-other' }).click();
    const tokenDialog = page.getByRole('dialog', { name: '重設符記：e2e-other' });
    const token = await tokenDialog.getByLabel('重設符記的值').inputValue();
    expect(token.length).toBeGreaterThan(10);
    await snap('account-admin-token');
    await tokenDialog.getByRole('button', { name: '關閉' }).click();
    await tokenDialog.waitFor({ state: 'detached' });
    expect(await page.content()).not.toContain(token);
    await page.reload();
    await openFromTopBar(page, '帳號管理');
    await page.getByRole('list', { name: '帳號清單' }).waitFor();
    expect(await page.content()).not.toContain(token);
  });
});

test('一般使用者：用管理員發的重設符記登入、改密碼進對話，頂列沒有帳號管理鈕；清單 API 是 403', async () => {
  const origin = new URL(serve.url).origin;
  const buyer = await apiAs(origin, BUYER);
  const issued = await buyer.post('auth/accounts/e2e-alice/reset-token', { data: {} });
  const { token } = (await issued.json()) as { token: string };
  await buyer.dispose();

  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.goto(serve.url);
  await page.waitForURL(/\/login$/u);
  await page.getByRole('button', { name: '改用重設符記登入' }).click();
  await page.getByLabel('帳號').fill('e2e-alice');
  await page.getByLabel('重設符記').fill(token);
  await page.getByRole('button', { name: '登入', exact: true }).click();
  await page.getByLabel('新密碼', { exact: true }).fill('alice-brand-new-pw-1');
  await page.getByLabel('再輸入一次新密碼').fill('alice-brand-new-pw-1');
  await page.getByRole('button', { name: '改密碼並繼續' }).click();
  await page.getByLabel('要說的話').waitFor();
  await page.getByRole('button', { name: '登出' }).waitFor();
  expect(await page.getByRole('button', { name: '帳號管理' }).count()).toBe(0);
  const listed = await page.request.get(`${origin}/auth/accounts`, {
    headers: { origin, 'content-type': 'application/json' },
  });
  expect(listed.status()).toBe(403);
});

test('發出重設符記之後轉方向：符記還在；一層一層關掉，焦點落在現在的那顆鈕', async () => {
  const upright = { width: 390, height: 844 };
  const sideways = { width: 844, height: 390 };
  for (const [from, to, button] of [
    [upright, sideways, '帳號管理'],
    [sideways, upright, '更多'],
  ] as const) {
    const context = await browser.newContext({ viewport: from });
    const page = await context.newPage();
    await signInThroughPage(page, serve.url, E2E_ACCOUNT);
    await openFromTopBar(page, '帳號管理');
    await page.getByRole('button', { name: '發重設符記 e2e-other' }).click();
    const value = page.getByLabel('重設符記的值');
    const token = await value.inputValue();
    await page.setViewportSize(to);
    await page
      .locator('main > header')
      .getByRole('button', { name: button, includeHidden: true })
      .waitFor();
    expect(await value.inputValue()).toBe(token);
    await page.keyboard.press('Escape');
    await value.waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await page.getByRole('dialog').waitFor({ state: 'detached' });
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
      .toBe(button);
    await closePages(browser);
  }
});
