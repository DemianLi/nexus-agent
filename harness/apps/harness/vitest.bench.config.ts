import { defineConfig } from 'vitest/config';

import { pathsPlugin, sourceHook, tracingEnvSetup } from '../../../vitest.shared.ts';

/**
 * 效能與記憶體閘門：只收 `bench/**\/*.bench.ts`，一般的 `vitest.config.ts` 收不到它們。被量的是建好的
 * `lib/serve.js` 子行程，所以跑之前要 `build:lib`（`bench` 這個 script 會先建）。預算在 `bench/budgets.ts`。
 *
 * 一次只跑一個案例：同時跑的話彼此搶 CPU，時間就不能比。
 */
export default defineConfig({
  plugins: [pathsPlugin()],
  test: {
    execArgv: sourceHook(),
    include: ['bench/**/*.bench.ts'],
    // 量測值與預算過了也要印：vitest 在代理環境會自己換成只印失敗的 reporter。
    reporters: ['default'],
    setupFiles: [tracingEnvSetup],
    fileParallelism: false,
    maxWorkers: 1,
    retry: 0,
    testTimeout: 600_000,
  },
});
