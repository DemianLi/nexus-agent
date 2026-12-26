/**
 * 產品路徑上的釘選與封存：真 `runServe`、真落盤。
 *
 * 規則與回應形狀在 [`thread-organization.test.ts`](./thread-organization.test.ts) 與
 * [`thread-organization-wire.test.ts`](./thread-organization-wire.test.ts)；這一檔問的是只有產品路徑上量得到的：
 *
 * 1. **重啟之後集合還在**，而且 `GET /threads` 帶得出來——「存在伺服器端」這一句話的落地。
 * 2. **「存在嗎」問到磁碟**：重啟之後沒開過的會話（只在磁碟上）釘得了；不存在的、別的專案的釘不了。
 * 3. **封存的會話冷啟動也不跑模型**：重啟之後第一句話送到封存的會話，日誌上沒有新的 `turn/start`；取消封存就恢復。
 */

import { appendFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  generationLogFilename,
  SESSION_LOG_FORMAT_VERSION,
  sessionDirectoryName,
} from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';
import { serveClient } from './fixtures.js';
import { projectKey } from './jsonl-session-store.js';
import {
  sessionEventsOf,
  settledSessionEvents,
  writeGenerationFile,
} from './session-files.fixture.js';
import {
  startServeUnderTest,
  driveTurn,
  SERVE_TEST_TIMEOUT_MS,
} from './serve-under-test.fixture.js';
import type { ServeUnderTest } from './serve-under-test.fixture.js';

let running: ServeUnderTest | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

async function start(root: string): Promise<ServeUnderTest> {
  running = await startServeUnderTest({
    argv: ['--port', '0', '--session-log', root],
    log: () => undefined,
    env: {},
  });
  return running as ServeUnderTest;
}

async function stop(server: ServeUnderTest): Promise<void> {
  await server.close();
  running = undefined;
}

function readEvents(root: string, threadId: string): Promise<readonly SessionEvent[]> {
  return sessionEventsOf(join(root, projectKey(process.cwd())), threadId);
}

function countBlockedEnds(events: readonly SessionEvent[]): number {
  return events.filter(
    (event) =>
      event.type === 'turn/end' &&
      (event.data as { reason?: { kind?: string } }).reason?.kind === 'blocked',
  ).length;
}

async function blockedEnds(root: string, threadId: string): Promise<number> {
  return countBlockedEnds(await readEvents(root, threadId));
}

/** serve 還開著時等 `blocked` 的收尾落盤：寫到一半的行當成還沒到。 */
async function untilBlockedEnd(root: string, ms = 5000): Promise<void> {
  const events = await settledSessionEvents(
    join(root, projectKey(process.cwd())),
    (soFar) => countBlockedEnds(soFar) === 1,
    ms,
  );
  // 到時限而沒有半行時照樣回，所以筆數要再量一次。
  expect(countBlockedEnds(events)).toBe(1);
}

async function turnStarts(root: string, threadId: string): Promise<number> {
  return (await readEvents(root, threadId)).filter((event) => event.type === 'turn/start').length;
}

async function sets(server: ServeUnderTest) {
  const listed = await (await serveClient(server)).listThreads();
  if (listed.kind !== 'ok') throw new Error(`列表失敗：${listed.message}`);
  return {
    pinned: listed.result.pinnedThreadIds,
    archived: listed.result.archivedThreadIds,
  };
}

describe('serve 上的釘選與封存', () => {
  it(
    '重啟之後集合與順序還在；磁碟上的會話釘得了，不存在的釘不了，封存的不能釘',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'nexus-serve-org-'));
      const first = await start(root);
      await driveTurn(first, 'alpha', '第一條');
      await driveTurn(first, 'beta', '第二條');
      await driveTurn(first, 'gamma', '第三條');
      const client = await serveClient(first);
      await client.threadPin('alpha');
      await client.threadPin('beta');
      expect(await client.threadArchive('gamma')).toMatchObject({
        result: { ok: true, value: { archivedThreadIds: ['gamma'] } },
      });
      expect(await sets(first)).toEqual({ pinned: ['beta', 'alpha'], archived: ['gamma'] });
      await stop(first);

      const second = await start(root);
      expect(await sets(second)).toEqual({ pinned: ['beta', 'alpha'], archived: ['gamma'] });
      const again = await serveClient(second);
      // 這個行程裡一條 thread 都沒開過：「存在嗎」是問磁碟問出來的。
      expect(await again.threadUnpin('beta')).toMatchObject({
        result: { ok: true, value: { pinnedThreadIds: ['alpha'] } },
      });
      expect(await again.threadPin('beta')).toMatchObject({
        result: { ok: true, value: { pinnedThreadIds: ['beta', 'alpha'] } },
      });
      expect(await again.threadPin('ghost')).toEqual({
        kind: 'ok',
        result: { ok: false, error: { code: 'thread_not_found' } },
      });
      expect(await again.threadArchive('ghost')).toEqual({
        kind: 'ok',
        result: { ok: false, error: { code: 'thread_not_found' } },
      });
      expect(await again.threadPin('gamma')).toEqual({
        kind: 'ok',
        result: { ok: false, error: { code: 'thread_archived' } },
      });
      expect(await sets(second)).toEqual({ pinned: ['beta', 'alpha'], archived: ['gamma'] });
    },
  );

  it(
    '列不出來的磁碟會話（別的工作目錄寫的）釘不了；讀不動的 header 是協定層錯誤，不是「沒有這條」',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'nexus-serve-org-hidden-'));
      const first = await start(root);
      await driveTurn(first, 'alpha', '這台的');
      await stop(first);
      // 手寫兩份世代檔：一份 header 的 cwd 是別處（列表不列，所以不能釘），一份 header 壞了。
      const directory = join(root, projectKey(process.cwd()));
      await writeGenerationFile(directory, 'elsewhere', 51, '', { cwd: '/somewhere/else' });
      await mkdir(join(directory, sessionDirectoryName('broken')));
      await writeFile(
        join(directory, sessionDirectoryName('broken'), generationLogFilename(51)),
        '{ 壞掉的 header\n',
      );

      const second = await start(root);
      const client = await serveClient(second);
      expect(await client.threadPin('alpha')).toMatchObject({ result: { ok: true } });
      expect(await client.threadPin('elsewhere')).toEqual({
        kind: 'ok',
        result: { ok: false, error: { code: 'thread_not_found' } },
      });
      expect(await client.threadPin('broken')).toMatchObject({
        kind: 'rejected',
        code: 'unknown_error',
      });
      expect(await sets(second)).toEqual({ pinned: ['alpha'], archived: [] });
    },
  );

  it(
    '封存的會話冷啟動也不跑模型：新的話開一輪以 blocked 收、模型看不到它；取消封存就恢復',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'nexus-serve-org-gate-'));
      const first = await start(root);
      await driveTurn(first, 'alpha', '先講一句');
      expect(await (await serveClient(first)).threadArchive('alpha')).toMatchObject({
        result: { ok: true },
      });
      await stop(first);
      expect(await turnStarts(root, 'alpha')).toBe(1);

      const second = await start(root);
      const client = await serveClient(second);
      const events = await client.openEvents('alpha');
      await client.runStart('alpha', '封存之後的話');
      // 正向訊號：日誌上出現 blocked 的 turn/end——等到它，之後才數「模型沒被叫」是真的擋下，而不是還沒輪到。
      await untilBlockedEnd(root);
      await events.return?.(undefined);
      await stop(second);
      expect(await turnStarts(root, 'alpha')).toBe(2);
      expect(await blockedEnds(root, 'alpha')).toBe(1);
      expect((await readEvents(root, 'alpha')).some((event) => event.type === 'turn/failed')).toBe(
        false,
      );

      const third = await start(root);
      expect(await (await serveClient(third)).threadUnarchive('alpha')).toMatchObject({
        result: { ok: true, value: { archivedThreadIds: [] } },
      });
      await driveTurn(third, 'alpha', '恢復之後的話');
      await stop(third);
      expect(await turnStarts(root, 'alpha')).toBe(3);
      expect(await blockedEnds(root, 'alpha')).toBe(1);
    },
  );
});

describe('輪詢 blocked 收尾的讀法', () => {
  const line = `${JSON.stringify({ type: 'turn/end', data: { reason: { kind: 'blocked' } } })}\n`;
  const next = `${JSON.stringify({ type: 'turn/start', data: {} })}\n`;

  async function logWith(body: string): Promise<{ root: string; path: string }> {
    const root = await mkdtemp(join(tmpdir(), 'nexus-serve-org-torn-'));
    const directory = join(root, projectKey(process.cwd()));
    const path = await writeGenerationFile(directory, 'alpha', SESSION_LOG_FORMAT_VERSION, body);
    return { root, path };
  }

  it.each([
    ['收尾還沒開始寫', '', line],
    ['收尾那一行只寫了一半', line.slice(0, 20), line.slice(20)],
    ['收尾寫完了、下一行只寫了一半', `${line}${next.slice(0, 10)}`, next.slice(10)],
  ])('%s：等它補完', async (_name, before, after) => {
    const { root, path } = await logWith(before);
    let completed = false;
    const rest = new Promise((resolve) => setTimeout(resolve, 100)).then(async () => {
      completed = true;
      await appendFile(path, after);
    });
    try {
      await untilBlockedEnd(root);
      expect(completed).toBe(true);
    } finally {
      await rest;
    }
  });

  it('半行一直沒補完，到時限就失敗', async () => {
    const { root } = await logWith(line.slice(0, 20));
    await expect(untilBlockedEnd(root, 100)).rejects.toThrow('到逾時都只寫了一半');
  });

  it('行都寫完了但沒有收尾，到時限也失敗', async () => {
    const { root } = await logWith('');
    await expect(untilBlockedEnd(root, 100)).rejects.toMatchObject({ actual: 0, expected: 1 });
  });
});
