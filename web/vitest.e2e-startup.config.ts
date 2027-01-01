import { defineConfig } from 'vitest/config';

import { vitestExecArgv } from './vitest.shared';

/** 真瀏覽器 e2e 的啟動檢查（`e2e/shipped-processes.startup.ts`）。跟 `vitest.e2e.config.ts` 分開：它只在 per-thread 那一輪、整組 e2e 之前跑。 */
export default defineConfig({
  test: {
    environment: 'node',
    include: ['e2e/shipped-processes.startup.ts'],
    globalSetup: ['e2e/build-lib.global-setup.ts'],
    testTimeout: 180_000,
    execArgv: vitestExecArgv,
  },
});
