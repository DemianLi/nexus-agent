import { defineConfig } from 'vitest/config';

import { pathsPlugin } from '../../../vitest.shared.ts';

/**
 * 部分測試要起真的子行程（stdio MCP server，`node --import tsx …`），啟動成本在 `tsx` 的載入：CI 的 runner 在其他套件併行時會貼著
 * vitest 預設的 5 秒，所以整個套件一次放寬。
 */
export default defineConfig({
  plugins: [pathsPlugin()],
  test: {
    testTimeout: 30_000,
  },
});
