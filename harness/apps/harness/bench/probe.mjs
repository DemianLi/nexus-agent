/* global process */
/**
 * `bench` 掛進被量的 serve 行程的探針（`node --expose-gc --import <這支>`）。收到 `SIGUSR2` 就強制回收，往 stderr
 * 寫一行：這個行程的入口與 `heapUsed`、`external`。`Buffer` 不在 heap 上，只算 `heapUsed` 看不到它。
 */

import { setImmediate } from 'node:timers/promises';

process.on('SIGUSR2', async () => {
  // 回收 `Buffer` 的背後記憶體要靠 finalizer，一次回收不夠。
  for (let i = 0; i < 4; i += 1) {
    globalThis.gc();
    await setImmediate();
  }
  const { heapUsed, external } = process.memoryUsage();
  process.stderr.write(
    `\nNEXUS_BENCH ${JSON.stringify({ entry: process.argv[1], heapUsed, external })}\n`,
  );
});
