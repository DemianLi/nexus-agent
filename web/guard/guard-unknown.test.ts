// @vitest-environment node
/**
 * 瀏覽器護欄：「上一次的結果不明」的面板（#4801，`?overlay=unknown-*`）。量具在 `harness.ts`。
 * 設了 `NEXUS_UNKNOWN_SHOTS=<目錄>` 會順手存 375 暗與 1280 亮的截圖。
 */
import { join } from 'node:path';
import { type Page } from 'playwright-core';
import { describe, expect, test } from 'vitest';

import { AXE_PAGE_RULES, collectAxe, freezeAnimations, openOverlay } from './harness';

const SIZES = [
  { name: '375-dark', theme: 'dark', viewport: { width: 375, height: 812 } },
  { name: '1280-light', theme: 'light', viewport: { width: 1280, height: 900 } },
] as const;

const STATES = [
  'unknown-one',
  'unknown-three',
  'unknown-unreadable',
  'unknown-truncated',
  'unknown-failed',
  'unknown-elsewhere',
  'unknown-approval',
] as const;

async function shoot(page: Page, name: string): Promise<void> {
  const dir = process.env.NEXUS_UNKNOWN_SHOTS;
  if (dir !== undefined) await page.screenshot({ path: join(dir, `${name}.png`) });
}

describe.each(SIZES)('結果不明的面板：$name', ({ name: size, theme, viewport }) => {
  test.each(STATES)('%s：axe 沒有違規、沒有橫向捲動、按鈕夠高', async (state) => {
    const page = await openOverlay(state, theme, {
      viewport,
      marks: {},
      ready: '[data-slot="pending-panel"]',
    });
    if (state === 'unknown-failed' || state === 'unknown-elsewhere') {
      await page.getByRole('button', { name: '再做一次' }).click();
      await page.getByRole('alert').waitFor();
    }
    await freezeAnimations(page);
    const { overflow, heights } = await page.evaluate(() => {
      const panel = document.querySelector('[data-slot="pending-panel"]')!;
      // 外框卡自己的 `scrollWidth` 量不得：邊框光的裝飾層比卡寬（核准卡也一樣）。量內容有沒有超出卡，與裡面的捲動區。
      const { left, right } = panel.getBoundingClientRect();
      const inner = [...panel.querySelectorAll('*')];
      return {
        overflow: [
          ...(document.documentElement.scrollWidth > window.innerWidth ? ['整頁'] : []),
          ...inner
            .filter(
              (el) =>
                (el.getClientRects().length > 0 &&
                  (el.getBoundingClientRect().right > right + 0.5 ||
                    el.getBoundingClientRect().left < left - 0.5)) ||
                (getComputedStyle(el).overflowX !== 'visible' &&
                  el.clientWidth > 1 &&
                  el.scrollWidth > el.clientWidth),
            )
            .map((el) => `${el.tagName} ${el.getAttribute('class') ?? ''}`),
        ],
        heights: [...panel.querySelectorAll('[data-slot="button"]')].map(
          (el) => el.getBoundingClientRect().height,
        ),
      };
    });
    if (state !== 'unknown-approval') {
      const region = page.getByRole('group', { name: '上一次與眼前的動作' });
      // 上限是容器高的 40%（`40cqb`）；測試頁的容器是整個視窗扣掉上下留白。
      const height = await region.evaluate((el) => el.getBoundingClientRect().height);
      expect(height).toBeLessThanOrEqual(viewport.height * 0.4);
      expect(await region.getAttribute('tabindex')).toBe('0');
    }
    await shoot(page, `${state}-${size}`);
    expect(overflow).toEqual([]);
    expect(heights.length).toBeGreaterThan(0);
    expect(new Set(heights)).toEqual(new Set([viewport.width < 1024 ? 44 : 36]));
    const axe = await collectAxe(page);
    expect(
      axe.violations.filter((v) => !AXE_PAGE_RULES.some((rule) => v.key.startsWith(rule))),
    ).toEqual([]);
  });
});
