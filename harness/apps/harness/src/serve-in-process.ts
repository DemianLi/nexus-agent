/**
 * 行程內起單一 server 的入口，**只給測試、`bench`、`measure` 與 `eval`**：不經啟動器，所以不起監督行程，所有 thread 在同一個行程。
 * 旗標同 `serve`（`--process-model` 不作用）。
 *
 * **不進出貨的產物**：`tsdown.config.ts` 在原始碼樹編出 `lib/serve-in-process.js`，`release:pack` 把它從產物拿掉，
 * 打包檢查（`harness/scripts/release/payload.ts`）見到它就紅。
 *
 * @module
 */

import { errorMessage } from './error-message.js';
import { installServeProcessLifecycle, runServe } from './serve-run.js';

/** 同 `serveMain` 的收尾，但不經啟動器。 */
export async function serveInProcessMain(): Promise<void> {
  const lifecycle = installServeProcessLifecycle();
  try {
    const running = await runServe({ argv: process.argv.slice(2) });
    if (running === undefined) {
      lifecycle.uninstall();
      return;
    }
    lifecycle.attach(running);
  } catch (error) {
    console.error(errorMessage(error));
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await serveInProcessMain();
}
