/**
 * 每條瀏覽器測試跑完還有開著的頁面就紅（#4646），新的檔漏呼叫 `closePages` 也擋得到。由 `vitest.e2e.config.ts` 的 `setupFiles` 載入。
 * 這裡的 `afterEach` 登記得比測試檔早，預設的 hook 順序下最後才跑，看到的是檔案自己收完之後的樣子。
 */
import { chromium, type Browser } from 'playwright-core';
import { afterEach } from 'vitest';

import { closePages } from './close-pages';

const browsers = new Set<Browser>();
const launch = chromium.launch.bind(chromium);
chromium.launch = async (options) => {
  const browser = await launch(options);
  browsers.add(browser);
  return browser;
};

afterEach(async () => {
  const left: string[] = [];
  for (const browser of browsers) {
    left.push(
      ...browser.contexts().flatMap((context) => context.pages().map((page) => page.url())),
    );
    // 關掉，紅的只有漏關的這一條。
    await closePages(browser);
  }
  if (left.length > 0) {
    throw new Error(`測試結束時還有開著的頁面，收 serve 之前要呼叫 closePages：${left.join('、')}`);
  }
});
