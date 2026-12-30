/**
 * e2e 的 `chromium.launch` 都包在這裡：卡住的 Chrome 收掉重開一次，跑完檢查沒關的頁面。由 `vitest.e2e.config.ts` 的 `setupFiles` 載入。
 *
 * 每條瀏覽器測試跑完還有開著的頁面就紅（#4646），新的檔漏呼叫 `closePages` 也擋得到。
 * 這裡的 `afterEach` 登記得比測試檔早，預設的 hook 順序下最後才跑，看到的是檔案自己收完之後的樣子。
 */
import { chromium, errors, type Browser } from 'playwright-core';
import { afterEach } from 'vitest';

import { closePages } from './close-pages';

/** 單次啟動的上限。兩次加起來要短於 `vitest.e2e.config.ts` 的 `hookTimeout`，否則 hook 先逾時，輪不到重開。 */
const LAUNCH_TIMEOUT = 45_000;

const browsers = new Set<Browser>();
const launch = chromium.launch.bind(chromium);

/**
 * Chrome 偶發起了行程卻一直不回應。`launch` 逾時不保證行程已經收掉，沒回來的那顆 `afterAll` 也關不到。
 * 只認「逾時而且起過行程」：收掉那一次的行程群組後回傳 `true`；其他失敗回傳 `false`。
 */
function killHungChrome(error: unknown): boolean {
  if (!(error instanceof errors.TimeoutError)) return false;
  // `launch` 沒回來就沒有行程物件，pid 只在錯誤訊息的 call log 裡。
  const pid = /<launched> pid=(\d+)/.exec(error.message)?.[1];
  if (pid === undefined) return false;
  try {
    // Playwright 讓 Chrome 當行程群組的首領，負的 pid 只收到這一次起的那一組。
    process.kill(-Number(pid), 'SIGKILL');
  } catch (killError) {
    if ((killError as NodeJS.ErrnoException).code !== 'ESRCH') throw killError;
  }
  return true;
}

chromium.launch = async (options) => {
  const attempt = () => launch({ timeout: LAUNCH_TIMEOUT, ...options });
  const browser = await attempt().catch((error: unknown) => {
    if (!killHungChrome(error)) throw error;
    console.warn('Chrome 啟動逾時，已收掉那一組行程，重開一次。');
    return attempt().catch((retryError: unknown) => {
      if (!killHungChrome(retryError)) throw retryError;
      throw new Error('Chrome 沒起來：重開一次後啟動仍然逾時。', { cause: retryError });
    });
  });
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
