import { defineConfig } from 'vitest/config';

import { vitestExecArgv } from './vitest.shared';

/** 同時跑幾檔：`NEXUS_MEASURE_WORKERS` 沒設或 `1` 是一次一檔，`2`、`3` 是同時幾檔（量測用，#4605）；其他值拋錯。 */
const workers = process.env.NEXUS_MEASURE_WORKERS ?? '1';
if (!['1', '2', '3'].includes(workers)) {
  throw new Error(`NEXUS_MEASURE_WORKERS 只認 1、2、3（或不設），收到 ${JSON.stringify(workers)}`);
}

/**
 * 真瀏覽器對話 e2e（`e2e/**\/*.e2e.ts`，#1602）的測試設定。
 * 跟 `vitest.config.ts` 分開：它要先有 web 的 build 產物、要起 serve 與 Chrome；
 * serve 用的 `lib/` 由 `globalSetup` 編。跑法見 `package.json` 的 `test:e2e`。
 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['e2e/**/*.e2e.ts'],
    globalSetup: ['e2e/build-lib.global-setup.ts'],
    ...(workers === '1'
      ? { fileParallelism: false }
      : { fileParallelism: true, maxWorkers: Number(workers) }),
    testTimeout: 180_000,
    hookTimeout: 120_000,
    execArgv: vitestExecArgv,
  },
});
