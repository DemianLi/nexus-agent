/**
 * harness 裡起 serve 的三處：啟動失敗的每條路，拋出來的時候 serve 已經不在。
 */

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { isAlive } from '@nexus/core/src/test-pids.fixture.js';
import { startEmbedServe } from './eval/embed-serve.js';
import { startMeasuredServe } from './measure/ws-deflate.js';
import { listening, useFakes } from './serve-leash.fixture.js';
import { startPerThread } from './serve-under-test.fixture.js';

const fakes = useFakes();
const WAIT_MS = 4_000;
const TEST_MS = 30_000;

describe('startPerThread', () => {
  it(
    '等網址逾時：拋出時 serve 已經不在',
    async () => {
      vi.stubEnv('NEXUS_SUPERVISOR_BIN', '/nonexistent/nexus-supervisor');
      const serve = fakes.fake();
      const started = startPerThread(
        { argv: ['--port', '0'] },
        { serve: serve.script, waitMs: WAIT_MS },
      );
      await expect(started).rejects.toThrow();
      expect(isAlive(await serve.pid())).toBe(false);
      vi.unstubAllEnvs();
    },
    TEST_MS,
  );
});

describe('startMeasuredServe', () => {
  const options = { compression: false, replyChars: 10, tokenDelayMs: 0 };

  it(
    '等網址逾時：拋出時 serve 已經不在',
    async () => {
      const serve = fakes.fake();
      const started = startMeasuredServe({
        ...options,
        entry: { serve: serve.script, waitMs: WAIT_MS },
      });
      await expect(started).rejects.toThrow();
      expect(isAlive(await serve.pid())).toBe(false);
    },
    TEST_MS,
  );

  it(
    '登入失敗：拋出時 serve 已經不在',
    async () => {
      const serve = fakes.fake(listening(500));
      await expect(
        startMeasuredServe({ ...options, entry: { serve: serve.script } }),
      ).rejects.toThrow();
      expect(isAlive(await serve.pid())).toBe(false);
    },
    TEST_MS,
  );

  it(
    '回傳的 pid 是 serve 自己的，不是看守程式的',
    async () => {
      const serve = fakes.fake(listening(200));
      const handle = await startMeasuredServe({ ...options, entry: { serve: serve.script } });
      try {
        expect(handle.pid).toBe(await serve.pid());
      } finally {
        await handle.close();
      }
      expect(isAlive(await serve.pid())).toBe(false);
    },
    TEST_MS,
  );
});

describe('startEmbedServe', () => {
  /** 起在假 serve 上；`/var/tmp` 底下的 home 與工作區由這裡清掉。 */
  async function failsAndStops(body: string, waitMs: number | undefined): Promise<void> {
    const serve = fakes.fake(`
      import { writeFileSync } from 'node:fs';
      writeFileSync('argv.json', JSON.stringify([process.env.NEXUS_AGENT_HOME, process.argv]));
      ${body}`);
    const options = {
      upstream: 'http://127.0.0.1:9',
      maxRequests: 1,
      reps: 1,
      out: serve.dir,
      serveCwd: serve.dir,
      fakeKey: true,
      timeoutMs: 1_000,
    };
    try {
      await expect(
        startEmbedServe(options, options.upstream, '', { serve: serve.script, waitMs }),
      ).rejects.toThrow();
      expect(isAlive(await serve.pid())).toBe(false);
    } finally {
      const [home, argv] = JSON.parse(readFileSync(join(serve.dir, 'argv.json'), 'utf8')) as [
        string,
        string[],
      ];
      rmSync(home, { recursive: true, force: true });
      rmSync(argv[argv.indexOf('--workspace') + 1]!, { recursive: true, force: true });
    }
  }

  it('等網址逾時：拋出時 serve 已經不在', () => failsAndStops('', WAIT_MS), TEST_MS);

  it('登入失敗：拋出時 serve 已經不在', () => failsAndStops(listening(500), undefined), TEST_MS);
});
