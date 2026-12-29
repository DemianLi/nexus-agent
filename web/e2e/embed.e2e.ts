/**
 * 嵌入版 `<nexus-chat>` 的真瀏覽器 e2e：Vue 測試頁（`embed-demo/`）放上元件，元件由 serve 供應（`dist/embed.js`），
 * 模型換成腳本（`serve.ts`）。一般回覆、核准、反問、新對話四個情境，外加情境標籤、樣式不外洩、焦點在 shadow root 裡，以及跟宿主頁的 3D 模型同時操作。
 * 元件打 `/embed` 底下的路徑、送出時附上選取，獨立頁面開的對話在元件裡打不開。
 *
 * 測試頁不進 `dist`：`beforeAll` 建到暫存目錄，開在 serve 同一個來源上（`gotoDemo`），跟宿主頁經同源反向代理
 * 接上 serve 的部署一樣同源（地圖 #2365 第 5 點）。經 `gotoDemo` 開的頁面，收尾時核對下行走了 mux、沒有退回 SSE。
 * 設 `NEXUS_E2E_SHOTS=<目錄>` 時，呼叫 `shot` 的情境存截圖。
 */
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, type Browser, type Page } from 'playwright-core';
import { build } from 'vite';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe as describeAll,
  expect,
  test as testAll,
} from 'vitest';

import { THREADS_PATH } from '@nexus/wire';
import { EMBED_UNAUTHORIZED_TEXT } from '../src/shared/connection/embed-unauthorized';

import { launchWithClassicScrollbars } from './classic-scrollbar';
import { startE2eServe, SUBMIT_RECORD_ROW, type E2eServe, type ScriptTurn } from './serve';
import { shot as saveShot } from './shot';

/**
 * 量測用（`NEXUS_MEASURE_SPLIT=1`）：續期那一條改由 `embed-renew.e2e.ts` 跑。那個檔 import 這一份，這裡照現在是哪個檔決定登記哪些；
 * 沒開時全部登記。
 */
const SPLIT_SUITE = '換票登入（#2370）';
const SPLIT_TEST =
  '同一個人續期、舊 cookie 過期之後：下行沒斷，狀態列沒說重新連線，歷史沒重讀，回覆從原本那條 socket 進來（#2484）';
const split = process.env.NEXUS_MEASURE_SPLIT === '1';
const inSplitFile = expect.getState().testPath?.endsWith('/embed-renew.e2e.ts') === true;
function describe(name: string, body: () => void): void {
  if (!split || !inSplitFile || name === SPLIT_SUITE) describeAll(name, body);
}
function test(name: string, body: () => Promise<void>, timeout?: number): void {
  if (!split || (name === SPLIT_TEST) === inSplitFile) testAll(name, body, timeout);
}

const DEMO_CONFIG = fileURLToPath(new URL('../embed-demo/vite.config.ts', import.meta.url));
const TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

let browser: Browser;
let demo: string;
let serve: E2eServe | undefined;

beforeAll(async () => {
  demo = await mkdtemp(join(tmpdir(), 'nexus-embed-demo-'));
  await build({ configFile: DEMO_CONFIG, logLevel: 'warn', build: { outDir: demo } });
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});

afterAll(async () => {
  await browser.close();
  await rm(demo, { recursive: true, force: true });
});

afterEach(async () => {
  // 收 serve 之前看：收掉之後 socket 斷了，元件會重連、退回 SSE。
  const seen = [...downstreams.values()];
  downstreams.clear();
  try {
    for (const downstream of seen) {
      expect(downstream.socketErrors).toEqual([]);
      expect(downstream.sse).toEqual([]);
      expect(downstream.frames).toBeGreaterThan(0);
    }
  } finally {
    await serve?.close();
    serve = undefined;
  }
});

/**
 * 起一台 serve，用 e2e 帳號登入，再開同源的 Vue 測試頁。
 *
 * @param beforeDemo - 登入之後、開測試頁之前在同一頁做的事（例如先在獨立頁面講一句）。
 * @param extraRows - 交給 `startE2eServe` 的額外 patch 列。
 */
async function openDemo(
  turns: readonly ScriptTurn[],
  viewport = { width: 1100, height: 760 },
  beforeDemo?: (page: Page) => Promise<void>,
  extraRows?: string,
  chrome = browser,
): Promise<Page> {
  serve = await startE2eServe(turns, `${SUBMIT_RECORD_ROW}${extraRows ?? ''}`);
  const page = await chrome.newPage({ viewport });
  await serve.signIn(page);
  await page.goto(serve.url);
  await beforeDemo?.(page);
  await gotoDemo(page, new URL(serve.url).origin);
  return page;
}

/** {@link gotoDemo} 開過的頁面上，元件的下行走了哪條路。 */
interface Downstream {
  /** 元件的 mux socket 收到的訊框數。 */
  frames: number;
  /** 元件的 mux socket 上 Playwright 回報的 `socketerror`。 */
  readonly socketErrors: string[];
  /** 退回 SSE 的下行請求（`POST /embed/threads/<id>/stream`）。 */
  readonly sse: string[];
}

const downstreams = new Map<Page, Downstream>();

/**
 * 開 Vue 測試頁，等到元件註冊好。文件是 serve 供應的 `/livez`，載入之後整份寫成測試頁的 HTML（帶 doctype，標準模式），
 * 只有測試頁的資源經 `page.route` 供應。init script 每次載入 `/livez` 都寫，重新整理之後照樣是測試頁。
 *
 * 文件不能用 `page.route` 交：那份文件連 loopback 的 WebSocket 會被 Chrome 的 Local Network Access 檢查擋下
 * （`ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`），下行全退回 SSE。
 */
async function gotoDemo(page: Page, origin: string): Promise<void> {
  await page.route(`${origin}/vue-demo/assets/**`, async (route) => {
    const file = join(demo, new URL(route.request().url()).pathname.replace(/^\/vue-demo\//u, ''));
    await route.fulfill({
      body: await readFile(file),
      contentType: TYPES[extname(file)] ?? 'application/octet-stream',
    });
  });
  await page.addInitScript(
    (html) => {
      if (location.pathname !== '/livez') return;
      document.addEventListener('DOMContentLoaded', () => {
        // `document.write` 寫進去的 module script 不保證會跑；留著它、close 之後再換一支新建的，負載高時遇過 Vue 找不到 `#app`。
        // 所以寫入前先拿掉，等文件解析完再用新建的元素加回 head（新建的 module script 一載完就跑，不等解析）。
        const parsed = new DOMParser().parseFromString(html, 'text/html');
        const scripts = [...parsed.querySelectorAll('script')];
        for (const script of scripts) script.remove();
        document.open();
        document.write(`<!doctype html>${parsed.documentElement.outerHTML}`);
        document.close();
        const run = () => {
          for (const written of scripts) {
            const script = document.createElement('script');
            for (const { name, value } of written.attributes) script.setAttribute(name, value);
            document.head.append(script);
          }
        };
        if (document.readyState === 'loading') {
          document.addEventListener('DOMContentLoaded', run, { once: true });
        } else run();
      });
    },
    await readFile(join(demo, 'index.html'), 'utf8'),
  );
  const downstream: Downstream = { frames: 0, socketErrors: [], sse: [] };
  downstreams.set(page, downstream);
  page.on('websocket', (socket) => {
    if (!socket.url().endsWith('/embed/threads/mux')) return;
    socket.on('framereceived', () => {
      downstream.frames += 1;
    });
    socket.on('socketerror', (error) => downstream.socketErrors.push(error));
  });
  page.on('request', (request) => {
    const { pathname } = new URL(request.url());
    if (/^\/embed\/threads\/[^/]+\/stream$/u.test(pathname)) downstream.sse.push(pathname);
  });
  await page.goto(`${origin}/livez`);
  await defined(page);
  expect(await page.evaluate(() => document.compatMode)).toBe('CSS1Compat');
}

async function defined(page: Page): Promise<void> {
  await expect
    .poll(() => page.evaluate(() => customElements.get('nexus-chat') !== undefined))
    .toBe(true);
}

function chat(page: Page) {
  return page.locator('nexus-chat');
}

function transcript(page: Page) {
  return chat(page).getByRole('log');
}

async function send(page: Page, text: string): Promise<void> {
  await chat(page).getByRole('textbox', { name: '要說的話' }).fill(text);
  await chat(page).getByRole('button', { name: '送出', exact: true }).click();
}

async function settled(page: Page): Promise<void> {
  await expect
    .poll(() => chat(page).getByRole('status').first().textContent(), { timeout: 30_000 })
    .toBe('就緒');
}

/** shadow root 裡聚焦的那個元素：`data-slot`，沒有就是標籤名。焦點不在 shadow root 裡是 `null`。 */
function focused(page: Page): Promise<string | null> {
  return page.evaluate(() => {
    const active = document.querySelector('nexus-chat')?.shadowRoot?.activeElement;
    return active === null || active === undefined
      ? null
      : (active.getAttribute('data-slot') ?? active.tagName.toLowerCase());
  });
}

/** 測試頁的 3D 模型（`embed-demo/ModelView.vue`）目前的視角。 */
function view(page: Page): Promise<{ yaw: number; pitch: number; distance: number }> {
  return page.evaluate(() => window.__model!.view());
}

/** 設備在模型上的位置（頂面中心，視窗座標）。 */
function devicePoint(page: Page, id: string): Promise<{ x: number; y: number }> {
  return page.evaluate((device) => window.__model!.point(device), id);
}

/** 這支的截圖一律等元件 shadow root 裡的動畫；開在獨立頁面時找不到元件，不等。 */
function shot(page: Page, name: string): Promise<void> {
  return saveShot(page, name, 'nexus-chat');
}

async function moveIntoCornerBox(page: Page): Promise<void> {
  await page.evaluate(() => {
    const box = document.createElement('div');
    box.id = 'corner';
    box.style.cssText =
      'position:fixed;right:20px;bottom:20px;width:380px;height:600px;display:flex;flex-direction:column;overflow:hidden;background:#fff;z-index:10';
    const header = document.createElement('div');
    header.style.cssText = 'flex:none;height:44px';
    header.textContent = '智慧客服';
    const element = document.querySelector('nexus-chat') as HTMLElement;
    element.style.cssText = 'flex:1;min-height:0';
    box.append(header, element);
    document.body.append(box);
  });
}

async function animationsDone(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document
            .querySelector('nexus-chat')!
            .shadowRoot!.getAnimations()
            .filter(
              (animation) =>
                animation.playState === 'running' &&
                animation.timeline instanceof DocumentTimeline &&
                animation.effect?.getTiming().iterations !== Infinity,
            ).length,
      ),
    )
    .toBe(0);
}

async function cornerLayout(page: Page) {
  await animationsDone(page);
  return page.evaluate(() => {
    const element = document.querySelector('nexus-chat')!;
    const root = element.shadowRoot!;
    const column = root.querySelector('.nexus-app > div')!;
    let bottom: Element = root.querySelector('[data-slot="pending-panel"]')!;
    while (bottom.parentElement !== column) bottom = bottom.parentElement!;
    const box = document.querySelector('#corner')!;
    const params = root.querySelector('[aria-label="要執行的內容"]')!;
    const approve = [...root.querySelectorAll('[data-testid="approval-card"] button')].find(
      (button) => button.textContent === '全部核准',
    )!;
    const rect = (node: Element) => node.getBoundingClientRect();
    return {
      elementHeight: rect(element).height,
      bottomHeight: rect(bottom).height,
      bottomOverflow: rect(bottom).bottom - rect(element).bottom,
      transcriptHeight: root.querySelector('[aria-label="對話訊息"]')!.clientHeight,
      boxScrollTop: box.scrollTop,
      headerOffset: rect(box.firstElementChild!).top - rect(box).top,
      cardHeight: rect(root.querySelector('[data-testid="approval-card"]')!).height,
      paramsHidden: params.scrollHeight - params.clientHeight,
      capRatio: parseFloat(getComputedStyle(params).maxHeight) / rect(element).height,
      approveBelow: rect(approve).bottom - rect(element).bottom,
    };
  });
}

describe('Vue 頁面裡的 <nexus-chat>', () => {
  test('一般回覆串完；情境標籤跟著宿主頁的選取；宿主頁的樣式進不來', async () => {
    const reply = '這是從 serve 串過來的腳本回覆。';
    const page = await openDemo([{ content: reply, tokenDelayMs: 20 }]);
    await page.getByRole('button', { name: 'A-12 冷卻泵' }).click();
    await expect.poll(() => chat(page).getByText('目前選取：A-12 冷卻泵').count()).toBe(1);
    await send(page, '這台現在的溫度？');
    await expect.poll(() => transcript(page).getByText(reply).count(), { timeout: 30_000 }).toBe(1);
    await settled(page);
    // 宿主頁把所有 button 塗成橘底、所有 p 寫成橘字；元件裡的不受影響。
    const colors = await page.evaluate(() => {
      const root = document.querySelector('nexus-chat')?.shadowRoot;
      const button = root?.querySelector('button');
      const paragraph = root?.querySelector('p');
      return [
        button === null || button === undefined ? null : getComputedStyle(button).backgroundColor,
        paragraph === null || paragraph === undefined ? null : getComputedStyle(paragraph).color,
      ];
    });
    expect(colors).not.toContain('rgb(194, 65, 12)');
    expect(colors).not.toContain(null);
    // 字型在 document 層註冊（shadow root 裡的 `@font-face` 不生效）：介面字型真的載入了。
    await expect
      .poll(() => page.evaluate(() => document.fonts.check('13px "Geist Variable"')))
      .toBe(true);
    await shot(page, 'reply-light');
    await page.getByRole('combobox', { name: '主題' }).selectOption('dark');
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document
              .querySelector('nexus-chat')
              ?.shadowRoot?.querySelector('.nexus-root')
              ?.classList.contains('dark') ?? false,
        ),
      )
      .toBe(true);
    // 亮暗只掛在元件裡，不改宿主頁的 `<html>`。
    expect(await page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(
      false,
    );
    await shot(page, 'reply-dark');
  });

  test('工具畫的圖直接顯示在元件的回答裡：折線圖與流程圖依序出現，選單下載 SVG、點圖看原尺寸（#3302）', async () => {
    const page = await openDemo([
      {
        content: '圖在下面。',
        toolCalls: [
          {
            name: 'diagram',
            args: {
              type: 'line',
              title: '月趨勢',
              data: { labels: ['1月', '2月', '3月'], series: [{ name: 'A', values: [3, 5, 4] }] },
            },
          },
          {
            name: 'diagram',
            args: {
              type: 'flow',
              title: '申請流程',
              data: {
                nodes: [
                  { id: 'a', label: '開始', shape: 'terminal' },
                  { id: 'b', label: '結束', shape: 'terminal' },
                ],
                edges: [{ from: 'a', to: 'b' }],
              },
            },
          },
        ],
      },
      { content: '圖畫好了。' },
    ]);
    await send(page, '畫趨勢與流程');
    const figures = chat(page).getByTestId('figure');
    await expect.poll(() => figures.count(), { timeout: 30_000 }).toBe(2);
    await settled(page);
    expect(await figures.nth(0).getAttribute('aria-label')).toBe('圖：月趨勢');
    expect(await figures.nth(1).getAttribute('aria-label')).toBe('圖：申請流程');
    const image = figures.nth(0).getByTestId('figure-image');
    expect(await image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
    for (const index of [0, 1]) {
      const [card, img] = await Promise.all([
        figures.nth(index).boundingBox(),
        figures.nth(index).getByTestId('figure-image').boundingBox(),
      ]);
      expect(img!.width).toBeLessThanOrEqual(card!.width + 1);
      expect(Math.abs(img!.x + img!.width / 2 - (card!.x + card!.width / 2))).toBeLessThanOrEqual(
        1,
      );
    }
    await shot(page, 'figure-embed-inline');
    await figures.nth(0).getByRole('button', { name: '「月趨勢」的選項' }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      chat(page).getByRole('button', { name: '下載 SVG' }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('月趨勢.svg');
    await figures.nth(0).getByRole('button', { name: '看原圖：月趨勢' }).click();
    await chat(page).getByTestId('figure-image-full').waitFor();
  });

  test('核准中斷，按核准後這一輪結束，焦點回到輸入框', async () => {
    const page = await openDemo([
      {
        content: '我把這一筆寫進去。',
        toolCalls: [
          { name: 'submit_record', args: { file_path: '/visitors.csv', record: { 姓名: '阿明' } } },
        ],
      },
      { content: '已經寫進 /visitors.csv。' },
    ]);
    await send(page, '幫我登記阿明');
    const approval = chat(page).getByRole('region', { name: '等待核准：submit_record' });
    const approve = approval.getByRole('button', { name: '全部核准' });
    await expect.poll(() => approve.count(), { timeout: 30_000 }).toBe(1);
    await shot(page, 'approval-pending');
    await approve.click();
    await expect
      .poll(() => transcript(page).getByText('已經寫進 /visitors.csv。').count(), {
        timeout: 30_000,
      })
      .toBe(1);
    await expect.poll(() => approval.count(), { timeout: 30_000 }).toBe(0);
    await settled(page);
    await expect.poll(() => focused(page)).toBe('textarea');
    await shot(page, 'approval-done');
  });

  test('380×600 的框裡出長參數核准卡：不撐破元件、對話區留得住、卡高只跟框走', async () => {
    const note = '將冰水出水溫度由 7.0 調整為 7.5 °C，同時依時段分三段調整送風量。'.repeat(8);
    const record = Object.fromEntries(
      Array.from({ length: 12 }, (_, index) => [`參數${index + 1}`, index === 0 ? note : '值']),
    );
    const page = await openDemo(
      [
        {
          content: '這次的設定變更比較多，請確認。',
          toolCalls: [{ name: 'submit_record', args: { file_path: '/visitors.csv', record } }],
        },
        { content: '好。' },
      ],
      { width: 1100, height: 1000 },
    );
    await moveIntoCornerBox(page);
    await send(page, '幫我調整設定');
    const approve = chat(page).getByRole('button', { name: '全部核准' });
    await expect.poll(() => approve.count(), { timeout: 30_000 }).toBe(1);

    const cardHeights: number[] = [];
    for (const height of [1000, 700]) {
      await page.setViewportSize({ width: 1100, height });
      await shot(page, `approval-corner-${height}`);
      const layout = await cornerLayout(page);
      expect.soft(layout.bottomHeight).toBeLessThanOrEqual(layout.elementHeight);
      expect.soft(layout.bottomOverflow).toBeLessThanOrEqual(0.5);
      expect.soft(layout.transcriptHeight).toBeGreaterThanOrEqual(120);
      expect.soft(layout.boxScrollTop).toBe(0);
      expect.soft(layout.headerOffset).toBe(0);
      expect.soft(layout.approveBelow).toBeLessThanOrEqual(0);
      expect.soft(layout.capRatio).toBeCloseTo(0.4, 3);
      expect.soft(layout.paramsHidden).toBeGreaterThan(0);
      cardHeights.push(layout.cardHeight);
    }
    expect(cardHeights[1]).toBeCloseTo(cardHeights[0]!, 1);

    await page.evaluate(
      () => (document.querySelector<HTMLElement>('#corner')!.style.height = '500px'),
    );
    await shot(page, 'approval-corner-short');
    const short = await cornerLayout(page);
    expect(short.transcriptHeight).toBe(120);
    expect(short.bottomOverflow).toBeLessThanOrEqual(0.5);
    expect(short.approveBelow).toBeLessThanOrEqual(0);
    expect(short.boxScrollTop).toBe(0);

    // 不用 `scrollIntoViewIfNeeded`：它連 `overflow: hidden` 都捲得動，看不出人捲不捲得到。
    // 框先往上移：貼著視窗下緣時，headless Chrome 的滾輪捲不動這一格。
    await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>('#corner')!;
      box.style.height = '300px';
      box.style.bottom = 'auto';
      box.style.top = '20px';
    });
    await chat(page).getByTestId('pending-head').hover();
    await page.mouse.wheel(0, 2000);
    await expect.poll(async () => (await cornerLayout(page)).approveBelow).toBeLessThanOrEqual(0.5);
    await shot(page, 'approval-corner-tiny');
    expect((await cornerLayout(page)).boxScrollTop).toBe(0);
    await approve.click();
    await expect.poll(() => approve.count(), { timeout: 30_000 }).toBe(0);
  });

  test('380×600 的框裡出長提問面板：留在元件裡，送出鈕看得到', async () => {
    const options = Array.from({ length: 12 }, (_, index) => ({
      label: `選項 ${index + 1}：${'很長的說明文字'.repeat(6)}`,
    }));
    const page = await openDemo(
      [
        {
          content: '先確認一下。',
          toolCalls: [
            {
              name: 'ask_user_question',
              args: { questions: [{ id: 'device', question: '你問的是哪一台？', options }] },
            },
          ],
        },
        { content: '好。' },
      ],
      { width: 1100, height: 1000 },
    );
    await moveIntoCornerBox(page);
    await send(page, '那台的狀態？');
    const panel = chat(page).getByRole('region', { name: '有 1 個問題要你回答' });
    await expect.poll(() => panel.count(), { timeout: 30_000 }).toBe(1);
    await animationsDone(page);
    await shot(page, 'question-corner');
    const layout = await page.evaluate(() => {
      const element = document.querySelector('nexus-chat')!;
      const root = element.shadowRoot!;
      const bounds = element.getBoundingClientRect();
      const stage = root.querySelector('[data-slot="pending-panel"] .motion-resize')!;
      const submit = [...root.querySelectorAll('[data-slot="pending-panel"] button')].find(
        (button) => button.textContent === '送出答案',
      )!;
      return {
        submitBelow: submit.getBoundingClientRect().bottom - bounds.bottom,
        headAbove:
          bounds.top -
          root.querySelector('[data-testid="pending-head"]')!.getBoundingClientRect().top,
        capRatio: parseFloat(getComputedStyle(stage).maxHeight) / bounds.height,
        transcriptHeight: root.querySelector('[aria-label="對話訊息"]')!.clientHeight,
        boxScrollTop: document.querySelector('#corner')!.scrollTop,
      };
    });
    expect(layout.submitBelow).toBeLessThanOrEqual(0);
    expect(layout.headAbove).toBeLessThanOrEqual(0);
    expect(layout.capRatio).toBeCloseTo(0.55, 3);
    expect(layout.transcriptHeight).toBeGreaterThanOrEqual(120);
    expect(layout.boxScrollTop).toBe(0);

    await page.evaluate(
      () => (document.querySelector<HTMLElement>('#corner')!.style.height = '440px'),
    );
    await expect
      .poll(() =>
        page.evaluate(() => {
          const element = document.querySelector('nexus-chat')!;
          const root = element.shadowRoot!;
          const submit = [...root.querySelectorAll('[data-slot="pending-panel"] button')].find(
            (button) => button.textContent === '送出答案',
          )!;
          return {
            submitBelow: Math.max(
              0,
              submit.getBoundingClientRect().bottom - element.getBoundingClientRect().bottom,
            ),
            transcriptHeight: root.querySelector('[aria-label="對話訊息"]')!.clientHeight,
          };
        }),
      )
      .toEqual({ submitBelow: 0, transcriptHeight: 120 });
    await shot(page, 'question-corner-short');
  });

  test('反問：選了答案送出，模型接著回', async () => {
    const page = await openDemo(
      [
        {
          content: '先確認一下。',
          toolCalls: [
            {
              name: 'ask_user_question',
              args: {
                questions: [
                  {
                    id: 'device',
                    question: '你問的是哪一台？',
                    options: [{ label: 'A-12 冷卻泵' }, { label: 'B-07 壓縮機' }],
                  },
                ],
              },
            },
          ],
        },
        { content: '好，查 B-07 壓縮機。' },
      ],
      { width: 420, height: 760 },
    );
    await send(page, '那台的狀態？');
    const panel = chat(page).getByRole('region', { name: '有 1 個問題要你回答' });
    await expect.poll(() => panel.count(), { timeout: 30_000 }).toBe(1);
    // 輸入框被面板換掉，焦點交給面板宣告的位置（第一題）。
    await expect.poll(() => focused(page)).toBe('questionnaire-item');
    await shot(page, 'question-narrow');
    await panel.getByRole('radio', { name: /B-07 壓縮機/u }).click();
    await panel.getByRole('button', { name: '送出答案' }).click();
    await expect
      .poll(() => transcript(page).getByText('好，查 B-07 壓縮機。').count(), { timeout: 30_000 })
      .toBe(1);
    await settled(page);
    await shot(page, 'question-done');
  });

  test('新對話開一條空的；重新整理接著那一條', async () => {
    const page = await openDemo([{ content: '收到，這是 serve 的腳本回覆。' }]);
    await send(page, '你好');
    await expect
      .poll(() => transcript(page).getByText('收到，這是 serve 的腳本回覆。').count(), {
        timeout: 30_000,
      })
      .toBe(1);
    await settled(page);
    const keys = () =>
      page.evaluate(() => [
        localStorage.getItem('nexus.embed.threads.current'),
        localStorage.getItem('nexus.threads.current'),
      ]);
    await shot(page, 'new-conversation-before');
    const [embedBefore, standaloneBefore] = await keys();
    await chat(page).getByRole('button', { name: '新對話' }).click();
    await expect.poll(() => transcript(page).count()).toBe(0);
    const [embedAfter, standaloneAfter] = await keys();
    expect(embedAfter).not.toBe(embedBefore);
    // 帳號登入開過的獨立頁面記的那一條不動。
    expect(standaloneAfter).toBe(standaloneBefore);
    await send(page, '換一條');
    await expect
      .poll(() => transcript(page).getByText('收到，這是 serve 的腳本回覆。').count(), {
        timeout: 30_000,
      })
      .toBe(1);
    await settled(page);
    await page.reload();
    await expect
      .poll(() => transcript(page).getByText('換一條').count(), { timeout: 30_000 })
      .toBe(1);
    await expect.poll(() => transcript(page).getByText('你好').count()).toBe(0);
    await shot(page, 'new-conversation');
  });

  test('跟 3D 模型互動：點選帶出情境、拖曳與滾輪各管各的、打字不觸發宿主頁的快捷鍵', async () => {
    const reply = '收到，這是 serve 的腳本回覆。';
    const page = await openDemo([{ content: reply, tokenDelayMs: 120 }], {
      width: 1280,
      height: 800,
    });
    const label = (text: string) => chat(page).getByText(`目前選取：${text}`);

    // 在模型上點一台：宿主頁的選取、左邊清單、元件的情境標籤一起變。
    const b07 = await devicePoint(page, 'B-07');
    await page.mouse.click(b07.x, b07.y);
    await expect.poll(() => label('B-07 壓縮機').count()).toBe(1);
    expect(
      await page.getByRole('button', { name: /B-07 壓縮機/u }).getAttribute('aria-pressed'),
    ).toBe('true');

    // 拖曳是轉視角，不是點選。
    const before = await view(page);
    const stage = page.getByRole('img', { name: /設備 3D 模型/u });
    const box = (await stage.boundingBox())!;
    await page.mouse.move(box.x + 40, box.y + box.height - 40);
    await page.mouse.down();
    await page.mouse.move(box.x + 200, box.y + box.height - 60, { steps: 8 });
    await page.mouse.up();
    expect((await view(page)).yaw).not.toBe(before.yaw);
    expect(await label('B-07 壓縮機').count()).toBe(1);

    // 對話框裡打字（含 w、a、s、d）不會轉動或縮放模型；焦點在模型上時按 d 照常轉。
    const rotated = await view(page);
    const textbox = chat(page).getByRole('textbox', { name: '要說的話' });
    await textbox.click();
    await page.keyboard.type('wasd 這台現在怎樣');
    expect(await textbox.inputValue()).toBe('wasd 這台現在怎樣');
    expect(await view(page)).toEqual(rotated);
    await stage.focus();
    await page.keyboard.press('d');
    expect((await view(page)).yaw).toBeGreaterThan(rotated.yaw);

    // 滾輪：在對話框上不縮放模型，在模型上才縮放。
    const zoomed = await view(page);
    const panel = (await chat(page).boundingBox())!;
    await page.mouse.move(panel.x + panel.width / 2, panel.y + panel.height / 3);
    await page.mouse.wheel(0, 400);
    expect((await view(page)).distance).toBe(zoomed.distance);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -400);
    expect((await view(page)).distance).toBeLessThan(zoomed.distance);

    // 回覆還沒串完時照樣能轉模型、換選取（轉之前、轉之後都確認回覆還沒完整出現）；回覆照常串完。
    await chat(page).getByRole('button', { name: '送出', exact: true }).click();
    await expect.poll(() => transcript(page).getByText('wasd 這台現在怎樣').count()).toBe(1);
    expect(await transcript(page).getByText(reply).count()).toBe(0);
    const streaming = await view(page);
    await page.mouse.move(box.x + 60, box.y + 60);
    await page.mouse.down();
    await page.mouse.move(box.x + 160, box.y + 90, { steps: 6 });
    await page.mouse.up();
    expect((await view(page)).yaw).not.toBe(streaming.yaw);
    expect(await transcript(page).getByText(reply).count()).toBe(0);
    const a12 = await devicePoint(page, 'A-12');
    await page.mouse.click(a12.x, a12.y);
    await expect.poll(() => label('A-12 冷卻泵').count()).toBe(1);
    await expect.poll(() => transcript(page).getByText(reply).count(), { timeout: 30_000 }).toBe(1);
    await settled(page);
    await shot(page, 'model-interaction');

    // 點模型上的空地清掉選取，情境標籤跟著拿掉。
    await page.mouse.click(box.x + 12, box.y + 12);
    await expect
      .poll(() =>
        chat(page)
          .getByText(/^目前選取：/u)
          .count(),
      )
      .toBe(0);
  });

  test('在模型上點選設備後發問：請求走 /embed、run.start 帶著選取；清掉選取之後送的不帶', async () => {
    const page = await openDemo(
      [
        { content: 'B-07 壓縮機目前負載 91 %，屬於高負載。', tokenDelayMs: 20 },
        { content: '目前沒有未處理的告警。', tokenDelayMs: 20 },
      ],
      { width: 1280, height: 800 },
    );
    const paths: string[] = [];
    const starts: { readonly params: Record<string, unknown> }[] = [];
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      paths.push(pathname);
      const body = request.postData();
      if (request.method() === 'POST' && body !== null && body.includes('"run.start"')) {
        starts.push(JSON.parse(body) as { params: Record<string, unknown> });
      }
    });
    const sockets: string[] = [];
    page.on('websocket', (socket) => sockets.push(new URL(socket.url()).pathname));
    // 監聽掛上之前元件已經開過線：重新整理一次，從頭記。
    await page.reload();
    await expect.poll(() => sockets).toEqual(['/embed/threads/mux']);

    const b07 = await devicePoint(page, 'B-07');
    await page.mouse.click(b07.x, b07.y);
    await expect.poll(() => chat(page).getByText('目前選取：B-07 壓縮機').count()).toBe(1);
    await send(page, '它現在的負載多少？');
    await expect
      .poll(
        () =>
          transcript(page)
            .getByText(/負載 91 %/u)
            .count(),
        { timeout: 30_000 },
      )
      .toBe(1);
    await settled(page);
    expect(starts).toHaveLength(1);
    expect(starts[0]?.params.context).toEqual({ label: 'B-07 壓縮機' });
    // 畫面上的那一句只有使用者打的字，情境不混進對話紀錄。
    expect(await transcript(page).getByText('它現在的負載多少？', { exact: true }).count()).toBe(1);
    // 截圖時把抓到的請求本文疊在宿主頁左下角（只在這張截圖裡，不是測試頁的功能）。
    await page.evaluate(
      (body) => {
        const pre = document.createElement('pre');
        pre.textContent = `e2e 擷取的 run.start 請求：\n${body}`;
        pre.style.cssText =
          'position:fixed;left:12px;bottom:12px;max-width:560px;margin:0;padding:8px 10px;font:12px/1.4 monospace;white-space:pre-wrap;background:#0f172a;color:#e2e8f0;border-radius:6px;z-index:10';
        document.body.append(pre);
      },
      JSON.stringify(starts[0]?.params, null, 1),
    );
    await shot(page, 'context-sent');
    await page.evaluate(() => document.querySelector('body > pre')?.remove());

    const box = (await page.getByRole('img', { name: /設備 3D 模型/u }).boundingBox())!;
    await page.mouse.click(box.x + 12, box.y + 12);
    await expect
      .poll(() =>
        chat(page)
          .getByText(/^目前選取：/u)
          .count(),
      )
      .toBe(0);
    await send(page, '今天有哪些告警？');
    await expect
      .poll(() => transcript(page).getByText('目前沒有未處理的告警。').count(), {
        timeout: 30_000,
      })
      .toBe(1);
    expect(starts).toHaveLength(2);
    expect(starts[1]?.params).not.toHaveProperty('context');
    // thread 那一族全在 `/embed` 底下，沒有一條打到獨立頁面的 `/threads`。
    expect(paths.filter((path) => path.startsWith('/threads'))).toEqual([]);
    expect(paths.some((path) => path.startsWith('/embed/threads/'))).toBe(true);
  });

  test('空白畫面：兩邊都只有標題，元件不提拖檔（#2384、#3050）', async () => {
    const page = await openDemo([{ content: '不會用到。' }], undefined, async (standalone) => {
      await expect
        .poll(() => standalone.getByRole('heading', { level: 2, name: '今天要做什麼？' }).count())
        .toBe(1);
      await expect
        .poll(() => standalone.getByRole('main').getByRole('status').first().textContent(), {
          timeout: 30_000,
        })
        .toBe('就緒');
      await shot(standalone, 'empty-standalone');
    });
    await expect
      .poll(() => chat(page).getByRole('heading', { level: 2, name: '今天要做什麼？' }).count())
      .toBe(1);
    expect(await chat(page).getByText(/拖/u).count()).toBe(0);
    await settled(page);
    await shot(page, 'empty-embedded');
  });

  test('宿主頁設 hidden：元件藏起、Tab 進不去；嵌入版的標題列不成為頁面的 banner 地標（#3934）', async () => {
    const page = await openDemo([{ content: '不會用到。' }]);
    await settled(page);
    const bannerLandmarks = async () => {
      const session = await page.context().newCDPSession(page);
      try {
        const { result } = await session.send('Runtime.evaluate', {
          expression: `document.querySelector('nexus-chat').shadowRoot.querySelector('.nexus-app')`,
        });
        const { nodes } = await session.send('Accessibility.queryAXTree', {
          objectId: result.objectId!,
          role: 'banner',
        });
        return nodes.filter((node) => node.ignored !== true).map((node) => node.role?.value);
      } finally {
        await session.detach();
      }
    };
    // 元件在測試頁的 `<aside>` 裡時 `<header>` 本來就不是地標：搬到 `body` 直下的框（宿主頁用 `div` 放它的情形）。
    await moveIntoCornerBox(page);
    await shot(page, 'hidden-off-embedded');
    expect(await chat(page).locator('[data-slot="embed-header"]').count()).toBe(1);
    expect(await bannerLandmarks()).toEqual([]);
    await page.evaluate(() => {
      (document.querySelector('nexus-chat') as HTMLElement).hidden = true;
    });
    await shot(page, 'hidden-on-embedded');
    expect(await chat(page).evaluate((node) => getComputedStyle(node).display)).toBe('none');
    await page.evaluate(() => {
      (document.activeElement as HTMLElement | null)?.blur();
    });
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press('Tab');
      expect(await focused(page)).toBeNull();
    }
    await page.evaluate(() => {
      (document.querySelector('nexus-chat') as HTMLElement).hidden = false;
    });
    expect(await chat(page).evaluate((node) => getComputedStyle(node).display)).toBe('block');
  });

  test('獨立頁面開的對話：元件打開時講專用的那一句，按「新對話」就能接著用', async () => {
    const reply = '這是獨立頁面的回覆。';
    const page = await openDemo([{ content: reply }], undefined, async (standalone) => {
      await standalone.getByRole('textbox', { name: '要說的話' }).fill('你好');
      await standalone.getByRole('button', { name: '送出', exact: true }).click();
      // 獨立頁面上這一句出現不只一處，只看有沒有出現。
      await expect
        .poll(() => standalone.getByText(reply).count(), { timeout: 30_000 })
        .toBeGreaterThan(0);
      // 讓元件記住的那一條換成獨立頁面這一條（同一個網域上兩邊的鍵被換過）。
      await standalone.evaluate(() =>
        localStorage.setItem(
          'nexus.embed.threads.current',
          localStorage.getItem('nexus.threads.current') ?? '',
        ),
      );
    });
    const status = chat(page).getByRole('status').first();
    await expect
      .poll(() => status.textContent(), { timeout: 30_000 })
      .toMatch(/^這條對話是在完整的對話頁開的.*請按「新對話」開一條新的。$/u);
    // 不畫成一般的錯誤：沒有 server 的原文，也沒有錯誤列（`alert`）。
    expect(
      await chat(page)
        .getByText(/不是從嵌入的對話框開的/u)
        .count(),
    ).toBe(0);
    expect(await chat(page).getByRole('alert').count()).toBe(0);
    expect(await transcript(page).getByText(reply).count()).toBe(0);
    await shot(page, 'thread-not-embedded');

    await chat(page).getByRole('button', { name: '新對話' }).click();
    await settled(page);
    await send(page, '換一條');
    // 腳本每條 thread 從第一輪開始吃：新的這一條拿到的也是第一輪那句。
    await expect.poll(() => transcript(page).getByText(reply).count(), { timeout: 30_000 }).toBe(1);
  });

  test('元件開的對話：獨立頁面的歷史清單裡看得到，點開看得到那一輪（#2365 第 6 點）', async () => {
    const question = '嵌入版開的這一條';
    const reply = '這是元件裡的回覆。';
    const page = await openDemo([{ content: reply }], { width: 1280, height: 800 });
    await send(page, question);
    await expect.poll(() => transcript(page).getByText(reply).count(), { timeout: 30_000 }).toBe(1);
    await settled(page);

    const origin = new URL(serve!.url).origin;
    const listings = recordListings(page, origin);
    await page.goto(`${origin}/`);
    const row = page.getByTestId('thread-title-text').getByText(question, { exact: true });
    try {
      await expect.poll(() => row.count(), { timeout: 30_000 }).toBe(1);
    } catch (error) {
      // 偶發紅的證據。
      await reportListingFailure(page, origin, listings, serve!);
      throw error;
    }
    await row.click();
    // 獨立頁面上這一句出現不只一處，只看有沒有出現。
    await expect
      .poll(() => page.getByRole('log').getByText(reply).count(), { timeout: 30_000 })
      .toBeGreaterThan(0);
    await shot(page, 'embed-thread-in-standalone-history');
  });
});

/** 頁面打的每一次 `GET /threads`：狀態碼與回應本文（讀不到本文就記原因）。 */
function recordListings(page: Page, origin: string): string[] {
  const seen: string[] = [];
  page.on('response', (response) => {
    const url = new URL(response.url());
    if (url.origin !== origin || url.pathname !== THREADS_PATH) return;
    const at = seen.length;
    seen.push(`${response.status()} ${url.search}（本文讀取中）`);
    response.text().then(
      (body) => {
        seen[at] = `${response.status()} ${url.search} ${body}`;
      },
      (reason: unknown) => {
        seen[at] = `${response.status()} ${url.search}（本文讀不到：${String(reason)}）`;
      },
    );
  });
  return seen;
}

/** 清單裡等不到那一列時，把頁面拿到的列表、現在重抓一次的列表與 serve 的日誌印到 stderr。 */
async function reportListingFailure(
  page: Page,
  origin: string,
  listings: readonly string[],
  running: E2eServe,
): Promise<void> {
  const now = await page
    .evaluate(async (url) => {
      const response = await fetch(url, { headers: { 'content-type': 'application/json' } });
      return `${response.status} ${await response.text()}`;
    }, `${origin}${THREADS_PATH}`)
    .catch((reason: unknown) => `重抓失敗：${String(reason)}`);
  console.error(
    [
      '[#3022] 清單裡等不到元件開的那一列',
      `頁面拿到的列表（${listings.length} 次）：`,
      ...listings,
      `現在重抓：${now}`,
      'serve 的日誌：',
      running.output(),
    ].join('\n'),
  );
}

/** serve 的 `host-tools` 那一列（`harness/apps/harness/cordis.serve.yml`）：免核准的名單與宿主頁幾毫秒沒回就當逾時。 */
function hostToolsRow(config: { readonly exempt: readonly string[]; readonly timeoutMs?: number }) {
  return `- id: host-tools\n  config: ${JSON.stringify({
    approval: { exempt: config.exempt },
    ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
  })}\n`;
}

/**
 * 讓測試頁收不到 `nexus-host-tool`：在 window 的捕獲階段攔下來、留著 `detail`，模擬宿主頁沒掛監聽或一直不回。事件不 bubble，但捕獲階段照樣經過 window。
 */
async function silenceHost(page: Page): Promise<void> {
  await page.evaluate(() => {
    const held: unknown[] = [];
    (window as unknown as { __held: unknown[] }).__held = held;
    window.addEventListener(
      'nexus-host-tool',
      (event) => {
        event.stopImmediatePropagation();
        held.push((event as CustomEvent).detail);
      },
      { capture: true },
    );
  });
}

function heldCalls(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __held: unknown[] }).__held.length);
}

/** 設備在畫面上的水平位置離 3D 模型正中間多遠（像素）。 */
async function offCenter(page: Page, id: string): Promise<number> {
  const box = await page.locator('canvas.model').boundingBox();
  if (box === null) throw new Error('找不到 3D 模型');
  const point = await devicePoint(page, id);
  return Math.abs(point.x - (box.x + box.width / 2));
}

async function boxElement(page: Page, width: number, height: number): Promise<void> {
  if ((await page.locator('#corner').count()) === 0) await moveIntoCornerBox(page);
  await page.evaluate(
    ([w, h]) => {
      const box = document.querySelector<HTMLElement>('#corner')!;
      box.style.width = `${w}px`;
      box.style.height = `${h}px`;
    },
    [width, height] as const,
  );
}

async function boxLayout(page: Page) {
  await animationsDone(page);
  return page.evaluate(() => {
    const root = document.querySelector('nexus-chat')!.shadowRoot!;
    const style = (selector: string) => getComputedStyle(root.querySelector(selector)!);
    const content = root.querySelector<HTMLElement>('[data-slot="message-scroller-content"]')!;
    const contentStyle = getComputedStyle(content);
    const paragraph = [...root.querySelectorAll('.markdown p')].find((each) =>
      each.textContent!.startsWith('冰水主機'),
    )!;
    const text = paragraph.firstChild as Text;
    const range = document.createRange();
    let perLine = 0;
    let top: number | undefined;
    for (let index = 0; index < text.length; index++) {
      range.setStart(text, index);
      range.setEnd(text, index + 1);
      const rect = range.getBoundingClientRect();
      top ??= rect.top;
      if (rect.top > top + 4) break;
      perLine += 1;
    }
    const code = [...root.querySelectorAll('.markdown td.md-code-short')];
    return {
      gutter: contentStyle.paddingLeft,
      bottomGutter: style('[data-slot="embed-bottom"]').paddingLeft,
      bottomPadding: style('[data-slot="embed-bottom"]').paddingBottom,
      rowGap: contentStyle.rowGap,
      textWidth:
        content.clientWidth -
        parseFloat(contentStyle.paddingLeft) -
        parseFloat(contentStyle.paddingRight),
      perLine,
      fontSize: getComputedStyle(paragraph).fontSize,
      lineHeight: getComputedStyle(paragraph).lineHeight,
      codeCells: code.map((cell) => ({
        wrap: getComputedStyle(cell).whiteSpace,
        lines: cell.getClientRects().length,
        height: cell.getBoundingClientRect().height,
      })),
    };
  });
}

const LAYOUT_REPLY = [
  '冰水主機目前運轉正常，出水溫度穩定在七度左右，冷卻水塔的風車依外氣濕球溫度自動調整轉速，沒有看到需要立即處理的告警。',
  '',
  '| 設備 | 狀態 | 溫度 | 負載 | 備註 |',
  '| --- | --- | --- | --- | --- |',
  '| AHU-07 | 運轉 | 23.4 °C | 62% | 濾網下週更換 |',
].join('\n');

describe('嵌入版的版面參數（#3568）', () => {
  test('380×600 與 320×520：窄框的預設與 compact，代碼類短值不在 - 斷行；寬框照原樣', async () => {
    const page = await openDemo([{ content: LAYOUT_REPLY }]);
    await page.evaluate(() =>
      document.querySelector('nexus-chat')!.setAttribute('context', 'B-07'),
    );
    await boxElement(page, 380, 600);
    await send(page, '現在的狀態？');
    await expect
      .poll(() => transcript(page).getByText('濾網下週更換').count(), { timeout: 30_000 })
      .toBe(1);
    await settled(page);

    const measured: Record<string, Awaited<ReturnType<typeof boxLayout>>> = {};
    for (const [width, height] of [
      [380, 600],
      [320, 520],
      [640, 600],
    ] as const) {
      await boxElement(page, width, height);
      for (const density of ['comfortable', 'compact'] as const) {
        await page.evaluate(
          (value) => document.querySelector('nexus-chat')!.setAttribute('density', value),
          density,
        );
        await shot(page, `layout-${width}x${height}-${density}`);
        measured[`${width} ${density}`] = await boxLayout(page);
      }
    }
    if (process.env.NEXUS_E2E_SHOTS !== undefined) console.log(JSON.stringify(measured));

    for (const width of [380, 320]) {
      const comfortable = measured[`${width} comfortable`]!;
      const compact = measured[`${width} compact`]!;
      expect(comfortable).toMatchObject({ gutter: '12px', bottomGutter: '8px' });
      expect(compact).toMatchObject({
        gutter: '8px',
        bottomGutter: '8px',
        bottomPadding: '8px',
        rowGap: '12px',
      });
      // 對話區的細捲軸吃掉幾 px：量的是扣掉捲軸之後的內文寬。
      const scrollbar = width - 2 * parseFloat(comfortable.gutter) - comfortable.textWidth;
      expect(scrollbar).toBeGreaterThanOrEqual(0);
      expect(scrollbar).toBeLessThan(16);
      expect(compact.textWidth).toBe(comfortable.textWidth + 8);
      expect(compact.perLine).toBeGreaterThanOrEqual(comfortable.perLine);
      expect(comfortable.codeCells.map((cell) => cell.wrap)).toEqual(['nowrap']);
    }
    expect(measured['640 comfortable']).toMatchObject({
      gutter: '24px',
      bottomGutter: '16px',
      bottomPadding: '16px',
      rowGap: '16px',
      fontSize: '14px',
      lineHeight: '23px',
    });
    expect(measured['640 comfortable']!.codeCells.map((cell) => cell.wrap)).toEqual(['normal']);
    expect(measured['640 compact']).toMatchObject({ gutter: '16px', bottomGutter: '12px' });
  });

  test('尺寸 token：宿主的 media query 換值就生效；寫錯的值退回預設並警告', async () => {
    const page = await openDemo([{ content: LAYOUT_REPLY }]);
    const warnings: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'warning') warnings.push(message.text());
    });
    await boxElement(page, 380, 600);
    await send(page, '現在的狀態？');
    await expect
      .poll(() => transcript(page).getByText('濾網下週更換').count(), { timeout: 30_000 })
      .toBe(1);
    await settled(page);
    await page.addStyleTag({
      content:
        'nexus-chat{--nexus-gutter:20px;--nexus-font-size:16px}' +
        '@media (max-width:900px){nexus-chat{--nexus-gutter:2px}}',
    });
    await expect.poll(async () => (await boxLayout(page)).gutter).toBe('20px');
    const set = await boxLayout(page);
    expect(set).toMatchObject({ bottomGutter: '20px', fontSize: '16px' });
    expect(parseFloat(set.lineHeight)).toBeCloseTo((16 * 23) / 14, 1);
    await page.setViewportSize({ width: 880, height: 760 });
    await expect.poll(async () => (await boxLayout(page)).gutter).toBe('2px');
    expect(warnings.filter((text) => text.includes('--nexus-'))).toEqual([]);

    await page.addStyleTag({
      content: 'nexus-chat{--nexus-gutter:wide !important;--nexus-font-size:-3px !important}',
    });
    await page.setViewportSize({ width: 1100, height: 760 });
    await expect.poll(async () => (await boxLayout(page)).gutter).toBe('12px');
    expect(await boxLayout(page)).toMatchObject({
      bottomGutter: '8px',
      fontSize: '14px',
      lineHeight: '23px',
    });
    await expect.poll(() => warnings.filter((text) => text.includes('--nexus-')).length).toBe(2);
  });

  test('--nexus-approval-max-height：照設的值、有下限、寫錯退回元件高的 40%', async () => {
    const record = Object.fromEntries(
      Array.from({ length: 20 }, (_, index) => [`參數${index + 1}`, '值'.repeat(30)]),
    );
    const page = await openDemo([
      { content: '請確認。', toolCalls: [{ name: 'submit_record', args: { record } }] },
      { content: '好。' },
    ]);
    const warnings: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'warning') warnings.push(message.text());
    });
    await boxElement(page, 380, 600);
    await send(page, '送出紀錄');
    const approve = chat(page).getByRole('button', { name: '全部核准' });
    await expect.poll(() => approve.count(), { timeout: 30_000 }).toBe(1);
    const apply = (value: string) =>
      page.evaluate((next) => {
        document
          .querySelector<HTMLElement>('nexus-chat')!
          .style.setProperty('--nexus-approval-max-height', next);
      }, value);
    const capOf = async () => (await cornerLayout(page)).capRatio;
    const heightOf = () =>
      page.evaluate(() => {
        const root = document.querySelector('nexus-chat')!.shadowRoot!;
        return root.querySelector('[aria-label="要執行的內容"]')!.getBoundingClientRect().height;
      });
    await expect.poll(capOf).toBeCloseTo(0.4, 3);
    await apply('150px');
    await expect.poll(heightOf).toBe(150);
    await apply('0px');
    await expect.poll(heightOf).toBe(96);
    await apply('900px');
    await expect.poll(async () => (await cornerLayout(page)).approveBelow).toBeLessThanOrEqual(0.5);
    await apply('none');
    await expect.poll(capOf).toBeCloseTo(0.4, 3);
    await expect
      .poll(() => warnings.filter((text) => text.includes('--nexus-approval-max-height')).length)
      .toBe(1);
  });
});

describe('宿主頁工具（#2374）', () => {
  test('模型轉到 B-07（免核准）、核准後高亮 C-03，結果交回，模型接著回', async () => {
    const reply = '已經轉到 B-07，C-03 也標出來了。';
    const page = await openDemo(
      [
        {
          content: '先轉過去。',
          toolCalls: [{ name: 'page__focus_device', args: { id: 'B-07' } }],
        },
        {
          content: '再把 C-03 標出來。',
          toolCalls: [{ name: 'page__highlight_device', args: { id: 'C-03' } }],
        },
        { content: reply },
      ],
      undefined,
      undefined,
      hostToolsRow({ exempt: ['focus_device'] }),
    );
    await settled(page);
    expect(await offCenter(page, 'B-07')).toBeGreaterThan(20);
    await send(page, '轉到 B-07，再把 C-03 標出來');
    const approval = chat(page).getByRole('region', { name: '等待核准：page__highlight_device' });
    const approve = approval.getByRole('button', { name: '全部核准' });
    await expect.poll(() => approve.count(), { timeout: 30_000 }).toBe(1);
    // 轉鏡頭在名單上，沒問就執行了：B-07 已經在正中間。
    expect(await offCenter(page, 'B-07')).toBeLessThan(1);
    expect(await chat(page).getByText('目前選取：C-03 感測器').count()).toBe(0);
    await shot(page, 'host-tool-approval');
    await approve.click();
    await expect.poll(() => transcript(page).getByText(reply).count(), { timeout: 30_000 }).toBe(1);
    await settled(page);
    expect(
      await page.getByRole('region', { name: '選取的設備' }).getByRole('heading').textContent(),
    ).toBe('C-03 感測器');
    expect(await chat(page).getByText('目前選取：C-03 感測器').count()).toBe(1);
    expect(await transcript(page).getByText('頁面工具：focus_device').count()).toBeGreaterThan(0);
    expect(await chat(page).getByRole('alert').count()).toBe(0);
    await shot(page, 'host-tool-done');
  });

  test('宿主頁不回：逾時交回模型，這一輪接著跑，畫面不動', async () => {
    const reply = '頁面沒有回應，畫面沒有轉過去。';
    const page = await openDemo(
      [
        {
          content: '先轉過去。',
          toolCalls: [{ name: 'page__focus_device', args: { id: 'B-07' } }],
        },
        { content: reply },
      ],
      undefined,
      undefined,
      hostToolsRow({ exempt: ['focus_device'], timeoutMs: 2_000 }),
    );
    await settled(page);
    await silenceHost(page);
    const before = await view(page);
    await send(page, '轉到 B-07');
    await expect.poll(() => heldCalls(page), { timeout: 30_000 }).toBe(1);
    await expect.poll(() => transcript(page).getByText(reply).count(), { timeout: 30_000 }).toBe(1);
    await settled(page);
    expect(await view(page)).toEqual(before);
    await shot(page, 'host-tool-timeout');
  });

  test('按停止：等宿主頁的那一支收回，之後才交回的結果丟掉、模型不再接著回', async () => {
    const reply = '這一句不該出現。';
    const page = await openDemo(
      [
        {
          content: '先轉過去。',
          toolCalls: [{ name: 'page__focus_device', args: { id: 'B-07' } }],
        },
        { content: reply },
      ],
      undefined,
      undefined,
      hostToolsRow({ exempt: ['focus_device'] }),
    );
    await settled(page);
    await silenceHost(page);
    await send(page, '轉到 B-07');
    await expect.poll(() => heldCalls(page), { timeout: 30_000 }).toBe(1);
    const stop = chat(page).getByRole('button', { name: '停止' });
    await expect.poll(() => stop.count(), { timeout: 30_000 }).toBe(1);
    await stop.click();
    await expect.poll(() => stop.count(), { timeout: 30_000 }).toBe(0);
    // 停止之後才交回：server 回 no_such_interrupt，元件不寫狀態列，模型也不再被叫。
    await page.evaluate(() =>
      (window as unknown as { __held: { respond(result: unknown): void }[] }).__held[0]?.respond({
        focused: 'B-07',
      }),
    );
    await page.waitForTimeout(1_000);
    expect(await transcript(page).getByText(reply).count()).toBe(0);
    expect(await chat(page).getByRole('alert').count()).toBe(0);
    await shot(page, 'host-tool-stopped');
  });
});

/** 先講一句拿到回覆，再講一句停在核准點：核准卡比輸入框高，第一則回覆被往上推、捲出捲動區頂端。 */
const APPROVAL_AFTER_REPLY: readonly ScriptTurn[] = [
  { content: '收到，這是 serve 經代理回的腳本回覆。' },
  {
    content: '我把這一筆寫進去。',
    toolCalls: [
      { name: 'submit_record', args: { file_path: '/visitors.csv', record: { 姓名: '阿明' } } },
    ],
  },
];

/** 嵌入版或獨立頁面上的對話捲動區；嵌入版在 `nexus-chat` 的 shadow root 裡。 */
type Surface = { readonly page: Page; readonly embedded: boolean };

/** 捲動區的淡出：`mask-image` 的色標（頂層逗號切開），與頂端淡出那條捲動驅動動畫的進度（沒有這條是 `null`）。 */
interface Fade {
  readonly stops: readonly string[];
  readonly topProgress: number | null;
}

/**
 * 捲動區的捲動位置設成 `scrollTop`（`'straddle'`：讓第一則回覆的第一行跨在頂端的切邊上），等捲動驅動的動畫跟上，
 * 回傳那時的淡出。
 */
function scrollAndReadFade(
  { page, embedded }: Surface,
  scrollTop: number | 'straddle',
): Promise<Fade> {
  return page.evaluate(
    async ({ embedded, scrollTop }) => {
      const root: ParentNode = embedded
        ? document.querySelector('nexus-chat')!.shadowRoot!
        : document;
      const viewport = root.querySelector<HTMLElement>('[data-slot="message-scroller-viewport"]')!;
      if (scrollTop === 'straddle') {
        const reply = [...root.querySelectorAll('p')].find((element) =>
          element.textContent?.startsWith('收到'),
        )!;
        const range = document.createRange();
        range.selectNodeContents(reply);
        const line = range.getClientRects()[0]!;
        viewport.scrollTop -= viewport.getBoundingClientRect().top - line.top - line.height / 2;
      } else {
        viewport.scrollTop = scrollTop;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      const mask = getComputedStyle(viewport).maskImage;
      const body = mask.slice(mask.indexOf('(') + 1, mask.lastIndexOf(')'));
      const stops: string[] = [];
      let depth = 0;
      let current = '';
      for (const char of body) {
        if (char === '(') depth++;
        if (char === ')') depth--;
        if (char === ',' && depth === 0) {
          stops.push(current.trim());
          current = '';
        } else {
          current += char;
        }
      }
      stops.push(current.trim());
      const reveal = viewport
        .getAnimations()
        .find(
          (animation) =>
            animation instanceof CSSAnimation && animation.animationName === 'scroll-fade-reveal-t',
        );
      const progress = reveal?.effect?.getComputedTiming().progress;
      return { stops, topProgress: progress ?? null };
    },
    { embedded, scrollTop },
  );
}

const TRANSPARENT = 'rgba(0, 0, 0, 0)';

/** 頂端有淡出：漸層從透明開始，而且頂端淡出的動畫已經往前走（捲在最上面時進度是 0，淡出寬 0）。 */
function fadesAtTop({ stops, topProgress }: Fade): boolean {
  return stops[0]?.startsWith(TRANSPARENT) === true && topProgress !== null && topProgress > 0;
}

async function stopAtApproval(surface: Surface): Promise<void> {
  const scope = surface.embedded ? chat(surface.page) : surface.page;
  const say = async (text: string) => {
    await scope.getByRole('textbox', { name: '要說的話' }).fill(text);
    await scope.getByRole('button', { name: '送出', exact: true }).click();
  };
  await say('你好');
  // 送出前狀態列就是「就緒」：先等第一則回覆出現，不然第二句會按在這一輪剛長出來的「停止」上。
  await expect
    .poll(() => scope.getByRole('button', { name: '複製回覆' }).count(), { timeout: 30_000 })
    .toBe(1);
  // 獨立頁面的側欄有會話時，搜尋結果那一格也是 status，DOM 上排在狀態列前面：`.first()` 會抓到它，所以限在 main 裡找。
  const statusScope = surface.embedded ? scope : surface.page.getByRole('main');
  await expect
    .poll(() => statusScope.getByRole('status').first().textContent(), { timeout: 30_000 })
    .toBe('就緒');
  await say('幫我登記阿明');
  await expect
    .poll(() => scope.getByRole('button', { name: '全部核准' }).count(), { timeout: 30_000 })
    .toBe(1);
}

describe('核准卡把對話往上推：捲動區頂端淡出（#2407）', () => {
  test('嵌入版窄欄：捲到一行跨在頂端時那一行淡出，捲到最上面不淡出；底部淡出照舊', async () => {
    const page = await openDemo(APPROVAL_AFTER_REPLY, { width: 1400, height: 724 });
    const surface = { page, embedded: true };
    await stopAtApproval(surface);
    const straddled = await scrollAndReadFade(surface, 'straddle');
    expect(fadesAtTop(straddled), JSON.stringify(straddled)).toBe(true);
    expect(straddled.stops.at(-1)).toBe(`${TRANSPARENT} 100%`);
    await shot(page, 'approval-top-fade-embedded');
    const top = await scrollAndReadFade(surface, 0);
    expect(fadesAtTop(top), JSON.stringify(top)).toBe(false);
  });

  test('獨立頁面：捲到一行跨在頂端時那一行淡出', async () => {
    serve = await startE2eServe(APPROVAL_AFTER_REPLY, SUBMIT_RECORD_ROW);
    const page = await browser.newPage({ viewport: { width: 1100, height: 560 } });
    await serve.signIn(page);
    await page.goto(serve.url);
    const surface = { page, embedded: false };
    await stopAtApproval(surface);
    const straddled = await scrollAndReadFade(surface, 'straddle');
    expect(fadesAtTop(straddled), JSON.stringify(straddled)).toBe(true);
    await shot(page, 'approval-top-fade-standalone');
    expect(fadesAtTop(await scrollAndReadFade(surface, 0))).toBe(false);
  });
});

describe('換票登入（#2370）', () => {
  const embedLogin = (cookieMaxAgeSeconds: number) => `- id: embed-login
  config:
    embedders:
      - id: crm
    ticketTtlSeconds: 60
    cookieMaxAgeSeconds: ${String(cookieMaxAgeSeconds)}
`;

  /** 起一台開了換票的 serve，對應表上有 crm 的 alice 與 bob；回傳替其中一位換一張票的函式。 */
  async function startWithEmbedLogin(turns: readonly ScriptTurn[], cookieMaxAgeSeconds = 900) {
    serve = await startE2eServe(
      turns,
      `${SUBMIT_RECORD_ROW}${embedLogin(cookieMaxAgeSeconds)}`,
      async (home) => {
        const mappings = [
          { embedder: 'crm', subject: 'alice', userId: 'alice' },
          { embedder: 'crm', subject: 'bob', userId: 'bob' },
        ];
        await writeFile(
          join(home, 'embed-identities.json'),
          JSON.stringify({ version: 1, mappings }),
          { mode: 0o600 },
        );
      },
    );
    const origin = new URL(serve.url).origin;
    const credential = (await readFile(join(serve.home, 'embed-credential-crm'), 'utf8')).trim();
    const ticket = async (subject = 'alice'): Promise<string> => {
      const response = await fetch(`${origin}/embed/exchange`, {
        method: 'POST',
        headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
        body: JSON.stringify({ subject, sessionId: `crm-session-${subject}` }),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { ticket: string }).ticket;
    };
    return { origin, ticket };
  }

  /**
   * 只放元件的宿主頁：先開 serve 一個不用登入的路徑，在同一個來源上用 DOM 放進元件（`page.setContent` 放的元素不會升級）。
   */
  async function gotoBare(page: Page, origin: string): Promise<void> {
    await page.goto(`${origin}/livez`);
    await page.evaluate(() => {
      document.body.replaceChildren();
      const box = document.createElement('div');
      box.style.height = '600px';
      box.append(document.createElement('nexus-chat'));
      const script = document.createElement('script');
      script.type = 'module';
      script.src = '/embed.js';
      document.body.append(box, script);
    });
    await defined(page);
  }

  function signIn(page: Page, ticket: string): Promise<unknown> {
    return page.evaluate(async (value) => {
      const element = document.querySelector('nexus-chat') as unknown as {
        signIn(ticket: string): Promise<{ expiresAt: number }>;
      };
      return (await element.signIn(value)).expiresAt;
    }, ticket);
  }

  test('沒有帳號登入、只拿票：講得了話，重新整理再換一張票接回這次登入開的那一條', async () => {
    const reply = '換票之後的回覆。';
    const { origin, ticket } = await startWithEmbedLogin([{ content: reply }]);
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    await gotoBare(page, origin);
    expect(typeof (await signIn(page, await ticket()))).toBe('number');
    await send(page, '你好');
    await expect.poll(() => transcript(page).getByText(reply).count(), { timeout: 30_000 }).toBe(1);
    await settled(page);

    await gotoBare(page, origin);
    await signIn(page, await ticket());
    await expect.poll(() => transcript(page).getByText(reply).count(), { timeout: 30_000 }).toBe(1);
    expect(
      await page.evaluate(() => localStorage.getItem('nexus.embed.threads.current')),
    ).toBeNull();
    await shot(page, 'embed-ticket-sign-in');
  });

  test('換人登入：下行改走新開的 socket，舊的關掉；換上來的人講得了話', async () => {
    // 腳本每條 thread 從第一輪開始吃：兩個人各一條，拿到的都是這一句。
    const { origin, ticket } = await startWithEmbedLogin([{ content: '收到。' }]);
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    /** 每一條 mux socket，與它送出的 `open`（下行）各打開了哪些路徑。 */
    const sockets: { ws: import('playwright-core').WebSocket; opened: string[] }[] = [];
    page.on('websocket', (ws) => {
      if (!ws.url().endsWith('/embed/threads/mux')) return;
      const entry = { ws, opened: [] as string[] };
      sockets.push(entry);
      ws.on('framesent', ({ payload }) => {
        const frame = JSON.parse(String(payload)) as { t?: string; path?: string };
        if (frame.t === 'open' && frame.path !== undefined) entry.opened.push(frame.path);
      });
    });
    await gotoBare(page, origin);
    const talk = async (text: string) => {
      await send(page, text);
      await expect
        .poll(() => transcript(page).getByText('收到。').count(), { timeout: 30_000 })
        .toBe(1);
      await settled(page);
    };

    await signIn(page, await ticket('bob'));
    await expect.poll(() => sockets.some(({ opened }) => opened.length > 0)).toBe(true);
    await talk('我是 bob');
    const bobs = sockets.length;
    await signIn(page, await ticket('alice'));
    await expect.poll(() => transcript(page).count()).toBe(0);
    await expect.poll(() => sockets.length).toBeGreaterThan(bobs);
    const alices = sockets.at(-1)!;
    await expect.poll(() => alices.opened.some((path) => path.endsWith('/stream'))).toBe(true);
    await expect.poll(() => sockets.slice(0, bobs).every(({ ws }) => ws.isClosed())).toBe(true);
    await talk('我是 alice');
    expect(await transcript(page).getByText('我是 bob').count()).toBe(0);
  });

  test('同一個人續期：留在剛開、還沒講話的那一條，下行留在原本那條 socket', async () => {
    const { origin, ticket } = await startWithEmbedLogin([{ content: '收到。' }]);
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    const sockets: import('playwright-core').WebSocket[] = [];
    page.on('websocket', (ws) => {
      if (ws.url().endsWith('/embed/threads/mux')) sockets.push(ws);
    });
    await gotoBare(page, origin);
    await signIn(page, await ticket());
    await send(page, '第一條');
    await expect
      .poll(() => transcript(page).getByText('收到。').count(), { timeout: 30_000 })
      .toBe(1);
    await settled(page);
    await chat(page).getByRole('button', { name: '新對話' }).click();
    await expect.poll(() => transcript(page).count()).toBe(0);
    // 換票之前升級被 401 拒掉的那條、第一次換票之前的那一代都已經關了：這裡只看續期前還開著的那幾條。
    const before = sockets.length;
    const live = sockets.filter((ws) => !ws.isClosed());
    expect(live.length).toBeGreaterThan(0);

    await signIn(page, await ticket());
    expect(await transcript(page).count()).toBe(0);
    await send(page, '第二條');
    await expect
      .poll(() => transcript(page).getByText('收到。').count(), { timeout: 30_000 })
      .toBe(1);
    expect(await transcript(page).getByText('第一條').count()).toBe(0);
    expect(sockets).toHaveLength(before);
    expect(live.every((ws) => !ws.isClosed())).toBe(true);
  });

  test('續期兩次、每次之後換一條對話：舊的 socket 等上面的下行收掉才關，同時開著的不超過兩條（#2484）', async () => {
    const { origin, ticket } = await startWithEmbedLogin([{ content: '收到。' }]);
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    const sockets: import('playwright-core').WebSocket[] = [];
    let open = 0;
    let most = 0;
    page.on('websocket', (ws) => {
      if (!ws.url().endsWith('/embed/threads/mux')) return;
      sockets.push(ws);
      open += 1;
      most = Math.max(most, open);
      ws.on('close', () => (open -= 1));
    });
    await gotoBare(page, origin);
    await signIn(page, await ticket());
    const talk = async (text: string) => {
      await send(page, text);
      await expect
        .poll(() => transcript(page).getByText('收到。').count(), { timeout: 30_000 })
        .toBe(1);
      await settled(page);
    };
    await talk('第一條');
    // 換票之前升級被 401 拒掉的那條、第一次換票之前的那一代都已經關了：從這裡才開始算。
    await expect.poll(() => open).toBe(1);
    most = open;

    for (const round of [1, 2]) {
      const holding = sockets.filter((ws) => !ws.isClosed());
      await signIn(page, await ticket());
      expect(holding.every((ws) => !ws.isClosed())).toBe(true);
      await chat(page).getByRole('button', { name: '新對話' }).click();
      await expect.poll(() => transcript(page).count()).toBe(0);
      // 新對話的下行開在新的 socket 上，舊對話的那條收掉，舊的 socket 跟著關。
      await expect.poll(() => holding.every((ws) => ws.isClosed())).toBe(true);
      await expect.poll(() => open).toBe(1);
      await talk(`續期第 ${String(round)} 次之後`);
    }
    expect(most).toBeLessThanOrEqual(2);
  });

  test('同一個人續期、舊 cookie 過期之後：下行沒斷，狀態列沒說重新連線，歷史沒重讀，回覆從原本那條 socket 進來（#2484）', async () => {
    const { origin, ticket } = await startWithEmbedLogin(
      [{ content: '第一句的回覆。' }, { content: '舊的過期之後的回覆。' }],
      60,
    );
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    // 「正在重新連線」與「已重新連線」都只在狀態列待一下：在頁面裡每 50 毫秒看一次，出現過就記住。
    await page.addInitScript(() => {
      const flags = window as unknown as { reconnectSeen: boolean };
      flags.reconnectSeen = false;
      setInterval(() => {
        const text = document.querySelector('nexus-chat')?.shadowRoot?.textContent ?? '';
        if (text.includes('重新連線')) flags.reconnectSeen = true;
      }, 50);
    });
    const sockets: { ws: import('playwright-core').WebSocket; frames: string[] }[] = [];
    page.on('websocket', (ws) => {
      if (!ws.url().endsWith('/embed/threads/mux')) return;
      const entry = { ws, frames: [] as string[] };
      sockets.push(entry);
      ws.on('framereceived', ({ payload }) => entry.frames.push(String(payload)));
    });
    const histories: string[] = [];
    page.on('request', (request) => {
      if (/\/threads\/[^/]+\/history(?:\?|$)/u.test(new URL(request.url()).pathname)) {
        histories.push(request.url());
      }
    });
    await gotoBare(page, origin);
    const firstExpiresAt = Number(await signIn(page, await ticket()));
    await send(page, '你好');
    await expect
      .poll(() => transcript(page).getByText('第一句的回覆。').count(), { timeout: 30_000 })
      .toBe(1);
    await settled(page);
    // 換票之前升級被 401 拒掉的那條、第一次換票之前的那一代都已經關了：續期前還開著的只剩一條。
    const live = sockets.filter(({ ws }) => !ws.isClosed());
    expect(live).toHaveLength(1);
    const socketsBefore = sockets.length;
    const historiesBefore = histories.length;

    // 拖到舊 cookie 還剩 30 秒才續期：新的那顆比舊的晚 30 秒過期，舊的過期之後還有時間講一句。
    await page.waitForTimeout(Math.max(0, firstExpiresAt - 30_000 - Date.now()));
    await signIn(page, await ticket());
    await page.waitForTimeout(Math.max(0, firstExpiresAt + 2_000 - Date.now()));

    const framesAtExpiry = live[0]!.frames.length;
    await send(page, '舊的過期了嗎');
    await expect
      .poll(() => transcript(page).getByText('舊的過期之後的回覆。').count(), { timeout: 30_000 })
      .toBe(1);
    await settled(page);
    expect(sockets).toHaveLength(socketsBefore);
    expect(live[0]!.ws.isClosed()).toBe(false);
    // 回覆的字可能分好幾段送，看「過期之後這條 socket 收到過資料」就好。
    expect(
      live[0]!.frames.slice(framesAtExpiry).some((frame) => frame.includes('"t":"data"')),
    ).toBe(true);
    expect(histories).toHaveLength(historiesBefore);
    expect(
      await page.evaluate(() => (window as unknown as { reconnectSeen: boolean }).reconnectSeen),
    ).toBe(false);
    expect(await transcript(page).getByText('第一句的回覆。').count()).toBe(1);
  }, 150_000);

  test('沒換票被 401 擋下：發 unauthorized（不 bubble）；交回 signIn 之後講得了話', async () => {
    const { origin, ticket } = await startWithEmbedLogin([{ content: '收到。' }]);
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    // 不 bubble 的事件 capture 階段照樣經過 window：元件升級之前就聽著，第一下也錄得到。
    await page.addInitScript(() => {
      const seen: unknown[] = [];
      (window as unknown as { ticketNeeded: unknown[] }).ticketNeeded = seen;
      window.addEventListener(
        'nexus-ticket-needed',
        (event) => seen.push({ detail: (event as CustomEvent).detail, bubbles: event.bubbles }),
        true,
      );
    });
    const needed = () =>
      page.evaluate(() => (window as unknown as { ticketNeeded: unknown[] }).ticketNeeded);
    await gotoBare(page, origin);
    await expect
      .poll(needed, { timeout: 30_000 })
      .toEqual([{ detail: { reason: 'unauthorized' }, bubbles: false }]);

    await signIn(page, await ticket());
    await send(page, '你好');
    await expect
      .poll(() => transcript(page).getByText('收到。').count(), { timeout: 30_000 })
      .toBe(1);
    expect(await needed()).toHaveLength(1);
  });

  test('被撤權：講沒有權限、不再重開下行；對應加回來、再換一次票就接回這一條（#2490）', async () => {
    const { origin, ticket } = await startWithEmbedLogin([
      { content: '撤權之前的回覆。' },
      { content: '接回來之後的回覆。' },
    ]);
    const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
    /** 元件每一次想開下行：mux 升級、socket 上的 `open`、退回 SSE 的請求。 */
    let attempts = 0;
    /** 下行收到的 401：mux 上那條串流的 `head`，或 SSE 的回應。 */
    let unauthorized = 0;
    const isStream = (url: string) =>
      /^\/embed\/threads\/[^/]+\/stream$/u.test(new URL(url).pathname);
    page.on('websocket', (ws) => {
      if (!ws.url().endsWith('/embed/threads/mux')) return;
      attempts += 1;
      ws.on('framesent', ({ payload }) => {
        const frame = JSON.parse(String(payload)) as { t?: string; path?: string };
        if (frame.t === 'open' && frame.path?.endsWith('/stream') === true) attempts += 1;
      });
      ws.on('framereceived', ({ payload }) => {
        const frame = JSON.parse(String(payload)) as { t?: string; status?: number };
        if (frame.t === 'head' && frame.status === 401) unauthorized += 1;
      });
    });
    page.on('request', (request) => {
      if (isStream(request.url())) attempts += 1;
    });
    page.on('response', (response) => {
      if (isStream(response.url()) && response.status() === 401) unauthorized += 1;
    });
    await gotoBare(page, origin);
    await signIn(page, await ticket());
    await send(page, '你好');
    await expect
      .poll(() => transcript(page).getByText('撤權之前的回覆。').count(), { timeout: 30_000 })
      .toBe(1);
    await settled(page);

    // 換票之前那次開線本來就是 401：只看撤權之後多出來的。
    const unauthorizedBeforeRevoke = unauthorized;
    const table = join(serve!.home, 'embed-identities.json');
    const rewrite = async (mappings: unknown[], at: Date) => {
      await writeFile(table, JSON.stringify({ version: 1, mappings }), { mode: 0o600 });
      await utimes(table, at, at);
    };
    await rewrite(
      [{ embedder: 'crm', subject: 'bob', userId: 'bob' }],
      new Date(Date.now() + 60_000),
    );
    await expect
      .poll(() => unauthorized, { timeout: 30_000 })
      .toBeGreaterThan(unauthorizedBeforeRevoke);
    const refusal = () => chat(page).getByText(EMBED_UNAUTHORIZED_TEXT).count();
    await expect.poll(refusal, { timeout: 30_000 }).toBe(1);
    const refusedAt = attempts;
    await page.waitForTimeout(5_000);
    expect(attempts).toBe(refusedAt);
    expect(await refusal()).toBe(1);

    await rewrite(
      [
        { embedder: 'crm', subject: 'alice', userId: 'alice' },
        { embedder: 'crm', subject: 'bob', userId: 'bob' },
      ],
      new Date(Date.now() + 120_000),
    );
    await signIn(page, await ticket());
    await expect.poll(refusal, { timeout: 30_000 }).toBe(0);
    expect(await transcript(page).getByText('撤權之前的回覆。').count()).toBe(1);
    await send(page, '回來了嗎');
    await expect
      .poll(() => transcript(page).getByText('接回來之後的回覆。').count(), { timeout: 30_000 })
      .toBe(1);
  }, 120_000);

  test('用過的票：signIn reject ticket_invalid', async () => {
    const { origin, ticket } = await startWithEmbedLogin([{ content: '用不到' }]);
    const page = await browser.newPage();
    await gotoBare(page, origin);
    const used = await ticket();
    await signIn(page, used);
    const failure = await page.evaluate(async (value) => {
      const element = document.querySelector('nexus-chat') as unknown as {
        signIn(ticket: string): Promise<unknown>;
      };
      return element.signIn(value).then(
        () => undefined,
        (error: { name: string; code: string }) => ({ name: error.name, code: error.code }),
      );
    }, used);
    expect(failure).toEqual({ name: 'NexusSignInError', code: 'ticket_invalid' });
  });
});

describe('對話捲軸的把手（#4292）', () => {
  test('元件頂端捲出宿主頁的畫面時，在 thumb 上按一下：讀的位置不動，也不變成貼底', async () => {
    const chrome = await launchWithClassicScrollbars();
    try {
      const paragraphs = (label: string) =>
        Array.from({ length: 20 }, (_, i) => `${label} 第 ${String(i)} 段。`).join('\n\n');
      const figure = {
        name: 'diagram',
        args: {
          type: 'line',
          title: '月趨勢',
          data: { labels: ['1月', '2月'], series: [{ name: 'A', values: [3, 5] }] },
        },
      };
      const page = await openDemo(
        [
          { content: '', toolCalls: [figure] },
          ...['甲', '乙', '丙', '丁'].map((label) => ({ content: paragraphs(label) })),
        ],
        undefined,
        undefined,
        undefined,
        chrome,
      );
      for (const label of ['甲', '乙', '丙', '丁']) {
        await send(page, `要${label}`);
        await transcript(page).getByText(`${label} 第 19 段。`).waitFor({ timeout: 30_000 });
        await settled(page);
      }
      await page.evaluate(() => {
        const chat = document.querySelector<HTMLElement>('nexus-chat')!;
        chat.style.cssText = 'position:absolute;left:0;top:0;width:600px;height:700px;z-index:99';
        document.body.append(chat);
        const tall = document.createElement('div');
        tall.style.height = '3000px';
        document.body.append(tall);
        for (const each of [document.documentElement, document.body]) {
          each.style.height = 'auto';
          each.style.overflow = 'visible';
        }
        window.scrollTo(0, 200);
      });
      await page.waitForTimeout(800);
      const viewport = page.locator('nexus-chat [data-slot="message-scroller-viewport"]');
      await viewport.evaluate((el) => {
        el.scrollTop = el.scrollHeight - el.clientHeight - 500;
      });
      await page.waitForTimeout(400);
      const read = () =>
        viewport.evaluate((el) => ({
          top: el.scrollTop,
          distance: el.scrollHeight - el.clientHeight - el.scrollTop,
        }));
      const before = await read();
      const { x, y, edge } = await viewport.evaluate((node) => {
        const el = node as HTMLElement;
        const box = el.getBoundingClientRect();
        const scale = box.height / el.scrollHeight;
        return {
          x: box.right - (el.offsetWidth - el.clientWidth) / 2,
          y: box.top + (el.scrollTop + el.clientHeight / 2) * scale,
          edge: box.top,
        };
      });
      expect(edge, '元件頂端要在畫面外').toBeLessThan(0);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.waitForTimeout(300);
      expect.soft(await read(), '按住時').toEqual(before);
      await page.mouse.up();
      await page.waitForTimeout(500);
      expect.soft(await read(), '放開後').toEqual(before);
    } finally {
      await chrome.close();
    }
  });
});
