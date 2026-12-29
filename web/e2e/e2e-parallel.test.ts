// @vitest-environment node
import { describe, expect, it, onTestFinished, vi } from 'vitest';

/** 真瀏覽器 e2e 同時跑幾檔，由 `vitest.e2e.config.ts` 載入當下的環境決定。 */
describe('vitest.e2e.config 同時跑幾檔', () => {
  it.each([
    ['single（什麼都沒設）', '', '', true, 3],
    ['per-thread', 'per-thread', '', true, 3],
    ['langgraph', '', 'langgraph', true, 3],
    ['native', '', 'native', false, 1],
  ])('%s', async (_name, processModel, loop, fileParallelism, maxWorkers) => {
    vi.stubEnv('NEXUS_E2E_PROCESS_MODEL', processModel);
    vi.stubEnv('NEXUS_E2E_AGENT_LOOP', loop);
    vi.resetModules();
    onTestFinished(() => void vi.unstubAllEnvs());
    const config = (await import('../vitest.e2e.config')).default;
    expect(config.test).toMatchObject({ fileParallelism, maxWorkers });
  });
});
