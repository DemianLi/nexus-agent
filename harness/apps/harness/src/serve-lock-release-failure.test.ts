/**
 * 續接被拒、收尾放鎖又失敗時（[#4310](https://github.com/DemianLi/nexus-agent/issues/4310)）：client 拿到的仍是原本的碼，
 * serve 的日誌看得到放鎖的錯。從 `runServe` 起，鎖是系統 perl 拿的真 kernel flock，只有放鎖那一下可以叫它失敗。
 */

import { rm, stat } from 'node:fs/promises';

import { THREAD_LOG_BUSY, THREAD_WRITER_HELD, WireRejectedError } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { foldTurn, serveClient } from './fixtures.js';
import { sessionPathsIn } from './jsonl-session-store.js';
import { lockFileExclusive } from './kernel-file-lock.js';
import { startScriptedServe } from './scripted-serve.js';
import type { ScriptedServe } from './scripted-serve.js';
import { sessionOf } from './session-files.fixture.js';
import { createSessionLogBudget } from './session-log-budget.js';
import type { SessionLogBudget } from './session-log-budget.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { SERVE_TEST_TIMEOUT_MS } from './serve-under-test.fixture.js';

/** 接下來要失敗幾次放鎖。 */
const unlock = vi.hoisted(() => ({ failures: 0 }));

vi.mock('./kernel-file-lock.js', async (importActual) => {
  const actual = await importActual<typeof import('./kernel-file-lock.js')>();
  const { perlFlock } = await import('./test-flock.fixture.js');
  const real = perlFlock(actual.spawnerFlock);
  const lock: typeof real = async (fd) => {
    const release = await real(fd);
    return async (held) => {
      if (unlock.failures === 0) return release(held);
      unlock.failures -= 1;
      throw Object.assign(new Error('起不了 spawner：spawn EAGAIN'), { code: 'ERR_FLOCK_SPAWN' });
    };
  };
  return {
    ...actual,
    lockFileExclusive: (path: string, chosen = lock) => actual.lockFileExclusive(path, chosen),
  };
});

const TURNS = [{ content: '好。' }, { content: '好。' }] as const;

let serve: ScriptedServe | undefined;
const { tempDir } = useTempDirs();

afterEach(async () => {
  unlock.failures = 0;
  await serve?.close();
  serve = undefined;
});

const lines: string[] = [];

async function start(root: string, budget?: SessionLogBudget): Promise<ScriptedServe> {
  lines.length = 0;
  serve = await startScriptedServe(TURNS as never, {
    argv: ['--session-log', root],
    ...(budget !== undefined && { sessionLogBudget: budget }),
    log: (line) => lines.push(line),
  });
  return serve;
}

/** 第一台 serve 寫下這幾條 thread 再關掉。 */
async function written(root: string, ids: readonly string[]): Promise<void> {
  const first = await start(root);
  const client = await serveClient(first.running);
  for (const id of ids) {
    const events = await client.openEvents(id);
    await client.runStart(id, '第一句');
    await foldTurn(events);
    await events.return?.(undefined);
  }
  await first.close();
  serve = undefined;
}

async function rejection(promise: Promise<unknown>): Promise<WireRejectedError> {
  const caught = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(WireRejectedError);
  return caught as WireRejectedError;
}

describe('續接被拒、收尾放鎖又失敗', () => {
  it(
    '額度被佔滿：仍回 thread_log_busy，日誌看得到放鎖的錯',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-release-');
      await written(root, ['alpha', 'beta']);
      const alphaBytes = (await stat((await sessionOf(root, 'alpha')).logPath)).size;
      const betaBytes = (await stat((await sessionOf(root, 'beta')).logPath)).size;
      const second = await start(
        root,
        createSessionLogBudget(
          Math.max(alphaBytes, betaBytes) + Math.min(alphaBytes, betaBytes) - 1,
        ),
      );
      const client = await serveClient(second.running);
      const alpha = await client.openEvents('alpha');

      unlock.failures = 1;
      const refused = await rejection(client.openEvents('beta'));
      expect(refused.code).toBe(THREAD_LOG_BUSY);
      expect(lines.join('\n')).toContain('spawn EAGAIN');
      await alpha.return?.(undefined);
    },
  );

  it(
    '別人握著又缺墓碑：仍回 thread_writer_held，日誌看得到放鎖的錯',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-release-');
      await written(root, ['alpha']);
      const session = await sessionOf(root, 'alpha');
      const paths = sessionPathsIn(session.directory, 'alpha');
      await rm(paths.tombstone);
      const held = await lockFileExclusive(paths.lock);
      if (!('held' in held)) throw new Error('沒拿到鎖');
      const second = await start(root);
      const client = await serveClient(second.running);

      unlock.failures = 1;
      const refused = await rejection(client.openEvents('alpha'));
      expect(refused.code).toBe(THREAD_WRITER_HELD);
      expect(lines.join('\n')).toContain('spawn EAGAIN');
      await held.release();
    },
  );
});
