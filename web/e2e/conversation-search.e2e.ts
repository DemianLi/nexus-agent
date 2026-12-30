/**
 * 管理員的對話檢索（#3952），在真的 serve 上從登入走到唯讀檢視。對話的日誌由這裡直接寫進 serve 的 home：要很多段、有標籤、
 * 有已刪除的，用嘴說太慢。`NEXUS_E2E_SHOTS` 有設就每種寬度、亮暗各截一組。
 */

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  chromium,
  request as playwrightRequest,
  type Browser,
  type Locator,
  type Page,
} from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';

import { closePages } from './close-pages';
import { E2E_ACCOUNT, startE2eServe, type E2eServe } from './serve';
import { shot } from './shot';
import { openFromTopBar } from './top-bar';

const FULL = process.env.NEXUS_E2E_SHOTS !== undefined;
const WIDTHS = FULL ? ([375, 1280] as const) : ([1280] as const);
const SCHEMES = FULL ? (['light', 'dark'] as const) : (['light'] as const);

const BUYER = { id: 'search-buyer', password: 'search-buyer-password' } as const;
const ALICE = { id: 'search-alice', password: 'search-alice-password' } as const;

let browser: Browser;
let serve: E2eServe;
let project: string;
let header: Record<string, unknown>;

beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  serve = await startE2eServe([{ content: '收到。' }]);
  await makeAccounts();
  await seedLogs();
});
afterAll(async () => {
  await serve?.close();
  await browser?.close();
});
afterEach(async () => {
  await closePages(browser);
});

async function makeAccounts(): Promise<void> {
  const origin = new URL(serve.url).origin;
  const as = async (account: { readonly id: string; readonly password: string }) => {
    const api = await playwrightRequest.newContext({
      baseURL: origin,
      extraHTTPHeaders: { origin },
    });
    expect((await api.post('auth/login', { data: account })).status()).toBe(200);
    return api;
  };
  const create = async (
    by: Awaited<ReturnType<typeof as>>,
    account: { readonly id: string; readonly password: string },
    role: string,
  ) => {
    const first = `${account.password}-first`;
    const made = await by.post('auth/accounts', {
      data: { id: account.id, role, password: first },
    });
    expect(made.status()).toBe(200);
    const own = await as({ id: account.id, password: first });
    expect(
      (await own.post('auth/password', { data: { password: account.password } })).status(),
    ).toBe(200);
    return own;
  };
  const dev = await as(E2E_ACCOUNT);
  const buyer = await create(dev, BUYER, 'buyer-admin');
  await (await create(buyer, ALICE, 'user')).dispose();
  await dev.dispose();
  await buyer.dispose();
}

interface Turn {
  readonly ask: string;
  readonly reply: string;
  readonly topics?: readonly string[];
  readonly status?: string;
}

/** 照真的那一份的標頭寫一份日誌。 */
async function writeLog(
  id: string,
  owner: string | undefined,
  at: number,
  turns: readonly Turn[],
): Promise<readonly number[]> {
  const events: object[] = [];
  const add = (type: string, data: object): number => {
    events.push({ type, seq: events.length, time: at + events.length, data });
    return events.length - 1;
  };
  const asked = turns.map(({ ask, reply, topics, status }) => {
    const seq = add('turn/start', { kind: 'message', text: ask });
    const modelCall = add('model/start', {});
    add('model/end', { modelCall });
    add('assistant/message', {
      modelCall,
      message: {
        type: 'ai',
        data: {
          content: reply,
          id: `${id}-${String(seq)}`,
          additional_kwargs: {},
          response_metadata: {},
          tool_calls: [],
        },
      },
    });
    add('turn/end', {});
    if (topics !== undefined) {
      add('turn/label', {
        turnSeq: seq,
        topic: topics[0],
        ...(topics.length > 1 && { topics }),
        status: status ?? 'answered',
        topicsVersion: 1,
      });
    }
    return seq;
  });
  const { owner: _real, ...rest } = header;
  const first = {
    ...rest,
    id,
    createdAt: at,
    ...(owner !== undefined && { owner: { userId: owner } }),
  };
  await mkdir(join(project, id), { recursive: true, mode: 0o700 });
  await writeFile(
    join(project, id, `session.v${String(header.version)}.jsonl`),
    [first, ...events].map((line) => `${JSON.stringify(line)}\n`).join(''),
    { mode: 0o600 },
  );
  return asked;
}

/** 長的那一段點進去要捲到的那一題。 */
const DEEP = '第 12 題：報帳要附什麼單據？';

async function seedLogs(): Promise<void> {
  const page = await browser.newPage();
  await signIn(page, ALICE);
  await say(page, '我的第一句話');
  const sessions = join(serve.home, 'sessions');
  project = join(sessions, (await readdir(sessions))[0]!);
  const real = join(project, (await readdir(project))[0]!);
  const log = (await readdir(real)).find((name) => name.endsWith('.jsonl'))!;
  header = JSON.parse((await readFile(join(real, log), 'utf8')).split('\n', 1)[0]!) as Record<
    string,
    unknown
  >;
  const now = Date.now();
  for (let index = 0; index < 45; index += 1) {
    await writeLog(`list-${String(index)}`, ALICE.id, now - (index + 1) * 60_000, [
      {
        ask: `請假流程第 ${String(index)} 問：特休怎麼申請？`,
        reply: '到人事系統填單，主管核准後生效。',
        topics: ['procedure'],
      },
    ]);
  }
  const long = Array.from({ length: 40 }, (_, index) =>
    index === 12
      ? { ask: DEEP, reply: '要附發票與核銷單。', topics: ['document'], status: 'partial' }
      : { ask: `第 ${String(index)} 題：其他問題`, reply: '這是一段比較長的回答。\n\n'.repeat(6) },
  );
  await writeLog('long', ALICE.id, now - 2 * 3_600_000, long);
  await writeLog('of-dev', E2E_ACCOUNT.id, now - 1_000, [
    { ask: '開發者自己寫的機密', reply: '好', topics: ['procedure'] },
  ]);
}

async function signIn(
  page: Page,
  account: { readonly id: string; readonly password: string },
): Promise<void> {
  await page.goto(serve.url);
  await page.waitForURL(/\/login$/u);
  await page.getByLabel('帳號').fill(account.id);
  await page.getByLabel('密碼', { exact: true }).fill(account.password);
  await page.getByRole('button', { name: '登入', exact: true }).click();
  await page.getByLabel('要說的話').waitFor();
}

async function say(page: Page, text: string): Promise<void> {
  await page.getByRole('textbox', { name: '要說的話' }).fill(text);
  await page.getByRole('button', { name: '送出', exact: true }).click();
  await page.getByTestId('ai-entry').filter({ hasText: '收到。' }).waitFor({ timeout: 10_000 });
}

async function openUsage(page: Page): Promise<Locator> {
  await openFromTopBar(page, '使用統計');
  const dialog = page.getByRole('dialog', { name: '使用統計' });
  await dialog.getByRole('button', { name: '查詢' }).waitFor();
  return dialog;
}

async function search(dialog: Locator, count: string): Promise<void> {
  await dialog.getByRole('button', { name: '查詢' }).click();
  await dialog.getByText(count).waitFor();
}

async function eachMode(
  run: (page: Page, snap: (name: string) => Promise<void>) => Promise<void>,
): Promise<void> {
  for (const width of WIDTHS) {
    for (const scheme of SCHEMES) {
      const context = await browser.newContext({
        viewport: { width, height: 800 },
        colorScheme: scheme,
        ...(FULL && { deviceScaleFactor: 2 }),
      });
      const page = await context.newPage();
      await run(page, (name) => shot(page, `search-${name}-${String(width)}-${scheme}`));
      await closePages(browser);
    }
  }
}

const rowsOf = (dialog: Locator) =>
  dialog.getByRole('list', { name: '檢索結果' }).locator(':scope > li');

/** 上緣在 `frame` 裡面。 */
async function inside(node: Locator, frame: Locator): Promise<boolean> {
  const [box, outer] = [await node.boundingBox(), await frame.boundingBox()];
  return box !== null && outer !== null && box.y >= outer.y && box.y < outer.y + outer.height;
}

async function overflow(page: Page): Promise<number> {
  return page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
}

test('買方管理員：只列看得到的、寫另有幾題；往下捲載完 45 段不重複；頁面不橫向捲動', async () => {
  await eachMode(async (page, snap) => {
    await signIn(page, BUYER);
    const dialog = await openUsage(page);
    await snap('form');
    await dialog.getByRole('button', { name: '標籤', exact: true }).click();
    await page.getByRole('button', { name: '申辦流程' }).click();
    await snap('topics');
    await page.keyboard.press('Escape');
    await search(dialog, '45 題，在 45 段對話裡');
    await dialog.getByText('另有 1 題你沒有權限查看。').waitFor();
    await snap('results');
    expect(await rowsOf(dialog).count()).toBe(20);
    for (const loaded of [40, 45]) {
      await rowsOf(dialog).last().scrollIntoViewIfNeeded();
      await dialog.getByRole('list', { name: '檢索結果' }).hover();
      await page.mouse.wheel(0, 5_000);
      await expect.poll(() => rowsOf(dialog).count(), { timeout: 10_000 }).toBe(loaded);
    }
    const ids = await rowsOf(dialog).evaluateAll((rows) =>
      rows.map((row) => row.getAttribute('data-thread')),
    );
    expect(ids).toEqual(Array.from({ length: 45 }, (_, index) => `list-${String(index)}`));
    expect(await overflow(page)).toBe(0);
  });
});

test('關鍵字只比對看得到的：搜別人寫的字，畫面跟搜不到一樣；讀得到的展開、點進去停在那一題，回來焦點還在', async () => {
  await eachMode(async (page, snap) => {
    await signIn(page, BUYER);
    const dialog = await openUsage(page);
    await dialog.getByLabel('關鍵字').fill('開發者自己寫的機密');
    await search(dialog, '沒有符合的題目。');
    await dialog.getByText('只搜尋你有權限查看的對話。').waitFor();
    expect(await dialog.getByText(/另有/u).count()).toBe(0);
    await snap('keyword-hidden');

    await dialog.getByLabel('關鍵字').fill('單據');
    await search(dialog, '1 題，在 1 段對話裡');
    await dialog.getByRole('button', { name: /命中 1 題/u }).click();
    const view = dialog.getByRole('button', { name: `在對話中查看：${DEEP}` });
    await view.waitFor();
    await snap('expanded');
    await view.click();
    const viewer = dialog.getByRole('region', { name: /唯讀/u });
    const asked = viewer.getByText(DEEP);
    await asked.waitFor();
    await expect
      .poll(async () => {
        const [box, frame] = [await asked.boundingBox(), await viewer.boundingBox()];
        return box !== null && frame !== null && box.y >= frame.y && box.y < frame.y + 300;
      })
      .toBe(true);
    await snap('viewer');
    expect(await viewer.getByRole('textbox').count()).toBe(0);
    for (const name of [/分支/u, /刪除/u, /核准/u, /^讚/u, /下載/u]) {
      expect(await viewer.getByRole('button', { name }).count(), String(name)).toBe(0);
    }
    // 往前翻得到第一題。
    await viewer.getByRole('button', { name: '載入更早的對話' }).click();
    await viewer.getByRole('log').getByText('第 0 題：其他問題').waitFor({ state: 'attached' });
    await viewer.getByRole('button', { name: '回到檢索結果' }).click();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
      .toBe(`在對話中查看：${DEEP}`);
    expect(await overflow(page)).toBe(0);
  });
});

test('往前翻到一半斷線：原因看得到；再試一次就捲到那一題並標示。自己捲過的不搶', async () => {
  for (const scrolled of [false, true]) {
    const page = await (
      await browser.newContext({ viewport: { width: 1280, height: 800 } })
    ).newPage();
    await signIn(page, BUYER);
    const dialog = await openUsage(page);
    await dialog.getByLabel('關鍵字').fill('單據');
    await search(dialog, '1 題，在 1 段對話裡');
    let asked = 0;
    // 第一頁不帶 `turnSeq`，那一題就不在第一頁，跟離結尾超過一頁上限的對話一樣；第二頁斷線一次。
    await page.route('**/admin/conversation-history?*', async (route) => {
      asked += 1;
      if (asked === 2) return route.abort();
      const url = new URL(route.request().url());
      url.searchParams.delete('turnSeq');
      return route.continue({ url: url.href });
    });
    await dialog
      .getByRole('button', { name: /單據|標題|第 0 題/u })
      .first()
      .click();
    const viewer = dialog.getByRole('region', { name: /唯讀/u });
    const alert = viewer.getByText(/還沒讀到這一題/u);
    await alert.waitFor();
    expect(await inside(alert, viewer)).toBe(true);
    if (!scrolled) await shot(page, 'search-not-reached');
    const log = viewer.getByRole('region', { name: '對話訊息' });
    if (scrolled) {
      await log.hover();
      await page.mouse.wheel(0, -400);
    }
    await viewer.getByRole('button', { name: '再試一次' }).click();
    const target = viewer.getByText(DEEP);
    await target.waitFor({ state: 'attached' });
    if (scrolled) {
      await alert.waitFor({ state: 'detached' });
      expect(await inside(target, viewer)).toBe(false);
      expect(await viewer.locator('[data-located]').count()).toBe(0);
    } else {
      await viewer.locator('[data-located]').filter({ hasText: DEEP }).waitFor();
      await expect.poll(() => inside(target, viewer)).toBe(true);
    }
    await closePages(browser);
  }
});

test('Escape 先收唯讀檢視，條件、載入了的幾批與捲動位置都在；再按一次才關整頁，焦點回到頂列', async () => {
  const page = await (
    await browser.newContext({ viewport: { width: 1280, height: 800 } })
  ).newPage();
  await signIn(page, BUYER);
  const dialog = await openUsage(page);
  await dialog.getByLabel('關鍵字').fill('特休');
  await search(dialog, '45 題，在 45 段對話裡');
  await rowsOf(dialog).last().scrollIntoViewIfNeeded();
  await expect.poll(() => rowsOf(dialog).count(), { timeout: 10_000 }).toBeGreaterThan(20);
  const row = rowsOf(dialog).nth(15).getByRole('button').first();
  await row.scrollIntoViewIfNeeded();
  await row.click();
  const viewer = dialog.getByRole('region', { name: /唯讀/u });
  await viewer.getByText('到人事系統填單').first().waitFor();
  const rows = await rowsOf(dialog).count();
  const at = () => row.evaluate((node) => node.getBoundingClientRect().top);
  const top = await at();
  await page.keyboard.press('Escape');
  await viewer.waitFor({ state: 'detached' });
  expect(await dialog.getByLabel('關鍵字').inputValue()).toBe('特休');
  expect(await rowsOf(dialog).count()).toBeGreaterThanOrEqual(rows);
  expect(await at()).toBe(top);
  expect(await row.evaluate((node) => node === document.activeElement)).toBe(true);
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute('aria-label')))
    .toBe('使用統計');
});

test('更正標籤標成人工；刪掉的查得到、標著已刪除、不能更正；稽核寫不進去只說原因', async () => {
  await eachMode(async (page, snap) => {
    const mode = `${String(page.viewportSize()?.width)}-${String(Math.random()).slice(2, 8)}`;
    const id = `fix-${mode}`;
    const word = `關帳${mode}`;
    await writeLog(id, ALICE.id, Date.now() - 5_000, [
      { ask: `${word}日期是哪一天？`, reply: '每月五日。', topics: ['procedure'] },
    ]);
    await signIn(page, BUYER);
    const dialog = await openUsage(page);
    await dialog.getByLabel('關鍵字').fill(word);
    await search(dialog, '1 題，在 1 段對話裡');
    await dialog.getByRole('button', { name: /命中 1 題/u }).click();
    await dialog.getByRole('button', { name: /更正標籤/u }).click();
    const editor = dialog.getByRole('group', { name: '更正標籤' });
    await editor.getByRole('button', { name: '申辦流程' }).click();
    await editor.getByRole('button', { name: '其他', exact: true }).click();
    await editor.getByRole('button', { name: '沒答' }).click();
    await snap('correct');
    await editor.getByRole('button', { name: '儲存' }).click();
    await dialog.getByText('人工').waitFor();
    await snap('corrected');

    const alice = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const own = await alice.newPage();
    await signIn(own, ALICE);
    const listed = own.getByText(new RegExp(word, 'u')).first();
    await listed.waitFor();
    await listed.hover();
    await own.getByRole('button', { name: new RegExp(`「${word}.*的選項`, 'u') }).click();
    await own.getByRole('menuitem', { name: '刪除' }).click();
    await own.getByText(/管理員仍可查閱/u).waitFor();
    await shot(own, `search-delete-confirm-${mode}`);
    await own.getByRole('button', { name: /刪除$/u }).last().click();
    await own.getByRole('alertdialog').waitFor({ state: 'detached' });

    await expect
      .poll(async () => {
        await dialog.getByRole('button', { name: '查詢' }).click();
        await dialog.getByText('1 題，在 1 段對話裡').waitFor();
        return rowsOf(dialog).getByText('已刪除').count();
      })
      .toBe(1);
    await dialog.getByRole('button', { name: /命中 1 題/u }).click();
    await dialog.getByText('對話已刪除，不能更正標籤。').waitFor();
    expect(await dialog.getByRole('button', { name: /更正標籤/u }).count()).toBe(0);
    await snap('deleted');
    await dialog.getByRole('button', { name: /在對話中查看/u }).click();
    await dialog.getByRole('region', { name: /唯讀/u }).getByText('每月五日。').waitFor();
    await snap('deleted-viewer');
    await dialog.getByRole('button', { name: '回到檢索結果' }).click();

    await page.route('**/admin/conversation-search', (route) =>
      route.fulfill({ status: 503, json: { error: 'audit_unavailable' } }),
    );
    await dialog.getByRole('button', { name: '查詢' }).click();
    await dialog.getByText(/稽核紀錄寫不進去/u).waitFor();
    expect(await rowsOf(dialog).count()).toBe(0);
    await snap('audit-failed');
  });
});

test('一般使用者頂列沒有使用統計，直接打路由回 403', async () => {
  const page = await browser.newPage();
  await signIn(page, ALICE);
  await page.getByRole('button', { name: '登出' }).waitFor();
  expect(await page.getByRole('button', { name: '使用統計' }).count()).toBe(0);
  const response = await page.request.post(new URL('admin/conversation-search', serve.url).href, {
    data: { filter: {} },
    headers: { origin: new URL(serve.url).origin },
  });
  expect(response.status()).toBe(403);
});

test('360 寬：開發者管理員與一般使用者的頂列都不超出畫面，講過話之後也一樣', async () => {
  for (const account of [E2E_ACCOUNT, ALICE]) {
    const context = await browser.newContext({ viewport: { width: 360, height: 740 } });
    const page = await context.newPage();
    await signIn(page, account);
    await say(page, '量頂列');
    const bar = page.locator('main > header');
    expect(await bar.evaluate((node) => node.scrollWidth - node.clientWidth)).toBe(0);
    expect(await overflow(page)).toBe(0);
    if (account === E2E_ACCOUNT) {
      await page.getByRole('button', { name: '更多' }).click();
      await page.getByRole('menuitem', { name: '登出' }).waitFor();
      await shot(page, 'search-top-bar-360');
    }
    await closePages(browser);
  }
});
