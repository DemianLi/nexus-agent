import { configDefaults, defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';

import { vitestExecArgv } from './vitest.shared';

/** 量測用：同時跑幾檔，沒設或 `1` 是一次一檔。 */
const workers = Number(process.env.NEXUS_MEASURE_WORKERS || '1');
if (!Number.isInteger(workers) || workers < 1) {
  throw new Error(`NEXUS_MEASURE_WORKERS 要是正整數，收到 ${process.env.NEXUS_MEASURE_WORKERS}`);
}
/** 量測用：`1` 時 `embed.e2e.ts` 的續期那一條改由 {@link SPLIT_FILE} 跑。 */
const split = process.env.NEXUS_MEASURE_SPLIT === '1';
const SPLIT_FILE = 'e2e/embed-renew.e2e.ts';

/** vitest 沒有快取時照檔案大小排，拆出來的檔只有幾行、會排到最後；它最先跑，其餘照舊。 */
class SplitFirst extends BaseSequencer {
  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    const isSplit = (file: TestSpecification) => file.moduleId.endsWith(`/${SPLIT_FILE}`);
    return [...sorted.filter(isSplit), ...sorted.filter((file) => !isSplit(file))];
  }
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
    exclude: [...configDefaults.exclude, ...(split ? [] : [SPLIT_FILE])],
    ...(workers === 1 ? { fileParallelism: false } : { maxWorkers: workers }),
    ...(split ? { sequence: { sequencer: SplitFirst } } : {}),
    testTimeout: 180_000,
    hookTimeout: 120_000,
    execArgv: vitestExecArgv,
  },
});
