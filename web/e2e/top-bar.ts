import type { Page } from 'playwright-core';

/** Tailwind 的 `sm`：比這窄時管理員的鈕收在「更多」裡（`src/app/top-bar.tsx`）。 */
const SM = 640;

/** 按頂列上管理員的那一顆。 */
export async function openFromTopBar(
  page: Page,
  name: '使用統計' | 'MCP 連線' | '帳號管理',
): Promise<void> {
  if ((page.viewportSize()?.width ?? 0) < SM) {
    await page.getByRole('button', { name: '更多' }).click();
    await page.getByRole('menuitem', { name }).click();
  } else {
    await page.getByRole('button', { name }).click();
  }
}
