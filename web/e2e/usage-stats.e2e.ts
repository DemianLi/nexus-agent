/**
 * 管理員的統計（#3953），在真的 serve 上看數字、點過去檢索。對話的日誌由這裡直接寫進 serve 的 home。
 * `NEXUS_E2E_SHOTS` 有設就每種寬度、亮暗各截一組。
 */

import { chromium, type Browser, type Locator, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';

import { closePages } from './close-pages';
import { E2E_ACCOUNT, startE2eServe, type E2eServe } from './serve';
import { shot } from './shot';
import { openFromTopBar } from './top-bar';
import { logWriter, makeAccounts, say, signIn, type Account, type WriteLog } from './usage-seed';

const FULL = process.env.NEXUS_E2E_SHOTS !== undefined;
const WIDTHS = FULL ? ([375, 1280] as const) : ([1280] as const);
const SCHEMES = FULL ? (['light', 'dark'] as const) : (['light'] as const);

const BUYER = { id: 'stats-buyer', password: 'stats-buyer-password' } as const;
const ALICE = { id: 'stats-alice', password: 'stats-alice-password' } as const;

const DAY = 86_400_000;
/** 統計的日期照 serve 的時區（出廠 `Asia/Taipei`，沒有日光節約）切。 */
const dayOf = (at: number): string => new Date(at + 8 * 3_600_000).toISOString().slice(0, 10);
const slashed = (at: number): string => dayOf(at).replaceAll('-', '/');
/** 五天前的中午：已知答案的那一組從這天起，中間隔一天沒有人問。 */
const FIRST = Date.parse(`${dayOf(Date.now() - 5 * DAY)}T12:00:00+08:00`);
const LAST = FIRST + 2 * DAY;

let browser: Browser;
let serve: E2eServe;
let writeLog: WriteLog;
const UNANSWERED = '離職證明多久拿得到？';

beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  serve = await startE2eServe([
    { content: '收到。' },
    { content: '這一題要跑很久。'.repeat(20), tokenDelayMs: 60 },
    { content: '收到。' },
    { content: '收到。' },
  ]);
  await makeAccounts(serve, BUYER, [ALICE]);
  writeLog = await logWriter(browser, serve, ALICE);
  await seedKnown();
});
afterAll(async () => {
  await serve?.close();
  await browser?.close();
});
afterEach(async () => {
  await closePages(browser);
});

/** 卡上已知答案的那一組：3 個帳號、1 個嵌入身分，10 題，2 題沒答、1 題部分回答、1 題失敗、1 題中斷。 */
async function seedKnown(): Promise<void> {
  const turn = (topics: readonly string[], status = 'answered') => ({
    ask: '特休怎麼申請？',
    reply: '到人事系統填單。',
    topics,
    status,
  });
  await writeLog('known-a', ALICE.id, FIRST, [
    turn(['procedure']),
    { ...turn(['procedure', 'policy'], 'unanswered'), ask: UNANSWERED },
    turn(['other'], 'partial'),
    turn(['document']),
  ]);
  await writeLog('known-b', BUYER.id, FIRST + 1_000, [
    turn(['procedure']),
    // 模型貼了沒答，但沒跑完的不算無法回答。
    { ...turn(['it-support'], 'unanswered'), ending: 'failed' },
  ]);
  await writeLog('known-d', E2E_ACCOUNT.id, LAST, [
    turn(['policy']),
    { ...turn(['it-support'], 'unanswered'), ending: 'aborted' },
  ]);
  await writeLog('known-e', { embedder: 'portal', userId: 'u1' }, LAST + 1_000, [
    turn(['procedure'], 'unanswered'),
    turn(['data']),
  ]);
}

async function openStats(page: Page, account: Account): Promise<Locator> {
  await signIn(page, serve.url, account);
  await openFromTopBar(page, '使用統計');
  const dialog = page.getByRole('dialog', { name: '使用統計' });
  await numbers(dialog);
  return dialog;
}

const region = (dialog: Locator, name: string) => dialog.getByRole('region', { name });
/** 等整頁畫完：最後一塊出來了，補貼那一塊也問到要送幾題了。 */
async function numbers(dialog: Locator): Promise<void> {
  await region(dialog, '其他數字').waitFor();
  await region(dialog, '補貼標籤').waitFor();
  await dialog.getByText('正在算要送幾題…').waitFor({ state: 'detached' });
}

/** 換到已知答案那一段，而且整頁畫完：大數字先出來，排行與趨勢圖晚一輪。 */
async function knownShown(dialog: Locator): Promise<void> {
  await expect.poll(() => region(dialog, '提問次數').textContent()).toBe('提問次數10次');
  await numbers(dialog);
}

async function custom(dialog: Locator, from: number, to: number): Promise<void> {
  await dialog.getByRole('button', { name: '自訂' }).click();
  await dialog.getByLabel('開始日期').fill(dayOf(from));
  await dialog.getByLabel('結束日期').fill(dayOf(to));
}

/** 按一個題數，回檢索那邊看得到的加沒權限的。 */
async function drill(dialog: Locator, button: Locator): Promise<number> {
  await button.click();
  const live = dialog.locator('[aria-live="polite"]:visible');
  await live.getByText(/題，在 \d+ 段對話裡|沒有符合的題目/u).waitFor();
  const text = (await live.textContent()) ?? '';
  const read = (pattern: RegExp) => Number(pattern.exec(text)?.[1] ?? 0);
  return read(/(\d+) 題，在/u) + read(/另有 (\d+) 題/u);
}

const back = (dialog: Locator) => dialog.getByRole('tab', { name: '統計' }).click();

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
      await run(page, (name) => shot(page, `stats-${name}-${String(width)}-${scheme}`));
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBe(0);
      await closePages(browser);
    }
  }
}

test('已知答案的一組：數字、排行、圖上每一格都對；兩種管理員看到的一樣', async () => {
  const seen: (string | null)[] = [];
  await eachMode(async (page, snap) => {
    const dialog = await openStats(page, seen.length === 0 ? E2E_ACCOUNT : BUYER);
    await custom(dialog, FIRST, LAST);
    await knownShown(dialog);
    expect(await region(dialog, '使用人數').textContent()).toBe('使用人數帳號 3 人嵌入 1 人');
    expect(await region(dialog, '順利完成比例').textContent()).toBe('順利完成比例80%8／10');
    expect(await region(dialog, '無法回答率').textContent()).toBe('無法回答率25%2／8部分回答1');
    expect(await region(dialog, '常見問題').getByRole('row').allTextContents()).toEqual([
      '標籤次數占比無法回答',
      '申辦流程440%2',
      '資訊與系統操作220%0',
      '法規與政策220%1',
      '資料查詢與分析110%0',
      '文書與公文110%0',
      '其他110%0',
    ]);
    const days = await region(dialog, '趨勢')
      .getByRole('listitem')
      .getByRole('button')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')));
    expect(days).toEqual([
      `${slashed(FIRST)}：6 次、2 人，到對話檢索查看`,
      `${slashed(FIRST + DAY)}：0 次、0 人，到對話檢索查看`,
      `${slashed(LAST)}：4 次、2 人，到對話檢索查看`,
    ]);
    await snap('numbers');
    await region(dialog, '常見問題').scrollIntoViewIfNeeded();
    await snap('topics');
    seen.push(await dialog.getByRole('tabpanel').textContent());
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const dialog = await openStats(await context.newPage(), BUYER);
  await custom(dialog, FIRST, LAST);
  await knownShown(dialog);
  const strip = (text: string | null) => text?.replace(/統計到 .*?重新整理/u, '');
  expect(strip(await dialog.getByRole('tabpanel').textContent())).toBe(strip(seen[0]!));
});

test('每一個題數點過去都一樣多：開發者管理員全看得到，買方管理員加上沒權限的', async () => {
  for (const account of [E2E_ACCOUNT, BUYER]) {
    const page = await (
      await browser.newContext({ viewport: { width: 1280, height: 800 } })
    ).newPage();
    const dialog = await openStats(page, account);
    await custom(dialog, FIRST, LAST);
    await knownShown(dialog);
    const counts = dialog.getByRole('button', { name: /到對話檢索查看$/u });
    const total = await counts.count();
    expect(total).toBeGreaterThan(20);
    for (let index = 0; index < total; index += 1) {
      const button = counts.nth(index);
      const name = (await button.getAttribute('aria-label'))!;
      const expected = Number(/(\d+) [題次]/u.exec(name)![1]);
      expect(await drill(dialog, button), `${account.id} ${name}`).toBe(expected);
      expect(await dialog.getByText(/統計之後有更新/u).count(), name).toBe(0);
      if (index === 0 && account === BUYER) {
        await dialog.getByText(/另有 \d+ 題你沒有權限查看/u).waitFor();
        await shot(page, 'stats-drilled');
      }
      await back(dialog);
      await numbers(dialog);
      expect(await dialog.getByLabel('開始日期').inputValue(), name).toBe(dayOf(FIRST));
      expect(await dialog.getByLabel('結束日期').inputValue(), name).toBe(dayOf(LAST));
    }
    await closePages(browser);
  }
});

test('開著統計時又有人問、正在跑的跑完了：總數點過去一樣多，結果變了的寫明有更新', async () => {
  const asking = await (await browser.newContext()).newPage();
  await signIn(asking, serve.url, ALICE);
  await say(asking, '先講一句');
  await asking.getByRole('textbox', { name: '要說的話' }).fill('要跑很久的一題');
  await asking.getByRole('button', { name: '送出', exact: true }).click();
  await asking.getByTestId('ai-entry').filter({ hasText: '這一題' }).waitFor();

  const page = await (
    await browser.newContext({ viewport: { width: 1280, height: 800 } })
  ).newPage();
  const dialog = await openStats(page, E2E_ACCOUNT);
  const [all, done] = [/^提問次數 (\d+) 題/u, /^順利完成 (\d+) 題/u].map((name) =>
    dialog.getByRole('button', { name }),
  ) as [Locator, Locator];
  const count = async (button: Locator) =>
    Number(/(\d+) 題/u.exec((await button.getAttribute('aria-label'))!)![1]);
  const before = { all: await count(all), done: await count(done) };
  // 停在還沒收尾：分母比總數少一題。
  expect(await count(dialog.getByRole('button', { name: /^已經收尾/u }))).toBe(before.all - 1);

  await asking.getByRole('button', { name: '停止' }).waitFor({ state: 'detached' });
  for (const [index, text] of ['後來的第一題', '後來的第二題'].entries()) {
    await asking.getByRole('textbox', { name: '要說的話' }).fill(text);
    await asking.getByRole('button', { name: '送出', exact: true }).click();
    const replies = asking.getByTestId('ai-entry').filter({ hasText: '收到。' });
    await expect.poll(() => replies.count(), { timeout: 10_000 }).toBe(index + 2);
  }

  expect(await drill(dialog, all)).toBe(before.all);
  expect(await dialog.getByText(/統計之後有更新/u).count()).toBe(0);
  // 切回來會重算，擋住這一次，留在原本的數字上點。
  let hold = true;
  await page.route('**/admin/usage-stats*', async (route) => {
    while (hold) await new Promise((resolve) => setTimeout(resolve, 50));
    await route.continue().catch(() => undefined);
  });
  await back(dialog);
  expect(await drill(dialog, done)).toBe(before.done + 1);
  await dialog.getByText(`統計之後有更新，統計那時是 ${String(before.done)} 題。`).waitFor();
  await shot(page, 'stats-changed-since');
  hold = false;
  await back(dialog);
  await expect.poll(() => count(all)).toBe(before.all + 2);
});

test('把沒答的更正成有答：回到統計就變 1／8', async () => {
  const page = await (
    await browser.newContext({ viewport: { width: 1280, height: 800 } })
  ).newPage();
  const dialog = await openStats(page, BUYER);
  await custom(dialog, FIRST, LAST);
  await expect.poll(() => region(dialog, '無法回答率').textContent()).toMatch(/2／8/u);
  await numbers(dialog);
  await dialog.getByRole('button', { name: /^法規與政策無法回答 1 題/u }).click();
  await dialog.getByRole('button', { name: /命中 1 題/u }).click();
  await dialog.getByRole('button', { name: `更正標籤：${UNANSWERED}` }).click();
  const editor = dialog.getByRole('group', { name: '更正標籤' });
  await editor.getByRole('button', { name: '有答', exact: true }).click();
  await editor.getByRole('button', { name: '儲存' }).click();
  await dialog.getByText('人工').waitFor();
  await back(dialog);
  await expect.poll(() => region(dialog, '無法回答率').textContent()).toMatch(/12\.5%1／8/u);
});

test('按圖上的一天，回統計再到檢索：日期、題數與截止時間都還是那一天的', async () => {
  const page = await (
    await browser.newContext({ viewport: { width: 1280, height: 800 } })
  ).newPage();
  const dialog = await openStats(page, E2E_ACCOUNT);
  await custom(dialog, FIRST, LAST);
  await knownShown(dialog);
  const bar = dialog.getByRole('button', { name: new RegExp(`^${slashed(LAST)}：4 次`, 'u') });
  expect(await drill(dialog, bar)).toBe(4);
  const kept = async () => {
    expect(await dialog.getByLabel('開始日期').inputValue()).toBe(dayOf(LAST));
    expect(await dialog.getByLabel('結束日期').inputValue()).toBe(dayOf(LAST));
    await dialog.getByText('4 題，在 2 段對話裡').waitFor();
    await dialog.getByText(/^只算 .* 以前問的/u).waitFor();
  };
  await kept();
  await back(dialog);
  await numbers(dialog);
  expect(await dialog.getByLabel('開始日期').inputValue()).toBe(dayOf(FIRST));
  await dialog.getByRole('tab', { name: '對話檢索' }).click();
  await kept();
  await shot(page, 'stats-kept');
});

test('放不下數字時：指到只預覽、沒有鈕；按了那一天，滑鼠從圖上移到鈕，開的就是那一天', async () => {
  await eachMode(async (page, snap) => {
    const dialog = await openStats(page, E2E_ACCOUNT);
    await custom(dialog, LAST - 59 * DAY, LAST);
    const trend = region(dialog, '趨勢');
    const slider = trend.getByRole('slider');
    // 圖與圖下面那一行都在畫面裡，滑鼠才按得到。
    await trend.evaluate((node) => node.scrollIntoView({ block: 'end' }));
    const open = trend.getByRole('button', { name: /到對話檢索查看$/u });
    const box = (await slider.boundingBox())!;
    const at = (day: number): [number, number] => [
      box.x + (box.width / 60) * (day + 0.5),
      box.y + box.height / 2,
    ];
    // 第 57 格是有 6 題的那天。
    await page.mouse.move(...at(57));
    await trend.getByText(`${slashed(FIRST)}：6 次、2 人`).waitFor();
    await trend.getByText(/按一下或用左右鍵選到/u).waitFor();
    expect(await open.count()).toBe(0);
    await snap('hovered');
    await page.mouse.down();
    await page.mouse.up();
    await open.waitFor();
    await snap('picked');
    // 斜著移過別的日期。
    await page.mouse.move(...at(30), { steps: 10 });
    expect(await open.count()).toBe(0);
    const { x, y } = await trend.evaluate((node) => {
      const chart = node.querySelector('[role="slider"]')!.getBoundingClientRect();
      return { x: chart.left + 10, y: chart.bottom + 2 };
    });
    await page.mouse.move(x, y, { steps: 10 });
    await open.waitFor();
    const target = (await open.boundingBox())!;
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 5 });
    await page.mouse.down();
    await page.mouse.up();
    await dialog.getByText('6 題，在 2 段對話裡').waitFor();
    expect(await dialog.getByLabel('開始日期').inputValue()).toBe(dayOf(FIRST));
    expect(await dialog.getByLabel('結束日期').inputValue()).toBe(dayOf(FIRST));
  });
});

test('換日期、每週、每月：加起來等於總數；一個月放不下數字，指到、用鍵盤移到才寫', async () => {
  await eachMode(async (page, snap) => {
    const dialog = await openStats(page, BUYER);
    await dialog.getByRole('button', { name: '最近 30 天' }).click();
    const trend = region(dialog, '趨勢');
    const slider = trend.getByRole('slider');
    await dialog.getByRole('button', { name: '重新整理' }).waitFor();
    const total = Number(/(\d+)次/u.exec((await region(dialog, '提問次數').textContent())!)![1]);
    expect(total).toBeGreaterThan(10);
    if (page.viewportSize()!.width < 640) {
      await slider.focus();
      await page.keyboard.press('Home');
      for (let step = 24; step > 0; step -= 1) await page.keyboard.press('ArrowRight');
      await trend.getByText(`${slashed(FIRST)}：6 次、2 人`).waitFor();
      const box = (await slider.boundingBox())!;
      await slider.hover({ position: { x: box.width - 2, y: box.height / 2 } });
      await trend.getByText(new RegExp(`^${slashed(Date.now())}：`, 'u')).waitFor();
      await slider.click({ position: { x: (box.width / 30) * 24.5, y: box.height / 2 } });
      await trend.scrollIntoViewIfNeeded();
      await snap('dense');
      expect(await drill(dialog, trend.getByRole('button', { name: /到對話檢索查看/u }))).toBe(6);
      await back(dialog);
      await numbers(dialog);
    }
    for (const [grain, name] of [
      ['每週', 'week'],
      ['每月', 'month'],
    ] as const) {
      await trend.getByRole('button', { name: grain }).click();
      const names = await trend
        .getByRole('listitem')
        .getByRole('button')
        .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('aria-label')!));
      const sum = names.reduce((all, each) => all + Number(/：(\d+) 次/u.exec(each)![1]), 0);
      expect(sum).toBe(total);
      await trend.scrollIntoViewIfNeeded();
      await snap(name);
    }
  });
});

test('算不出來的四種情況：各說原因，不寫 0', async () => {
  await writeLog('plain', ALICE.id, FIRST - 20 * DAY, [{ ask: '沒貼標籤的', reply: '好' }]);
  await eachMode(async (page, snap) => {
    const dialog = await openStats(page, BUYER);
    // 出廠沒帶 --live，標籤功能是關的。
    await dialog.getByText('標籤功能已關閉。已經有標籤的照算。').waitFor();
    await custom(dialog, FIRST - 20 * DAY, FIRST - 20 * DAY);
    await expect
      .poll(() => region(dialog, '無法回答率').textContent())
      .toBe('無法回答率還沒有資料可以算');
    expect(await region(dialog, '常見問題').textContent()).toMatch(/還沒有資料可以算/u);
    await snap('no-labels');

    await page.route('**/admin/usage-stats*', (route) =>
      route.fulfill({ json: { state: 'building', done: 312, total: 1000 } }),
    );
    await dialog.getByRole('button', { name: '最近 30 天' }).click();
    await dialog.getByText('整理中（312／1000 段）。').waitFor();
    expect(await dialog.getByRole('region').count()).toBe(0);
    await snap('building');
    await page.unroute('**/admin/usage-stats*');
    await numbers(dialog);
  });
});

test('有對話讀不了：寫明幾段；那段期間只有它時不寫 0 次', async () => {
  // 中間少一顆事件。
  await writeLog('broken', ALICE.id, FIRST - 40 * DAY, [{ ask: '壞的', reply: '好' }], 'gap');
  await eachMode(async (page, snap) => {
    const dialog = await openStats(page, BUYER);
    await dialog.getByText('有 1 段對話讀不了，可能沒有算進來。').waitFor();
    await snap('unreadable');
    await custom(dialog, FIRST - 40 * DAY, FIRST - 40 * DAY);
    await dialog.getByText('讀得到的對話裡，這段期間沒有人提問。').waitFor();
    expect(await dialog.getByRole('region').count()).toBe(0);
    await snap('unreadable-only');
  });
});

test('一般使用者拿不到；帶關鍵字或使用者一律拒絕', async () => {
  const ask = async (account: Account, query: string) => {
    const page = await (await browser.newContext()).newPage();
    await signIn(page, serve.url, account);
    const url = new URL(`admin/usage-stats${query}`, serve.url).href;
    const response = await page.request.get(url, {
      headers: { 'content-type': 'application/json' },
    });
    return response.status();
  };
  expect(await ask(ALICE, '')).toBe(403);
  expect(await ask(BUYER, '')).toBe(200);
  expect(await ask(BUYER, '?keyword=x')).toBe(400);
  expect(await ask(BUYER, `?owners=${ALICE.id}`)).toBe(400);
});
