import { defineConfig } from 'vitest/config';

import { vitestExecArgv } from './vitest.shared';

/** native agent loop 那一輪一次一檔；single 與 per-thread 同時跑 3 檔。 */
const native = process.env.NEXUS_E2E_AGENT_LOOP === 'native';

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
    setupFiles: ['e2e/open-pages.setup.ts'],
    fileParallelism: !native,
    maxWorkers: native ? 1 : 3,
    testTimeout: 180_000,
    hookTimeout: 120_000,
    execArgv: vitestExecArgv,
  },
});
