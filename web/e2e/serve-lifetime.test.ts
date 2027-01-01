// @vitest-environment node
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

import { SHIPPED_ENTRY, startE2eServeFrom, type E2eEntry } from './serve';

/**
 * serve 跟著呼叫端走：測試逾時、呼叫端被殺或啟動失敗，serve 都收掉。起的是假 serve（一支寫下自己 pid 的腳本），
 * 不需要 build 產物；假 serve 40 秒後自己結束。
 */

const TURNS = [{ content: 'x' }];
/** 呼叫端行程的預載：這支測試的 worker 被中途結束時，呼叫端跟著結束。 */
const EXIT_WITH_PARENT = new URL(
  '../../harness/apps/harness/src/exit-with-parent.mjs',
  import.meta.url,
).href;
const dirs: string[] = [];
const pidFiles: string[] = [];
const callers: ChildProcess[] = [];

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function kill(pid: number): void {
  if (Number.isInteger(pid) && pid > 1 && alive(pid)) process.kill(pid, 'SIGKILL');
}

function fake(listens = false): {
  entry: E2eEntry;
  pid: () => Promise<number>;
  spawned: () => boolean;
} {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-fake-serve-'));
  dirs.push(dir);
  const pidFile = join(dir, 'pid');
  pidFiles.push(pidFile);
  const serve = join(dir, 'serve.mjs');
  const accountCli = join(dir, 'account.mjs');
  writeFileSync(accountCli, 'process.stdin.resume();');
  writeFileSync(
    serve,
    `import { writeFileSync } from 'node:fs';
     writeFileSync(${JSON.stringify(pidFile)}, String(process.pid) + '\\n');
     setTimeout(() => process.exit(99), 40_000);
     ${listens ? "console.log('模型：假模型（ScriptedChatModel）\\nnexus-agent 在 http://127.0.0.1:1/');" : ''}`,
  );
  const written = (): string => {
    try {
      return readFileSync(pidFile, 'utf8');
    } catch {
      return '';
    }
  };
  return {
    entry: { ...SHIPPED_ENTRY, serve, serveInProcess: serve, accountCli },
    spawned: () => written() !== '',
    pid: async () => {
      await expect.poll(written, { timeout: 20_000, interval: 20 }).toMatch(/^\d+\n$/);
      return Number(written());
    },
  };
}

async function gone(pid: number): Promise<void> {
  await expect.poll(() => alive(pid), { timeout: 10_000, interval: 20 }).toBe(false);
}

describe('測試逾時', () => {
  const hung = fake();
  it.fails(
    'serve 起到一半，這支測試逾時',
    async () => {
      await startE2eServeFrom(hung.entry, TURNS);
    },
    8_000,
  );
  it('下一支開跑時，那台 serve 收掉了', async () => {
    await gone(await hung.pid());
  }, 30_000);

  const late = fake();
  let release = (): void => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let finished: Promise<unknown> = Promise.resolve();
  it.fails(
    '起 serve 之前的步驟還沒回來，這支測試逾時',
    async () => {
      finished = startE2eServeFrom(late.entry, TURNS, '', async (home) => {
        await released;
        await mkdir(home, { recursive: true });
      }).catch((error: unknown) => error);
      await finished;
    },
    1_000,
  );
  it('那一步之後回來了也不再起 serve', async () => {
    release();
    await Promise.race([finished, late.pid()]);
    expect(late.spawned()).toBe(false);
  }, 30_000);
});

describe('啟動失敗', () => {
  it('等網址逾時：拋出時 serve 已經不在', async () => {
    const serve = fake();
    await expect(
      startE2eServeFrom({ ...serve.entry, startTimeoutMs: 8_000 }, TURNS),
    ).rejects.toThrow();
    expect(alive(await serve.pid())).toBe(false);
  }, 30_000);
});

describe('收掉之後', () => {
  it('不在行程上留下監聽', async () => {
    const before = process.listenerCount('disconnect');
    const serve = fake(true);
    const server = await startE2eServeFrom(serve.entry, TURNS);
    await server.close();
    expect(process.listenerCount('disconnect')).toBe(before);
  }, 30_000);
});

describe('呼叫端不在了', () => {
  /**
   * 另起一個 node 行程當呼叫端（自成一組、帶 IPC），它起一台聽得到的假 serve。IPC 斷了就再起一次，回報成不成。
   */
  async function callerOf(serve: ReturnType<typeof fake>, again: ReturnType<typeof fake>) {
    const dir = mkdtempSync(join(tmpdir(), 'nexus-caller-'));
    dirs.push(dir);
    const driver = join(dir, 'caller.mts');
    const start = (entry: E2eEntry): string =>
      `startE2eServeFrom(${JSON.stringify(entry)}, ${JSON.stringify(TURNS)})`;
    writeFileSync(
      driver,
      `import { startE2eServeFrom } from ${JSON.stringify(fileURLToPath(new URL('./serve.ts', import.meta.url)))};
       setTimeout(() => process.exit(0), 40_000);
       process.once('disconnect', () => {
         ${start(again.entry)}.then(() => console.log('again up'), () => console.log('again refused'));
       });
       ${start(serve.entry)}.then(() => console.log('up'));`,
    );
    const caller = spawn(
      process.execPath,
      [
        '--import',
        `${EXIT_WITH_PARENT}?parent=${String(process.pid)}`,
        '--import',
        import.meta.resolve('tsx'),
        driver,
      ],
      {
        detached: true,
        stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
      },
    );
    callers.push(caller);
    let output = '';
    caller.stdout!.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
    const says = async (line: RegExp): Promise<void> => {
      await expect.poll(() => output, { timeout: 30_000, interval: 20 }).toMatch(line);
    };
    await says(/^up$/m);
    return { caller, says, pid: await serve.pid() };
  }

  it('呼叫端被 SIGKILL', async () => {
    const { caller, pid } = await callerOf(fake(true), fake(true));
    caller.kill('SIGKILL');
    await gone(pid);
  }, 60_000);

  it('呼叫端整組被 SIGKILL', async () => {
    const { caller, pid } = await callerOf(fake(true), fake(true));
    const group = caller.pid!;
    if (Number.isInteger(group) && group > 1) process.kill(-group, 'SIGKILL');
    await gone(pid);
  }, 60_000);

  it('呼叫端的父行程不在了、呼叫端還活著：收掉，之後也不再起', async () => {
    const again = fake(true);
    const { caller, says, pid } = await callerOf(fake(true), again);
    caller.disconnect();
    await gone(pid);
    await says(/^again (up|refused)$/m);
    expect(again.spawned()).toBe(false);
    expect(alive(caller.pid!)).toBe(true);
  }, 60_000);
});

// 放在檔尾、用 afterAll：逾時那一組的下一支要看到的是產品自己有沒有收，不能先被這裡收掉。
afterAll(() => {
  for (const caller of callers) caller.kill('SIGKILL');
  for (const file of pidFiles) {
    try {
      kill(Number(readFileSync(file, 'utf8')));
    } catch {
      // 這支沒起。
    }
  }
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
