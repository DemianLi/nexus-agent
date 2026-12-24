/**
 * 看守程式（`serve-leash.mjs`）本身：送幾次訊號、等多久、收哪一組、結束碼與 pid。呼叫端那一側在 `serve-callers.test.ts`。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { isAlive, readPidFile, signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { useFakes } from './serve-leash.fixture.js';

const LEASH = fileURLToPath(new URL('./serve-leash.mjs', import.meta.url));
const TEST_MS = 40_000;

const fakes = useFakes();
const leashes: ChildProcess[] = [];
const extraPidFiles: string[] = [];

afterEach(async () => {
  for (const leash of leashes.splice(0)) leash.kill('SIGKILL');
  for (const file of extraPidFiles.splice(0)) {
    const pid = await readPidFile(file, 100).catch(() => undefined);
    if (pid !== undefined) signalPid(pid, 'SIGKILL');
  }
});

function start(
  script: string,
  options: { readonly ipc?: boolean; readonly preload?: string; readonly env?: object } = {},
) {
  const leash = spawn(
    process.execPath,
    [
      ...(options.preload === undefined ? [] : ['--import', pathToFileURL(options.preload).href]),
      LEASH,
      script,
    ],
    {
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe', ...(options.ipc === true ? (['ipc'] as const) : [])],
      env: { ...process.env, ...options.env },
    },
  );
  leashes.push(leash);
  const out = { stdout: '', stderr: '' };
  leash.stdout!.on('data', (chunk: Buffer) => (out.stdout += chunk.toString('utf8')));
  leash.stderr!.on('data', (chunk: Buffer) => (out.stderr += chunk.toString('utf8')));
  const exit = new Promise<number | null>((resolve) => leash.once('close', resolve));
  return { leash, out, exit };
}

const read = (file: string): string => (existsSync(file) ? readFileSync(file, 'utf8') : '');

/**
 * 假 serve 的一段：在同一組裡開一個孫行程。它記下收到的 `SIGTERM`、不因此結束。
 * 孫行程裝好處理才寫 pid。
 */
function grandchild(dir: string): { code: string; pid: () => Promise<number>; terms: string } {
  const pidFile = join(dir, 'grandchild.pid');
  const terms = join(dir, 'grandchild.terms');
  extraPidFiles.push(pidFile);
  const script = `
    const fs = require('node:fs');
    process.on('SIGTERM', () => fs.appendFileSync(${JSON.stringify(terms)}, 'T'));
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    setTimeout(() => {}, 40000);`;
  return {
    code: `
      import { spawn } from 'node:child_process';
      import { existsSync } from 'node:fs';
      spawn(process.execPath, ['-e', ${JSON.stringify(script)}], { stdio: 'ignore' });
      while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((r) => setTimeout(r, 10));`,
    pid: () => readPidFile(pidFile, 20_000),
    terms,
  };
}

describe('收法', () => {
  it(
    '只對 serve 送一次 SIGTERM：同組的不收到，後來的訊號與 EOF 不理',
    async () => {
      const dir = fakes.temps.tempDir('nexus-leash-');
      const terms = join(dir, 'terms');
      const ready = join(dir, 'ready');
      const child = grandchild(dir);
      const serve = fakes.fake(`
        ${child.code}
        const { appendFileSync } = await import('node:fs');
        process.on('SIGTERM', () => {
          appendFileSync(${JSON.stringify(terms)}, 'T');
          setTimeout(() => process.exit(0), 1500);
        });
        appendFileSync(${JSON.stringify(ready)}, 'ready');`);
      const { leash, exit } = start(serve.script);
      await expect.poll(() => read(ready), { timeout: 20_000 }).toBe('ready');
      leash.stdin!.end();
      await expect.poll(() => read(terms), { timeout: 5_000 }).toBe('T');
      // 每種送兩次：第二次也要有人接，不然照預設行為被殺。
      for (const signal of [
        'SIGTERM',
        'SIGINT',
        'SIGHUP',
        'SIGTERM',
        'SIGINT',
        'SIGHUP',
      ] as const) {
        leash.kill(signal);
        await sleep(100);
      }
      expect(await exit).toBe(0);
      expect(read(terms)).toBe('T');
      expect(read(child.terms)).toBe('');
      await fakes.gone(await child.pid());
    },
    TEST_MS,
  );

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)(
    '看守程式收到 %s 就收 serve',
    async (signal) => {
      const ready = join(fakes.temps.tempDir('nexus-leash-'), 'ready');
      const serve = fakes.fake(`
        process.on('SIGTERM', () => process.exit(3));
        record(${JSON.stringify(ready)}, 'ready');`);
      const { leash, exit } = start(serve.script);
      await expect.poll(() => read(ready), { timeout: 20_000 }).toBe('ready');
      leash.kill(signal);
      expect(await exit).toBe(3);
    },
    TEST_MS,
  );

  it(
    'serve 不理 SIGTERM：超過 serve 自己的收尾上限之後、10 秒內整組 SIGKILL',
    async () => {
      const dir = fakes.temps.tempDir('nexus-leash-');
      const ready = join(dir, 'ready');
      const child = grandchild(dir);
      const serve = fakes.fake(`
        ${child.code}
        process.on('SIGTERM', () => {});
        record(${JSON.stringify(ready)}, 'ready');`);
      const { leash, exit } = start(serve.script);
      await expect.poll(() => read(ready), { timeout: 20_000 }).toBe('ready');
      const [servePid, childPid] = [await serve.pid(), await child.pid()];
      const began = Date.now();
      leash.stdin!.end();
      // serve 自己的收尾上限是 5 秒，這之前不准強制結束。
      await sleep(5_500);
      expect([isAlive(servePid), isAlive(childPid)]).toEqual([true, true]);
      expect(await exit).toBe(128 + 9);
      expect(Date.now() - began).toBeLessThan(10_000);
      await fakes.gone(childPid);
    },
    TEST_MS,
  );
});

describe('serve 自己結束', () => {
  it(
    '結束碼與輸出照傳，留在組裡的收掉',
    async () => {
      const child = grandchild(fakes.temps.tempDir('nexus-leash-'));
      const serve = fakes.fake(`
        ${child.code}
        process.stdout.write('out\\n');
        process.stderr.write('err\\n');
        process.exitCode = 7;
        process.exit();`);
      const { out, exit } = start(serve.script);
      expect(await exit).toBe(7);
      expect(out).toEqual({ stdout: 'out\n', stderr: 'err\n' });
      await fakes.gone(await child.pid());
    },
    TEST_MS,
  );

  it(
    '被訊號結束是 128+訊號',
    async () => {
      const serve = fakes.fake(`
        const pid = process.pid;
        if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGKILL');`);
      expect(await start(serve.script).exit).toBe(128 + 9);
    },
    TEST_MS,
  );
});

describe('呼叫端', () => {
  it(
    'pid 送不出去（IPC 已經關了）：看守程式照樣看著，管道關了照收',
    async () => {
      const serve = fakes.fake();
      const { leash } = start(serve.script, { ipc: true });
      // 呼叫端自己斷 IPC 後，`close` 不會來，等 `exit`。
      const exit = new Promise((resolve) => leash.once('exit', resolve));
      leash.disconnect();
      const pid = await serve.pid();
      await sleep(500);
      expect([isAlive(leash.pid!), isAlive(pid)]).toEqual([true, true]);
      leash.stdin!.end();
      await exit;
      await fakes.gone(pid);
    },
    TEST_MS,
  );
});

/**
 * 換掉看守程式裡的 `spawn` 與 `process.kill`（一個訊號都不真的送），測造不出真行程的情況。
 * 假的 `kill` 與指令收到訊號各印一行。
 */
describe('造不出真行程的情況', () => {
  function stubbed(env: { STUB_PID: string; STUB_MODE?: 'eperm' | 'signal' }) {
    const preload = join(fakes.temps.tempDir('nexus-leash-'), 'stub.mjs');
    writeFileSync(
      preload,
      `
      import childProcess from 'node:child_process';
      import { EventEmitter } from 'node:events';
      import { writeSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const record = (pid, signal) => {
        writeSync(1, 'kill ' + pid + ' ' + signal + '\\n');
        if (process.env.STUB_MODE === 'eperm') throw Object.assign(new Error('x'), { code: 'EPERM' });
        return true;
      };
      childProcess.spawn = () => {
        const child = new EventEmitter();
        child.pid = Number(process.env.STUB_PID);
        const exit = () => setImmediate(() => child.emit('exit', 7, null));
        child.kill = (signal) => {
          writeSync(1, 'term ' + signal + '\\n');
          exit();
        };
        // 'signal'：起指令的當下送到訊號。
        if (process.env.STUB_MODE === 'signal') {
          const pid = process.pid;
          if (Number.isInteger(pid) && pid > 1) process.kill(pid, 'SIGTERM');
        } else exit();
        // 真的訊號送完才換掉：之後看守程式的每一個訊號都只記下來。
        process.kill = record;
        return child;
      };
      syncBuiltinESMExports();`,
    );
    return start('unused', { preload, env });
  }

  it.each(['0', '1'])(
    '指令的 pid 是 %s：不對任何行程群組送訊號',
    async (pid) => {
      const { out, exit } = stubbed({ STUB_PID: pid });
      expect(await exit).toBe(7);
      expect(out.stdout).toBe('');
    },
    TEST_MS,
  );

  it(
    '收整組時回 EPERM（macOS 對只剩殭屍的組）：結束碼照傳',
    async () => {
      const { out, exit } = stubbed({ STUB_PID: '4242', STUB_MODE: 'eperm' });
      expect(await exit).toBe(7);
      expect(out.stdout).toBe('kill -4242 SIGKILL\n');
    },
    TEST_MS,
  );

  it(
    '起指令的當下就收到訊號：照收，不被預設行為殺掉',
    async () => {
      const { out, exit } = stubbed({ STUB_PID: '4242', STUB_MODE: 'signal' });
      expect(await exit).toBe(7);
      expect(out.stdout).toBe('term SIGTERM\nkill -4242 SIGKILL\n');
    },
    TEST_MS,
  );
});
