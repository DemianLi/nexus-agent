import { chromium, type Browser } from 'playwright-core';

const DISABLE_FEATURES = '--disable-features=';

async function playwrightDisabledFeatures(): Promise<string> {
  // `Browser.getBrowserCommandLine` 要有 `--enable-automation` 才回。
  const probe = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: ['--enable-automation'],
  });
  const session = await probe.newBrowserCDPSession();
  const { arguments: argv } = await session.send('Browser.getBrowserCommandLine');
  await probe.close();
  const found = argv.find((arg) => arg.startsWith(DISABLE_FEATURES));
  if (found === undefined) throw new Error(`Playwright 沒帶 ${DISABLE_FEATURES}`);
  return found;
}

/**
 * 起一個畫出傳統捲軸的 Chrome：Playwright 預設 `--hide-scrollbars`，沒接滑鼠的 mac 用浮層捲軸，兩個都關掉，捲軸才佔寬、拖得到 thumb。
 * Chrome 只認最後一個 `--disable-features`，所以併進 Playwright 原本那一串。
 */
export async function launchWithClassicScrollbars(): Promise<Browser> {
  const defaults = await playwrightDisabledFeatures();
  return chromium.launch({
    channel: 'chrome',
    headless: true,
    ignoreDefaultArgs: ['--hide-scrollbars', defaults],
    args: [`${defaults},OverlayScrollbar`],
  });
}
