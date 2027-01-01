import { execFile, execFileSync, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { isAlive, signalPid } from '@nexus/core/src/test-pids.fixture.js';

import { HOST_FORCED, startCliPair } from './cli-composition.js';
import { ring, ringPatch } from './kernel-ring.fixture.js';
import { BIN, pause } from './kernel-composition-testkit.js';
import { createLeafRoot } from './leaf-root.js';
import { serviceRowsPatch } from './service-rows.fixture.js';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const GRAPH_FIXTURE = fileURLToPath(new URL('./cli-module-graph.fixture.ts', import.meta.url));
const HARNESS_DIR = fileURLToPath(new URL('../', import.meta.url));
const CORDIS = /^@nexus\/cordis|\/harness\/vendor\//;
const FORWARDED = process.env.TSX_TSCONFIG_PATH;

const homes: string[] = [];

async function freshHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-cli-pair-'));
  homes.push(dir);
  return dir;
}

/**
 * 一條測試自己的暫存根，當 CLI 行程的 `TMPDIR`；`leftovers` 列出產品在裡面留著的暫存目錄。系統暫存根是跟別的測試檔共用的，
 * 那裡的清單隨時會變，不能拿來比。名字取短：unix socket 的路徑放在它底下兩層，上限很緊。
 */
async function freshTmp(): Promise<{ dir: string; leftovers: () => string[] }> {
  const dir = await mkdtemp(join(tmpdir(), 'nxt-'));
  homes.push(dir);
  return { dir, leftovers: () => readdirSync(dir).filter((name) => name.startsWith('nxc-')) };
}

function envFor(home: string, composition: string = BIN ?? '', tmp?: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    NEXUS_AGENT_HOME: join(home, 'harness-home'),
    NEXUS_COMPOSITION_BIN: composition,
    NEXUS_HOST_BIN: join(dirname(BIN ?? ''), 'nexus-host'),
    ...(FORWARDED !== undefined && { TSX_TSCONFIG_PATH: FORWARDED }),
    ...(tmp !== undefined && { TMPDIR: tmp }),
  };
}

interface Running {
  readonly child: ChildProcessWithoutNullStreams;
  stdout(): string;
  stderr(): string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startCli(
  home: string,
  args: readonly string[],
  composition?: string,
  tmp?: string,
): Running {
  const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], {
    cwd: HARNESS_DIR,
    env: envFor(home, composition, tmp),
    stdio: ['pipe', 'pipe', 'pipe'],
    killSignal: 'SIGKILL',
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    child.once('close', (code, signal) => resolve({ code, signal })),
  );
  return { child, stdout: () => stdout, stderr: () => stderr, exited };
}

async function runOnce(home: string, args: readonly string[], composition?: string, tmp?: string) {
  const running = startCli(home, args, composition, tmp);
  running.child.stdin.end();
  const { code } = await running.exited;
  return { code, stdout: running.stdout(), stderr: running.stderr() };
}

async function until(what: string, check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`等不到：${what}`);
    await pause(50);
  }
}

async function childOf(cliPid: number, name: string): Promise<number | undefined> {
  const { stdout } = await promisify(execFile)('pgrep', ['-P', String(cliPid), '-f', name]).catch(
    () => ({ stdout: '' }),
  );
  const pid = Number(stdout.trim().split('\n')[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

const compositionOf = (cliPid: number) => childOf(cliPid, 'nexus-composition');
const hostOf = (cliPid: number) => childOf(cliPid, 'nexus-host');

afterAll(async () => {
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
});

describe.skipIf(BIN === undefined)('CLI 起組合行程加葉子這一對（#3469）', () => {
  it('一輪對話、一次工具呼叫、一次續接都能用，行程結束時組合行程也收了', async () => {
    const home = await freshHome();
    const first = await runOnce(home, ['--composition', '你好']);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain('[tools/ls]');
    expect(first.stdout).toContain('[tools/write_file]');
    expect(first.stdout).toContain('工具回來了，這條線是通的。');
    expect(first.stderr).not.toContain('橋斷了');

    const runDir = /會話日誌：(\S+)/u.exec(first.stdout)?.[1];
    expect(runDir).toBeDefined();
    const resumed = await runOnce(home, ['--composition', '--resume', runDir!, '再來一輪']);
    expect(resumed.code).toBe(0);
    expect(resumed.stdout).toContain('續接');
    expect(resumed.stdout).toContain('工具回來了，這條線是通的。');
  }, 120_000);

  it('會話日誌由組合行程寫：它帶 --session-log-root 與 --host-socket，日誌檔寫得出來、讀得回來', async () => {
    const home = await freshHome();
    const argvFile = join(home, 'composition-argv.txt');
    const wrapper = join(home, 'composition-wrapper.sh');
    writeFileSync(
      wrapper,
      `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvFile}'\nexec '${BIN ?? ''}' "$@"\n`,
    );
    chmodSync(wrapper, 0o700);
    const first = await runOnce(home, ['--composition', '你好'], wrapper);
    expect(first.code).toBe(0);
    const argv = readFileSync(argvFile, 'utf8').split('\n');
    const sessions = join(home, 'harness-home', 'sessions');
    expect(argv[argv.indexOf('--session-log-root') + 1]).toBe(sessions);
    expect(argv).toContain('--host-socket');
    const runDir = /會話日誌：(\S+)/u.exec(first.stdout)?.[1];
    expect(runDir?.startsWith(`${sessions}/`)).toBe(true);
    const log = readFileSync(join(runDir!, 'cli', 'session.v58.jsonl'), 'utf8');
    expect(log).toContain('工具回來了，這條線是通的。');
    const resumed = await runOnce(home, ['--composition', '--resume', runDir!, '再來'], wrapper);
    expect(resumed.code).toBe(0);
    const resumedArgv = readFileSync(argvFile, 'utf8').split('\n');
    expect(resumedArgv[resumedArgv.indexOf('--session-log-root') + 1]).toBe(sessions);
  }, 120_000);

  it('兩顆插件互相選配：對話照開，標準錯誤講一次哪一列的哪個服務沒接上（#4699）', async () => {
    const home = await freshHome();
    const patch = join(home, 'patch.yml');
    writeFileSync(patch, ringPatch(home, [ring('ring-a', 'ring-b'), ring('ring-b', 'ring-a')]));
    const ran = await runOnce(home, ['--composition', '--patch', patch, '你好']);
    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain('工具回來了，這條線是通的。');
    const told = ran.stderr.split('\n').filter((line) => line.includes('ring-b → ring-a → ring-b'));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('ring-b 的選配依賴 ring-a.svc');
  }, 120_000);

  it('清單上沒有提供者：對話照開，警告指名每一列與缺的服務（#4683）', async () => {
    const home = await freshHome();
    const patch = join(home, 'patch.yml');
    const rows = [
      { id: 'row-b', needs: ['a.svc'], provides: ['b.svc'] },
      { id: 'row-c', needs: ['b.svc'] },
    ];
    writeFileSync(patch, serviceRowsPatch(home, rows));
    const ran = await runOnce(home, ['--composition', '--patch', patch, '你好']);
    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain('工具回來了，這條線是通的。');
    expect(ran.stderr).toMatch(/row-b（[^\n]*缺服務 a\.svc/u);
    expect(ran.stderr).toMatch(/row-c（[^\n]*缺服務 b\.svc/u);
  }, 120_000);

  it.each([
    ['帶 --composition', ['--composition']],
    ['不帶 --composition', []],
  ])(
    '擋得住工具的列組 thread 時才掉：起不來、指名那一列；不擋工具的照跑（%s）（#4683）',
    async (_, flags) => {
      for (const failsLate of ['source', 'reserved-tool'] as const) {
        const home = await freshHome();
        const patch = join(home, 'patch.yml');
        writeFileSync(
          patch,
          serviceRowsPatch(home, [{ id: 'row-late', restricts: true, failsLate }]),
        );
        const refused = await runOnce(home, [...flags, '--patch', patch, '你好']);
        expect(refused.code, failsLate).not.toBe(0);
        expect(refused.stderr, failsLate).toMatch(/起不來[^]*row-late/u);
        writeFileSync(patch, serviceRowsPatch(home, [{ id: 'row-late', failsLate }]));
        const ran = await runOnce(home, [...flags, '--patch', patch, '你好']);
        expect(ran.code, failsLate).toBe(0);
        expect(ran.stderr, failsLate).toContain('row-late');
      }
    },
    180_000,
  );

  it('MCP header 的名稱不合法：對話行程的警告寫哪一台與原因，沒有名稱、沒有第幾個，對話照開', async () => {
    const home = await freshHome();
    const patch = join(home, 'patch.yml');
    const config = {
      serverName: 'three',
      connection: {
        transport: 'http',
        url: 'http://127.0.0.1:1/mcp',
        headers: { 'X-One': 'one', 'Left-part Right-part': 'two', 'X-Three': 'three' },
      },
    };
    writeFileSync(
      patch,
      `- insert:\n    - id: mcp-three\n      name: '@nexus/plugin-mcp'\n      config: ${JSON.stringify(config)}\n`,
    );
    const ran = await runOnce(home, ['--composition', '--patch', patch, '你好']);
    expect(ran.code).toBe(0);
    expect(ran.stdout).toContain('工具回來了，這條線是通的。');
    const output = `${ran.stdout}\n${ran.stderr}`;
    // 宿主起動時的警告（有轉到 CLI 的話）與對話行程的都算。
    const lines = output.split('\n').filter((line) => line.includes('connection.headers'));
    expect(lines.filter((line) => line.includes('MCP 伺服器 "three" 的'))).not.toEqual([]);
    for (const line of lines) {
      expect(line).toContain(
        'connection.headers 有不合法的名稱：不能是空的，也不能有空格、冒號、換行或非 ASCII 字元',
      );
      expect(line).not.toMatch(/第\s*\d+\s*個/u);
    }
    expect(output).not.toMatch(/left-part|right-part/iu);
  }, 120_000);

  it('CLI 被殺：組合行程與宿主讀到 stdin 的 EOF 跟著結束', async () => {
    const home = await freshHome();
    const cli = startCli(home, ['--composition']);
    await until('REPL 起來', () => cli.stdout().includes('模型：'));
    const composition = await compositionOf(cli.child.pid!);
    const host = await hostOf(cli.child.pid!);
    expect(composition).toBeDefined();
    expect(host).toBeDefined();
    cli.child.kill('SIGKILL');
    await cli.exited;
    await until('組合行程結束', () => !isAlive(composition!));
    await until('宿主結束', () => !isAlive(host!));
  }, 120_000);

  it('起動失敗：組合行程收掉、暫存目錄移除、退出碼 1', async () => {
    const home = await freshHome();
    const tmp = await freshTmp();
    const failed = await runOnce(
      home,
      ['--composition', '--resume', join(home, '沒有這個目錄'), '你好'],
      undefined,
      tmp.dir,
    );
    expect(failed.code).toBe(1);
    expect(failed.stderr).not.toContain('橋斷了');
    expect(tmp.leftovers()).toEqual([]);
  }, 120_000);

  it('組合行程先死：橋斷，CLI 以 70 結束，不掛住', async () => {
    const home = await freshHome();
    const tmp = await freshTmp();
    const cli = startCli(home, ['--composition'], undefined, tmp.dir);
    await until('REPL 起來', () => cli.stdout().includes('模型：'));
    const composition = await compositionOf(cli.child.pid!);
    expect(composition).toBeDefined();
    const host = await hostOf(cli.child.pid!);
    signalPid(composition!, 'SIGKILL');
    const { code } = await cli.exited;
    expect(code).toBe(70);
    await until('宿主結束', () => !isAlive(host!));
    expect(cli.stderr()).toContain('橋斷了');
    expect(tmp.leftovers()).toEqual([]);
  }, 120_000);
});

interface Recorded {
  readonly loaded: readonly string[];
  readonly lines: readonly string[];
}

async function wrappedHost(home: string): Promise<string> {
  const dir = join(home, 'bin');
  await mkdir(dir);
  const wrapper = join(dir, 'nexus-host');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'exec 3<&0',
      `"${join(dirname(BIN ?? ''), 'nexus-host')}" "$@" <&3 &`,
      'real=$!',
      `trap 'kill -KILL "$real"; wait "$real"; exit 0' TERM`,
      'wait "$real"',
      'sleep 0.2',
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  return wrapper;
}

async function reportingHost(home: string, reported: string): Promise<string> {
  const dir = join(home, 'bin');
  await mkdir(dir, { recursive: true });
  const wrapper = join(dir, 'nexus-host');
  writeFileSync(
    wrapper,
    [
      '#!/bin/sh',
      'file=',
      'prev=',
      'for arg in "$@"; do [ "$prev" = --mcp-groups-file ] && file=$arg; prev=$arg; done',
      `perl -e 'setpgrp(0, 0); exec "/bin/sleep", "600"' &`,
      'echo "$!" > "$file"',
      `echo "$!" > "${reported}"`,
      `exec "${join(dirname(BIN ?? ''), 'nexus-host')}" "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(wrapper, 0o755);
  return wrapper;
}

describe.skipIf(BIN === undefined)('一對收尾不對已經收過屍的組長送整組訊號（#3958）', () => {
  it.each([
    ['被訊號殺掉（signalCode）', 'SIGKILL', false],
    ['自己以 0 結束（exitCode）', 'SIGTERM', true],
  ] as const)(
    '宿主%s、已經收過屍：kill() 不再對宿主的舊 pid 送 kill(-pid)（pid 可能已被重用）',
    async (_how, signal, wrapped) => {
      const home = await freshHome();
      const root = createLeafRoot({});
      const pair = await startCliPair({
        tree: root.tree,
        threadId: 'reuse',
        env: envFor(home),
        hostPlugins: [],
        ...(wrapped && { hostBinary: await wrappedHost(home) }),
        log: () => undefined,
        exit: () => undefined,
      });
      const spy = vi.spyOn(process, 'kill');
      try {
        const host = await hostOf(process.pid);
        expect(host).toBeDefined();
        signalPid(host!, signal);
        await until('宿主結束、被收屍', () => !isAlive(host!));
        await pause(50);
        spy.mockClear();
        expect(pair.kill()).toBe(true);
        const sent = spy.mock.calls.map(([pid]) => pid);
        expect(sent).not.toContain(-host!);
        expect(sent).not.toContain(host!);
      } finally {
        spy.mockRestore();
        await root.dispose();
      }
    },
    60_000,
  );

  it.each([
    ['跑得起來：照回報檔收掉那一組', undefined, true],
    ['跑不起來：記一行讀不到行程表，不送組訊號、不印照回報檔收', '/nonexistent/ps', false],
  ] as const)(
    '宿主卡住時強制收，ps %s',
    async (_how, ps, collected) => {
      const home = await freshHome();
      const root = createLeafRoot({});
      const lines: string[] = [];
      const reported = join(home, 'reported-group');
      const pair = await startCliPair({
        tree: root.tree,
        threadId: 'ps',
        env: envFor(home),
        hostPlugins: [],
        hostBinary: await reportingHost(home, reported),
        stopMs: 1_000,
        ...(ps !== undefined && { ps }),
        log: (line) => lines.push(line),
        exit: () => undefined,
      });
      let group: number | undefined;
      try {
        const host = await hostOf(process.pid);
        expect(host).toBeDefined();
        await until('宿主回報那一組', () => existsSync(reported));
        group = Number(readFileSync(reported, 'utf8').trim());
        expect(isAlive(group)).toBe(true);
        expect(
          Number(
            execFileSync('/bin/ps', ['-o', 'pgid=', '-p', String(group)], { encoding: 'utf8' }),
          ),
        ).toBe(group);
        signalPid(host!, 'SIGSTOP');
        await pair.close();
        expect(isAlive(host!)).toBe(false);
        const log = lines.join('\n');
        if (collected) {
          expect(log).toContain(HOST_FORCED);
          expect(log).not.toContain('讀不到行程表');
          await until('回報的組收掉', () => !isAlive(group!));
        } else {
          expect(log).toContain('讀不到行程表');
          expect(log).not.toContain(HOST_FORCED);
          await pause(200);
          expect(isAlive(group)).toBe(true);
        }
      } finally {
        if (group !== undefined && isAlive(group)) signalPid(group, 'SIGKILL');
        await root.dispose();
      }
    },
    60_000,
  );

  it('CLI 不給 hostStopMs：正常收尾等宿主照 stopMs，宿主自己收完，不走強制收', async () => {
    const home = await freshHome();
    const root = createLeafRoot({});
    const lines: string[] = [];
    const pair = await startCliPair({
      tree: root.tree,
      threadId: 'host-wait',
      env: envFor(home),
      hostPlugins: [],
      hostBinary: await wrappedHost(home),
      log: (line) => lines.push(line),
      exit: () => undefined,
    });
    try {
      const host = await hostOf(process.pid);
      expect(host).toBeDefined();
      await pair.close();
      expect(isAlive(host!)).toBe(false);
      expect(lines.join('\n')).not.toContain(HOST_FORCED);
    } finally {
      await root.dispose();
    }
  }, 60_000);
});

async function recordGraph(mode: 'leaf' | 'cordis'): Promise<Recorded> {
  const home = await freshHome();
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), GRAPH_FIXTURE, mode],
    { cwd: home, env: envFor(home), maxBuffer: 64 * 1024 * 1024 },
  );
  return JSON.parse(stdout.trim().split('\n').at(-1)!) as Recorded;
}

const cordisIn = (recorded: Recorded): readonly string[] =>
  recorded.loaded.filter((line) => line.split(' -> ').some((part) => CORDIS.test(part)));

describe.skipIf(BIN === undefined)('CLI 組合模式的模組圖（#3469）', () => {
  let leaf: Recorded;
  beforeAll(async () => {
    leaf = await recordGraph('leaf');
  }, 120_000);

  it('入口、讀清單、掛 v2 列、組 agent、跑一輪的整段，沒有載到任何 @nexus/cordis*', () => {
    expect(cordisIn(leaf)).toEqual([]);
  });

  it('量的是真的那一段：CLI 入口與 v2 插件載到了，那一輪跑完了', () => {
    const urls = leaf.loaded.join('\n');
    expect(urls).toContain('/cli.ts');
    expect(urls).toContain('/nexus-plugin-system-prompt/');
    expect(leaf.lines.join('\n')).toContain('工具回來了，這條線是通的。');
  });

  it('記錄器抓得到：同一段之後再載 Cordis 根就看得見', async () => {
    expect(cordisIn(await recordGraph('cordis'))).not.toEqual([]);
  }, 120_000);
});
