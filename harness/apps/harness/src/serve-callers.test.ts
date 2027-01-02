/**
 * harness 裡起 serve 的三處：啟動失敗的路拋出來的時候 serve 已經不在；呼叫端不在了（`spawn-serve.ts`）serve 也收掉。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { isAlive } from '@nexus/core/src/test-pids.fixture.js';
import { exitWithParentArgv } from './exit-with-parent.fixture.js';
import { startEmbedServeFrom } from './eval/embed-serve.js';
import { startMeasuredServeFrom } from './measure/ws-deflate.js';
import { listening, useFakes } from './serve-leash.fixture.js';
import { startPerThreadFrom } from './serve-under-test.fixture.js';
import { ownExitCode } from './serve-exit-probe.fixture.js';
import { signalServe, spawnServe, stopServe, servePid } from './spawn-serve.js';

const fakes = useFakes();
const WAIT_MS = 8_000;
const TEST_MS = 30_000;
const callers: ChildProcess[] = [];

afterEach(() => {
  for (const caller of callers.splice(0)) caller.kill('SIGKILL');
});

describe('startPerThreadFrom', () => {
  it(
    '等網址逾時：拋出時 serve 已經不在',
    async () => {
      vi.stubEnv('NEXUS_SUPERVISOR_BIN', '/nonexistent/nexus-supervisor');
      const serve = fakes.fake();
      const started = startPerThreadFrom(
        { argv: ['--port', '0'] },
        { serve: serve.script, waitMs: WAIT_MS },
      );
      await expect(started).rejects.toThrow();
      expect(isAlive(await serve.pid())).toBe(false);
      vi.unstubAllEnvs();
    },
    TEST_MS,
  );

  it(
    '起好了：回傳網址，serve 活著；close 之後不在',
    async () => {
      vi.stubEnv('NEXUS_SUPERVISOR_BIN', '/nonexistent/nexus-supervisor');
      const serve = fakes.fake(`console.log('nexus-agent 在 http://127.0.0.1:1/\\n探針：假');`);
      const server = await startPerThreadFrom(
        { argv: ['--port', '0'] },
        { serve: serve.script, waitMs: TEST_MS },
      );
      expect(server!.url).toBe('http://127.0.0.1:1');
      expect(isAlive(await serve.pid())).toBe(true);
      await server!.close();
      expect(isAlive(await serve.pid())).toBe(false);
      vi.unstubAllEnvs();
    },
    TEST_MS,
  );

  it(
    '組合模式開不開：看給的 modelEnv，沒給就看這個行程的環境；整行印完的不多交一行空的',
    async () => {
      vi.stubEnv('NEXUS_SUPERVISOR_BIN', '/nonexistent/nexus-supervisor');
      vi.stubEnv('NEXUS_E2E_COMPOSITION', '1');
      const serve = fakes.fake(
        `import { readFileSync } from 'node:fs';
         const patch = readFileSync(process.argv.at(-1), 'utf8');
         process.stdout.write(patch.includes('composition: true') + '\\n', () => process.exit(0));`,
      );
      const lines: string[] = [];
      const start = (modelEnv?: Readonly<Record<string, string>>) =>
        startPerThreadFrom(
          { argv: [], log: (line) => lines.push(line) },
          { serve: serve.script, waitMs: TEST_MS, ...(modelEnv !== undefined && { modelEnv }) },
        );
      await start();
      await start({});
      expect(lines).toEqual(['true', 'false']);
      vi.unstubAllEnvs();
    },
    TEST_MS,
  );

  it(
    '印完就走的：最後沒換行的那半行也交給 log；給了 nodeArgs 就只帶那幾個',
    async () => {
      vi.stubEnv('NEXUS_SUPERVISOR_BIN', '/nonexistent/nexus-supervisor');
      const serve = fakes.fake(
        `process.stdout.write(JSON.stringify(process.execArgv), () => process.exit(0));`,
      );
      const lines: string[] = [];
      const start = (nodeArgs?: readonly string[]) =>
        startPerThreadFrom(
          { argv: [], log: (line) => lines.push(line) },
          { serve: serve.script, waitMs: TEST_MS, ...(nodeArgs !== undefined && { nodeArgs }) },
        );
      expect(await start(['--no-deprecation'])).toBeUndefined();
      expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([['--no-deprecation']]);
      expect(await start()).toBeUndefined();
      expect(lines[1]).toContain('tsx');
      vi.unstubAllEnvs();
    },
    TEST_MS,
  );
});

describe('stopServe', () => {
  it(
    '收掉之後不在行程上留下監聽；已經結束的再收一次立刻回來',
    async () => {
      const before = process.listenerCount('disconnect');
      const serve = fakes.fake('process.exit(2);');
      const leash = spawnServe([serve.script], { cwd: serve.dir, env: {} });
      await new Promise((resolve) => leash.once('exit', resolve));
      await stopServe(leash);
      expect(process.listenerCount('disconnect')).toBe(before);
    },
    TEST_MS,
  );
});

describe('stopServe：看守程式是被訊號結束的', () => {
  it(
    '再收一次立刻回來',
    async () => {
      const serve = fakes.fake();
      const leash = spawnServe([serve.script], { cwd: serve.dir, env: {} });
      await serve.pid();
      const exited = new Promise((resolve) => leash.once('exit', resolve));
      leash.kill('SIGKILL');
      await exited;
      await stopServe(leash);
      expect(leash.signalCode).toBe('SIGKILL');
    },
    TEST_MS,
  );
});

describe('startMeasuredServeFrom', () => {
  const options = { compression: false, replyChars: 10, tokenDelayMs: 0 };

  it(
    '等網址逾時：拋出時 serve 已經不在',
    async () => {
      const serve = fakes.fake();
      const started = startMeasuredServeFrom(options, { serve: serve.script, waitMs: WAIT_MS });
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
        startMeasuredServeFrom(options, { serve: serve.script, waitMs: TEST_MS }),
      ).rejects.toThrow();
      expect(isAlive(await serve.pid())).toBe(false);
    },
    TEST_MS,
  );

  it(
    '回傳的 pid 是 serve 自己的，不是看守程式的',
    async () => {
      const serve = fakes.fake(listening(200));
      const handle = await startMeasuredServeFrom(options, {
        serve: serve.script,
        waitMs: TEST_MS,
      });
      try {
        expect(handle.child.pid).toBe(await serve.pid());
      } finally {
        await handle.close();
      }
      expect(isAlive(await serve.pid())).toBe(false);
    },
    TEST_MS,
  );
});

describe('startEmbedServeFrom', () => {
  /** 起在假 serve 上跑 `use`；`/var/tmp` 底下的 home 與工作區由這裡清掉。 */
  async function onFake(
    body: string,
    waitMs: number,
    use: (started: ReturnType<typeof startEmbedServeFrom>, pid: () => Promise<number>) => unknown,
  ): Promise<void> {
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
      const entry = { serve: serve.script, waitMs };
      await use(startEmbedServeFrom(entry, options, options.upstream, ''), serve.pid);
    } finally {
      const [home, argv] = JSON.parse(readFileSync(join(serve.dir, 'argv.json'), 'utf8')) as [
        string,
        string[],
      ];
      rmSync(home, { recursive: true, force: true });
      rmSync(argv[argv.indexOf('--workspace') + 1]!, { recursive: true, force: true });
    }
  }

  const failsAndStops = (body: string, waitMs: number): Promise<void> =>
    onFake(body, waitMs, async (started, pid) => {
      await expect(started).rejects.toThrow();
      expect(isAlive(await pid())).toBe(false);
    });

  it('等網址逾時：拋出時 serve 已經不在', () => failsAndStops('', WAIT_MS), TEST_MS);

  it('登入失敗：拋出時 serve 已經不在', () => failsAndStops(listening(500), TEST_MS), TEST_MS);

  it(
    '起好了：回傳時 serve 活著',
    () =>
      onFake(listening(200), TEST_MS, async (started, pid) => {
        const { child } = await started;
        expect(isAlive(await pid())).toBe(true);
        await stopServe(child);
      }),
    TEST_MS,
  );
});

describe('spawnServe：呼叫端不在了', () => {
  /**
   * 另起一個 node 行程當呼叫端（自成一組、帶 IPC），它用 `spawnServe` 起一台假 serve。IPC 斷了就再起一次，回報成不成。
   */
  async function callerOf() {
    const serve = fakes.fake();
    const again = fakes.fake();
    const driver = join(serve.dir, 'caller.mts');
    const tool = fileURLToPath(new URL('./spawn-serve.ts', import.meta.url));
    const start = (script: string): string =>
      `spawnServe([${JSON.stringify(script)}], { cwd: ${JSON.stringify(serve.dir)}, env: {} })`;
    writeFileSync(
      driver,
      `import { spawnServe } from ${JSON.stringify(tool)};
       setTimeout(() => process.exit(0), 40_000);
       process.once('disconnect', () => {
         try {
           ${start(again.script)};
           console.log('again up');
         } catch {
           console.log('again refused');
         }
       });
       ${start(serve.script)};`,
    );
    const caller = spawn(
      process.execPath,
      [...exitWithParentArgv(), '--import', import.meta.resolve('tsx'), driver],
      {
        detached: true,
        stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
      },
    );
    callers.push(caller);
    let output = '';
    caller.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    return { caller, again, serve: await serve.pid(), output: () => output };
  }

  it(
    '呼叫端被 SIGKILL',
    async () => {
      const { caller, serve } = await callerOf();
      caller.kill('SIGKILL');
      await fakes.gone(serve);
    },
    TEST_MS,
  );

  it(
    '呼叫端整組被 SIGKILL',
    async () => {
      const { caller, serve } = await callerOf();
      const pid = caller.pid!;
      if (Number.isInteger(pid) && pid > 1) process.kill(-pid, 'SIGKILL');
      await fakes.gone(serve);
    },
    TEST_MS,
  );

  it(
    '呼叫端的父行程不在了、呼叫端還活著：收掉，之後也不再起',
    async () => {
      const { caller, again, serve, output } = await callerOf();
      caller.disconnect();
      await fakes.gone(serve);
      await expect.poll(output, { timeout: 20_000 }).toMatch(/^again (up|refused)$/m);
      expect(output()).toBe('again refused\n');
      expect(existsSync(join(again.dir, 'pid'))).toBe(false);
      expect(isAlive(caller.pid!)).toBe(true);
    },
    TEST_MS,
  );
});

describe('ownExitCode', () => {
  it('serve 自己結束印了碼就讀得到，沒印（被訊號殺掉）是 undefined', () => {
    expect(ownExitCode('log\nSERVE-EXIT:130\n')).toBe(130);
    expect(ownExitCode('log\nSERVE-EXIT:\n')).toBeUndefined();
    expect(ownExitCode('')).toBeUndefined();
    expect(ownExitCode('echo SERVE-EXIT:130')).toBeUndefined();
    expect(ownExitCode('SERVE-EXIT:130ms')).toBeUndefined();
  });
});

describe('signalServe', () => {
  it.each([undefined, 0, 1, -5, 1.5])('pid 是 %s：不送任何訊號', (pid) => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    signalServe(pid, 'SIGKILL');
    expect(kill).not.toHaveBeenCalled();
    kill.mockRestore();
  });

  it('送給那個 pid；已經不在（ESRCH）不算錯，其他錯照丟', () => {
    const kill = vi.spyOn(process, 'kill');
    const failWith = (code: string) =>
      kill.mockImplementationOnce(() => {
        throw Object.assign(new Error(code), { code });
      });
    kill.mockReturnValueOnce(true);
    signalServe(4242, 'SIGTERM');
    expect(kill).toHaveBeenCalledWith(4242, 'SIGTERM');
    failWith('ESRCH');
    expect(() => signalServe(4242, 'SIGTERM')).not.toThrow();
    failWith('EPERM');
    expect(() => signalServe(4242, 'SIGTERM')).toThrow('EPERM');
    kill.mockRestore();
  });
});

describe('servePid', () => {
  it('看守程式沒回 pid 就結束：reject，不掛著', async () => {
    const leash = spawnServe(['-e', ''], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_OPTIONS: '--require=/nonexistent-nexus-preload' },
    });
    await expect(servePid(leash)).rejects.toThrow('沒回 serve 的 pid');
  }, 20_000);

  it('呼叫端沒等 pid 就放手：不算未處理的 rejection', async () => {
    const leash = spawnServe(['-e', ''], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_OPTIONS: '--require=/nonexistent-nexus-preload' },
    });
    void servePid(leash);
    await new Promise((resolve) => leash.once('close', resolve));
    // 未處理的 rejection 要過一輪事件迴圈才會報。
    await new Promise((resolve) => setTimeout(resolve, 100));
  }, 20_000);
});
