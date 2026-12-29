import type { Browser } from 'playwright-core';

/**
 * 關掉這顆瀏覽器開著的所有頁面。要在收 serve（與代理）之前呼叫：留著的頁面會一直重連舊的埠，
 * 系統把那個埠分給同時在跑的另一個檔之後，請求就打到別人的伺服器上（#4646）。漏呼叫由 `open-pages.setup.ts` 報紅。
 */
export async function closePages(browser: Browser): Promise<void> {
  for (const context of browser.contexts()) await context.close();
}
