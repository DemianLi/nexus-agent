import { defineConfig } from 'vitest/config';

import { pathsPlugin, tracingEnvSetup } from '../../../vitest.shared.ts';

/**
 * 部分測試要起真的子行程（stdio MCP server，`node --import tsx …`），啟動成本在 `tsx` 的載入：本機約 0.5 秒，CI 的 runner 在其他套件
 * 併行時量到 2.5–4.7 秒，貼著 vitest 預設的 5 秒，所以整個套件一次放寬。
 */
export default defineConfig({
  plugins: [pathsPlugin()],
  test: {
    setupFiles: [tracingEnvSetup],
    testTimeout: 30_000,
  },
});
