/**
 * 起出貨 serve 的那支工具（`shipped-serve.fixture.ts`）起得了什麼、起錯時說不說得出來。
 */

import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { isAlive } from '@nexus/core/src/test-pids.fixture.js';
import { serveClient } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { childrenRunning } from './per-thread.fixture.js';
import { useFakes } from './serve-leash.fixture.js';
import { sayOrError as say } from './serve-under-test.fixture.js';
import { describeShipped, framesChecked, startShippedServe } from './shipped-serve.fixture.js';
import type { ShippedServe } from './shipped-serve.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const { tempDir } = useTempDirs();
const fakes = useFakes();
let running: ShippedServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

function options() {
  const home = join(tempDir('nexus-shipped-serve-'), 'home');
  mkdirSync(home, { mode: 0o700 });
  return { argv: ['--port', '0'], env: { [HARNESS_HOME_ENV]: home } };
}

describeShipped('startShippedServe', () => {
  it('起來的有組合行程與對話行程；對話與歷史的下行框都驗到；預熱的行程跟著補', async () => {
    const server = (await startShippedServe(options())) as ShippedServe;
    running = server;
    // 回來時預熱的行程已經讀完清單。
    expect(readdirSync(join(server.home, 'run'))).toContain('c1.l.sock');
    expect(childrenRunning(server.pid, 'nexus-composition')).toHaveLength(1);
    expect(childrenRunning(server.pid, 'conversation-process.js')).toHaveLength(1);

    const started = framesChecked();
    expect(await say(server, 'a')).toBeUndefined();
    const afterTurn = framesChecked();
    expect(afterTurn).toBeGreaterThan(started);
    const page = await (await serveClient(server)).threadHistory('a');
    if (page.kind !== 'ok') throw new Error(page.message);
    expect(page.result.events.length).toBeGreaterThan(0);
    expect(framesChecked() - afterTurn).toBe(page.result.events.length);

    await server.warmed(1);
    expect(readdirSync(join(server.home, 'run'))).toContain('c2.l.sock');
    expect(childrenRunning(server.pid, 'conversation-process.js')).toHaveLength(2);
  });

  it('沒有組合行程：拋，說少了哪一個', async () => {
    await expect(startShippedServe(options(), { modelEnv: {} })).rejects.toThrow(
      '沒有帶 nexus-composition',
    );
  });

  it('監督行程沒有接手：拋，不當成起好了，起來的那個收掉', async () => {
    const { script: serve, pid } = fakes.fake(
      "console.log('nexus-agent 在 http://127.0.0.1:1/\\n探針：假');",
    );
    await expect(startShippedServe(options(), { serve })).rejects.toThrow('不是 nexus-supervisor');
    expect(isAlive(await pid())).toBe(false);
  });
});
