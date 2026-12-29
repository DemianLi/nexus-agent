/**
 * 工具畫的圖直接顯示在回答裡（#3302）：真的 serve（模型換成腳本）、serve 供應的出貨網頁、本機 Chrome。
 * 驗：折線圖與流程圖都出現、沒有 `present` 卡、選單四項、下載的檔案打得開、重整後圖還在、圖是 `<img>` 而不是內嵌 SVG。
 */
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';

import { closePages } from './close-pages';
import { shot } from './shot';
import { startE2eServe, type E2eServe, type ScriptTurn } from './serve';

let browser: Browser;
let serve: E2eServe | undefined;

beforeAll(async () => {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});
afterAll(async () => {
  await browser.close();
});
afterEach(async () => {
  await closePages(browser);
  await serve?.close();
  serve = undefined;
});

const TURNS: ScriptTurn[] = [
  {
    content: '先畫趨勢，再畫流程。',
    toolCalls: [
      {
        name: 'diagram',
        args: {
          type: 'line',
          title: '月趨勢',
          data: {
            labels: ['1月', '2月', '3月', '4月'],
            series: [{ name: 'A', values: [3, 5, 4, 8] }],
          },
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
              { id: 'b', label: '審核', shape: 'decision' },
              { id: 'c', label: '結束', shape: 'terminal' },
            ],
            edges: [
              { from: 'a', to: 'b' },
              { from: 'b', to: 'c', label: '通過' },
            ],
          },
        },
      },
    ],
  },
  { content: '圖在上面。' },
];

async function open(): Promise<Page> {
  serve = await startE2eServe(TURNS);
  const page = await browser.newPage();
  await serve.signIn(page);
  await page.goto(serve.url);
  await page.getByRole('textbox', { name: '要說的話' }).fill('畫趨勢與流程');
  await page.getByRole('button', { name: '送出', exact: true }).click();
  return page;
}

describe('回答裡的圖', () => {
  test('兩張圖依序出現、是圖片、沒有 present，重整後還在', async () => {
    const page = await open();
    await page.setViewportSize({ width: 1600, height: 900 });
    const figures = page.getByTestId('figure');
    await expect.poll(() => figures.count(), { timeout: 30_000 }).toBe(2);
    expect(await figures.nth(0).getAttribute('aria-label')).toBe('圖：月趨勢');
    expect(await figures.nth(1).getAttribute('aria-label')).toBe('圖：申請流程');
    for (const index of [0, 1]) {
      const image = figures.nth(index).getByTestId('figure-image');
      expect(await image.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
      expect(await image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(
        0,
      );
    }
    for (const index of [0, 1]) {
      const image = figures.nth(index).getByTestId('figure-image');
      const [card, box, natural, background] = await Promise.all([
        figures.nth(index).boundingBox(),
        image.boundingBox(),
        image.evaluate((node: HTMLImageElement) => node.width),
        figures.nth(index).evaluate((node) => getComputedStyle(node).backgroundColor),
      ]);
      expect(Math.abs(box!.width - natural)).toBeLessThanOrEqual(1);
      expect(Math.abs(box!.x + box!.width / 2 - (card!.x + card!.width / 2))).toBeLessThanOrEqual(
        1,
      );
      expect(background).toBe('rgba(0, 0, 0, 0)');
      expect(await image.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe(
        'rgba(0, 0, 0, 0)',
      );
    }
    expect(await page.locator('svg[role="img"][aria-label="月趨勢"]').count()).toBe(0);
    expect(await page.getByText('present', { exact: true }).count()).toBe(0);

    await shot(page, 'figure-inline');
    await page.reload();
    await expect.poll(() => page.getByTestId('figure').count(), { timeout: 30_000 }).toBe(2);
  });

  test('選單四項：下載 SVG、PNG、JPG 的檔案打得開；點得到「複製為圖片」', async () => {
    const page = await open();
    const figure = page.getByTestId('figure').first();
    await figure.waitFor({ timeout: 30_000 });
    const files: Record<string, Buffer> = {};
    for (const [item, ext] of [
      ['下載 SVG', 'svg'],
      ['下載 PNG', 'png'],
      ['下載 JPG', 'jpg'],
    ] as const) {
      await figure.getByRole('button', { name: '「月趨勢」的選項' }).click();
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: item }).click(),
      ]);
      expect(download.suggestedFilename()).toBe(`月趨勢.${ext}`);
      const path = await download.path();
      const { readFileSync } = await import('node:fs');
      files[ext] = readFileSync(path);
    }
    expect(files.svg!.toString('utf8').startsWith('<svg ')).toBe(true);
    expect(files.png!.subarray(1, 4).toString('latin1')).toBe('PNG');
    expect([...files.jpg!.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);

    await figure.getByRole('button', { name: '「月趨勢」的選項' }).click();
    await page.getByRole('button', { name: '複製為圖片' }).click();
    await page.waitForTimeout(500);
  });

  test('點圖開原尺寸對話框', async () => {
    const page = await open();
    await page.setViewportSize({ width: 420, height: 900 });
    const figure = page.getByTestId('figure').first();
    await figure.waitFor({ timeout: 30_000 });
    await figure.getByRole('button', { name: '看原圖：月趨勢' }).click();
    await page.getByTestId('figure-image-full').waitFor();
  });
});
