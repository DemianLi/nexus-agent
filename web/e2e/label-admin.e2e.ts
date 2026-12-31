/**
 * 管理員維護標籤、補貼漏掉的題目（#4657），在真的 serve 上：帶 `--live`、每輪標籤開著，模型是本機的假端點。
 * 舊對話直接寫進 serve 的 home。`NEXUS_E2E_SHOTS` 有設就每種寬度、亮暗各截一組。
 */

import { chromium, type Browser, type Locator, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, expect, test } from 'vitest';

import { closePages } from './close-pages';
import { startFakeModel, type FakeModel } from './fake-model';
import { E2E_ACCOUNT, startE2eServe, type E2eServe } from './serve';
import { shot } from './shot';
import { openFromTopBar } from './top-bar';
import { logWriter, makeAccounts, say, signIn, type Account, type WriteLog } from './usage-seed';

const FULL = process.env.NEXUS_E2E_SHOTS !== undefined;
const WIDTHS = FULL ? ([375, 1280] as const) : ([1280] as const);
const SCHEMES = FULL ? (['light', 'dark'] as const) : (['light'] as const);

const BUYER = { id: 'label-buyer', password: 'label-buyer-password' } as const;
const ALICE = { id: 'label-alice', password: 'label-alice-password' } as const;
const DAY = 86_400_000;
const LABELS_ON =
  '- id: thread-title-llm\n  disabled: true\n- id: turn-label-llm\n  disabled: false\n';

let browser: Browser;
let model: FakeModel;
let serve: E2eServe;
let writeLog: WriteLog;
/** 每一條測試用自己的一天，日期條件一選就只剩它放的題目。 */
let next = Date.parse(
  `${new Date(Date.now() - 200 * DAY).toISOString().slice(0, 10)}T12:00:00+08:00`,
);
const day = (): number => (next += DAY);
const dayOf = (at: number): string => new Date(at + 8 * 3_600_000).toISOString().slice(0, 10);

beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  model = await startFakeModel();
  serve = await startE2eServe([], LABELS_ON, undefined, undefined, model.baseUrl);
  await makeAccounts(serve, BUYER, [ALICE]);
  writeLog = await logWriter(browser, serve, ALICE);
});
afterAll(async () => {
  await serve?.close();
  await model?.close();
  await browser?.close();
});
afterEach(async () => {
  model.holdFrom(Number.POSITIVE_INFINITY);
  await closePages(browser);
});

const plain = (ask: string) => ({ ask, reply: '好' });
const other = (ask: string, topicsVersion: number) => ({
  ask,
  reply: '好',
  topics: ['other'],
  topicsVersion,
});

async function openStats(page: Page, at: number, account: Account = BUYER): Promise<Locator> {
  await signIn(page, serve.url, account);
  await openFromTopBar(page, '使用統計');
  const dialog = page.getByRole('dialog', { name: '使用統計' });
  await dialog.getByRole('button', { name: '自訂' }).click();
  await dialog.getByLabel('開始日期').fill(dayOf(at));
  await dialog.getByLabel('結束日期').fill(dayOf(at));
  return dialog;
}

const region = (dialog: Locator, name: string) => dialog.getByRole('region', { name });
const fill = (dialog: Locator) => region(dialog, '補貼標籤');
/** 排行的名稱與次數；開著「管理標籤」時底下這一頁是 `inert`，照樣讀。 */
const rank = (dialog: Locator) =>
  dialog
    .locator('tr')
    .evaluateAll((rows) =>
      rows.slice(1).map((row) => [...row.children].slice(0, 2).map((cell) => cell.textContent)),
    );
const topBox = (page: Page) => page.getByRole('dialog', { name: '管理標籤' });

async function newPage(width = 1280, scheme: 'light' | 'dark' = 'light'): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width, height: 800 },
    colorScheme: scheme,
    ...(FULL && { deviceScaleFactor: 2 }),
  });
  return context.newPage();
}

async function eachMode(
  run: (page: Page, snap: (name: string) => Promise<void>, mode: string) => Promise<void>,
): Promise<void> {
  for (const width of WIDTHS) {
    for (const scheme of SCHEMES) {
      const mode = `${String(width)}-${scheme}`;
      const page = await newPage(width, scheme);
      await run(page, (name) => shot(page, `labels-${name}-${mode}`), mode);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBe(0);
      await closePages(browser);
    }
  }
}

test('新增、改名、合併、解除合併、停用：排行的名稱與次數都跟著對，沒有送任何一題', async () => {
  const before = model.labeled.length;
  await eachMode(async (page, snap, mode) => {
    const at = day();
    await writeLog(`manage-${mode}`, ALICE.id, at, [
      { ask: '一', reply: '好', topics: ['policy'] },
      { ask: '二', reply: '好', topics: ['procedure', 'policy'] },
      { ask: '三', reply: '好', topics: ['procedure'] },
    ]);
    const dialog = await openStats(page, at);
    await expect
      .poll(() => rank(dialog))
      .toEqual([
        ['法規與政策', '2'],
        ['申辦流程', '2'],
      ]);
    await dialog.getByRole('button', { name: '管理標籤' }).click();
    const box = topBox(page);
    const act = (name: string) => box.getByRole('button', { name, exact: true });
    await box.getByRole('list', { name: '標籤清單' }).waitFor();
    await snap('list');

    await box.getByLabel('新增標籤').fill('其他');
    await act('新增').click();
    await box.getByText('「其他」是保留的名稱，請換一個。').waitFor();
    await box.getByLabel('新增標籤').fill(`薪資 ${mode}`);
    await act('新增').click();
    await act(`改名 薪資 ${mode}`).waitFor();

    await act('改名 法規與政策').click();
    await box.getByLabel('標籤名稱').fill('法規');
    await act('儲存').click();
    await act('合併 法規').click();
    const targets = box.getByRole('group', { name: '「法規」要併到哪一個？' });
    await targets.waitFor();
    await snap('merge');
    await targets.getByRole('button', { name: '申辦流程' }).click();
    await act('解除合併 法規').waitFor();
    // 底下的排行已經換了：併過去的算到申辦流程，同一題只算一次。
    await expect.poll(() => rank(dialog)).toEqual([['申辦流程', '3']]);
    await act('解除合併 法規').click();
    await act('停用 法規').click();
    await act('恢復 法規').waitFor();
    await expect
      .poll(() => rank(dialog))
      .toEqual([
        ['法規已停用', '2'],
        ['申辦流程', '2'],
      ]);
    await snap('disabled');
    // 還原給下一種寬度用。
    await act('恢復 法規').click();
    await act('改名 法規').click();
    await box.getByLabel('標籤名稱').fill('法規與政策');
    await act('儲存').click();
    await act(`停用 薪資 ${mode}`).click();
    await act(`恢復 薪資 ${mode}`).waitFor();
    await box.getByRole('button', { name: '關閉' }).click();
    await box.waitFor({ state: 'detached' });
    expect(
      await dialog
        .getByRole('button', { name: '管理標籤' })
        .evaluate((node) => node === document.activeElement),
    ).toBe(true);
  });
  expect(model.labeled.length).toBe(before);
});

/** 在同一個位置連按兩下，中間隔 `gap` 毫秒。`down` 是離鈕的上緣多遠，省略是正中間。 */
async function twice(page: Page, target: Locator, gap: number, down?: number): Promise<void> {
  const at = (await target.boundingBox())!;
  const point = [at.x + at.width / 2, at.y + (down ?? at.height / 2)] as const;
  await page.mouse.click(...point);
  await page.waitForTimeout(gap);
  await page.mouse.click(...point);
}

test.each([100, 200, 300])('隔 %s 毫秒連按兩下「停用」：只停用按的那一個', async (gap) => {
  const page = await newPage();
  const dialog = await openStats(page, day());
  await dialog.getByRole('button', { name: '管理標籤' }).click();
  const box = topBox(page);
  const off = box.getByRole('button', { name: '停用 法規與政策' });
  await off.waitFor();
  const before = await box.getByRole('button', { name: /^恢復 / }).count();
  await twice(page, off, gap);
  const restore = box.getByRole('button', { name: '恢復 法規與政策' });
  await restore.waitFor();
  await page.waitForTimeout(1_000);
  expect(await box.getByRole('button', { name: /^恢復 / }).count()).toBe(before + 1);
  // 還原給別的測試用。
  await restore.click();
  await off.waitFor();
});

test.each([200, 300])(
  '上一份的結果還在時，隔 %s 毫秒連按兩下「補貼」：開始了就不會馬上停',
  async (gap) => {
    const at = day();
    await writeLog(`twice-${String(gap)}`, ALICE.id, at, [plain('甲'), plain('乙'), plain('丙')]);
    const page = await newPage();
    const dialog = await openStats(page, at);
    const start = fill(dialog).getByRole('button', { name: '補貼 3 題' });
    await start.waitFor();
    // 先留一份停掉的結果。
    model.holdFrom(model.labeled.length + 1);
    await start.click();
    await fill(dialog).getByRole('button', { name: '停止補貼' }).click();
    await fill(dialog).getByText('已停止：做了 0／3 題').waitFor();
    await start.waitFor();
    await page.waitForTimeout(1_000);
    model.holdFrom(Number.POSITIVE_INFINITY);
    model.holdFrom(model.labeled.length + 1);
    await start.scrollIntoViewIfNeeded();
    // 開始之後少了「會送幾次」那一行，「停止補貼」往上移，蓋住這顆鈕的上緣。
    await twice(page, start, gap, 4);
    await fill(dialog).getByText('補貼中：做到 0／3 題').waitFor();
    await page.waitForTimeout(1_000);
    expect(await fill(dialog).getByText('補貼中：做到 0／3 題').count()).toBe(1);
    model.holdFrom(Number.POSITIVE_INFINITY);
    await fill(dialog).getByText('上次補貼完成：3／3 題').waitFor();
  },
);

test('兩個管理員同時改同一個：後送的看到剛被改過與現在的內容，前一個的還在', async () => {
  const at = day();
  const [first, second] = await Promise.all([newPage(), newPage()]);
  for (const [page, account] of [
    [first, BUYER],
    [second, E2E_ACCOUNT],
  ] as const) {
    const dialog = await openStats(page, at, account);
    await dialog.getByRole('button', { name: '管理標籤' }).click();
    await topBox(page).getByRole('list', { name: '標籤清單' }).waitFor();
  }
  await topBox(first).getByRole('button', { name: '改名 一般知識' }).click();
  await topBox(first).getByLabel('標籤名稱').fill('常識');
  await topBox(first).getByRole('button', { name: '儲存' }).click();
  await topBox(first).getByRole('button', { name: '改名 常識' }).waitFor();
  await topBox(second).getByRole('button', { name: '停用 一般知識' }).click();
  await topBox(second).getByText('這個標籤剛被別人改過，這次沒有改。下面是現在的內容。').waitFor();
  await topBox(second).getByRole('button', { name: '停用 常識' }).waitFor();
  await shot(second, 'labels-conflict');
});

test('從「其他」新增、先看到次數再補貼、停止；關掉網頁再開進度還在', async () => {
  await eachMode(async (page, snap, mode) => {
    const at = day();
    // 貼的時候就是現在這一版清單：還沒新增標籤之前不必重貼。
    const peek = await newPage();
    await signIn(peek, serve.url, BUYER);
    const topics = await peek.request.get(new URL('/admin/turn-topics', serve.url).href, {
      headers: { 'content-type': 'application/json' },
    });
    const { version } = (await topics.json()) as { version: number };
    await peek.context().close();
    await writeLog(`fill-${mode}`, ALICE.id, at, [
      plain('漏掉的一'),
      plain('漏掉的二'),
      plain('漏掉的三'),
      other('貼成其他的', version),
    ]);
    let dialog = await openStats(page, at);
    await fill(dialog).getByText('會送 3 次：未標記 3 題。').waitFor();
    await region(dialog, '常見問題')
      .getByRole('button', { name: /^其他 1 題/u })
      .click();
    await dialog.getByText('1 題，在 1 段對話裡').waitFor();
    await dialog.getByLabel('新增標籤').fill(`出差 ${mode}`);
    await dialog.getByRole('button', { name: '新增', exact: true }).click();
    await dialog.getByText(`已新增「出差 ${mode}」`).waitFor();
    await dialog.getByLabel('新增標籤').scrollIntoViewIfNeeded();
    await snap('beside-other');

    await dialog.getByRole('tab', { name: '統計' }).click();
    await fill(dialog).getByText('會送 4 次：未標記 3 題、重貼「其他」1 題。').waitFor();
    await fill(dialog).scrollIntoViewIfNeeded();
    await snap('before');
    const sent = model.labeled.length;
    model.holdFrom(sent + 2);
    await fill(dialog).getByRole('button', { name: '補貼 4 題' }).click();
    await fill(dialog).getByText('補貼中：做到 1／4 題').waitFor();
    // 停在第二題：後面的都還沒送。
    await expect.poll(() => model.labeled.length).toBe(sent + 2);
    await fill(dialog).scrollIntoViewIfNeeded();
    await snap('running');

    // 關掉網頁再開：進度向 serve 問，別的日期也看得到。
    await page.reload();
    await openFromTopBar(page, '使用統計');
    dialog = page.getByRole('dialog', { name: '使用統計' });
    await fill(dialog).getByText('補貼中：做到 1／4 題').waitFor();
    await fill(dialog).getByRole('button', { name: '停止補貼' }).click();
    await fill(dialog).getByText('已停止：做了 1／4 題').waitFor();
    await fill(dialog).scrollIntoViewIfNeeded();
    await snap('stopped');
    model.holdFrom(Number.POSITIVE_INFINITY);
    expect(model.labeled.length).toBe(sent + 2);
  });
});

test('補貼做完：統計與檢索的數字都換成新的；補貼途中新問的題目照樣貼得上', async () => {
  const at = day();
  await writeLog('done', ALICE.id, at, [plain('甲'), plain('乙'), plain('丙')]);
  const page = await newPage();
  const dialog = await openStats(page, at);
  await region(dialog, '常見問題')
    .getByRole('button', { name: /^未標記 3 題/u })
    .click();
  await dialog.getByText('3 題，在 1 段對話裡').waitFor();
  await dialog.getByRole('tab', { name: '統計' }).click();
  const sent = model.labeled.length;
  model.answerWith('document');
  model.holdFrom(sent + 2);
  await fill(dialog).getByRole('button', { name: '補貼 3 題' }).click();
  await fill(dialog).getByText('補貼中：做到 1／3 題').waitFor();

  const asking = await newPage();
  await signIn(asking, serve.url, ALICE);
  model.holdFrom(Number.POSITIVE_INFINITY);
  await say(asking, '補貼途中新問的');
  await expect
    .poll(() => model.labeled.slice(sent), { timeout: 15_000 })
    .toContain('補貼途中新問的');

  await fill(dialog).getByText('上次補貼完成：3／3 題').waitFor();
  await fill(dialog).getByText('這段期間沒有要補的題目。').waitFor();
  await expect.poll(() => rank(dialog)).toEqual([['文書與公文', '3']]);
  expect(await region(dialog, '常見問題').textContent()).toContain('有0題未標記');
  // 剛才那次「未標記」的檢索，換回去就照原樣再查一次。
  await dialog.getByRole('tab', { name: '對話檢索' }).click();
  await dialog.getByText('沒有符合的題目。').waitFor();
  await dialog.getByText('統計之後有更新，統計那時是 3 題。').waitFor();
  model.answerWith('policy');
});

test('標籤功能關著：鈕不能按，說明原因；清單照樣改得了', async () => {
  const off = await startE2eServe([{ content: '收到。' }]);
  await makeAccounts(off, BUYER, [ALICE]);
  const write = await logWriter(browser, off, ALICE);
  const at = day();
  await write('off', ALICE.id, at, [plain('一'), plain('二')]);
  await closePages(browser);
  const live = serve;
  serve = off;
  try {
    await eachMode(async (page, snap) => {
      const dialog = await openStats(page, at);
      const button = fill(dialog).getByRole('button', { name: '補貼 2 題' });
      await button.waitFor();
      expect(await button.isDisabled()).toBe(true);
      await fill(dialog).getByText('標籤功能已關閉，不能補貼。').waitFor();
      await fill(dialog).scrollIntoViewIfNeeded();
      await snap('off');
      await dialog.getByRole('button', { name: '管理標籤' }).click();
      await topBox(page).getByRole('button', { name: '停用 文書與公文' }).waitFor();
    });
  } finally {
    serve = live;
  }
});
