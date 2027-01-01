/**
 * 真瀏覽器 e2e 的啟動檢查（#4326）：CI 在跑 per-thread 的瀏覽器測試之前，用同一份環境先跑這一檔，起來的不是 per-thread 加組合行程就紅。
 * 其餘是壞樣本：故意起錯的，檢查要說得出少了哪一種行程。
 */
import { afterEach, expect, test, vi } from 'vitest';

import { startE2eServe } from './serve';
import { missingShippedProcesses } from './shipped-processes';

afterEach(() => {
  vi.unstubAllEnvs();
});

async function missing(extraRows = '', waitMs?: number): Promise<string[]> {
  const serve = await startE2eServe([{ content: '好。' }], extraRows);
  return await missingShippedProcesses(serve.pid(), waitMs);
}

test('這份環境起來的是 per-thread 加組合行程', async () => {
  expect(await missing()).toEqual([]);
});

test('壞樣本：起來的是 single', async () => {
  vi.stubEnv('NEXUS_E2E_PROCESS_MODEL', '');
  vi.stubEnv('NEXUS_E2E_COMPOSITION', '');
  expect(await missing()).toEqual([
    'nexus-supervisor',
    'nexus-composition',
    'conversation-process',
  ]);
});

test('壞樣本：per-thread 但沒有組合行程', async () => {
  vi.stubEnv('NEXUS_E2E_COMPOSITION', '');
  expect(await missing()).toEqual(['nexus-composition']);
});

test('壞樣本：一直沒有對話行程', async () => {
  const noWarmPool = '- id: thread-capacity\n  config: { warmProcesses: 0 }\n';
  expect(await missing(noWarmPool, 2_000)).toEqual(['nexus-composition', 'conversation-process']);
});

test('壞樣本：出貨的行程是別台 serve 的', async () => {
  const shipped = await startE2eServe([{ content: '好。' }]);
  expect(await missingShippedProcesses(shipped.pid())).toEqual([]);
  vi.stubEnv('NEXUS_E2E_PROCESS_MODEL', '');
  vi.stubEnv('NEXUS_E2E_COMPOSITION', '');
  expect(await missing()).toEqual([
    'nexus-supervisor',
    'nexus-composition',
    'conversation-process',
  ]);
});
