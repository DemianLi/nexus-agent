import { execFile, spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BIN, pause } from './kernel-composition-testkit.js';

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

function envFor(home: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    NEXUS_AGENT_HOME: join(home, 'harness-home'),
    NEXUS_COMPOSITION_BIN: BIN ?? '',
    ...(FORWARDED !== undefined && { TSX_TSCONFIG_PATH: FORWARDED }),
  };
}

interface Running {
  readonly child: ChildProcessWithoutNullStreams;
  stdout(): string;
  stderr(): string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function startCli(home: string, args: readonly string[]): Running {
  const child = spawn(process.execPath, ['--import', 'tsx', CLI, ...args], {
    cwd: HARNESS_DIR,
    env: envFor(home),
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

async function runOnce(home: string, args: readonly string[]) {
  const running = startCli(home, args);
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

async function compositionOf(cliPid: number): Promise<number | undefined> {
  const { stdout } = await promisify(execFile)('pgrep', ['-P', String(cliPid)]).catch(() => ({
    stdout: '',
  }));
  const pid = Number(stdout.trim().split('\n')[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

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

  it('CLI 被殺：組合行程讀到 stdin 的 EOF 跟著結束', async () => {
    const home = await freshHome();
    const cli = startCli(home, ['--composition']);
    await until('REPL 起來', () => cli.stdout().includes('模型：'));
    const composition = await compositionOf(cli.child.pid!);
    expect(composition).toBeDefined();
    cli.child.kill('SIGKILL');
    await cli.exited;
    await until('組合行程結束', () => !alive(composition!));
  }, 120_000);

  it('起動失敗：組合行程收掉、暫存目錄移除、退出碼 1', async () => {
    const home = await freshHome();
    const leftovers = (): string[] =>
      readdirSync(tmpdir()).filter((name) => name.startsWith('nxc-'));
    const before = leftovers();
    const failed = await runOnce(home, [
      '--composition',
      '--resume',
      join(home, '沒有這個目錄'),
      '你好',
    ]);
    expect(failed.code).toBe(1);
    expect(failed.stderr).not.toContain('橋斷了');
    expect(leftovers()).toEqual(before);
  }, 120_000);

  it('組合行程先死：橋斷，CLI 以 70 結束，不掛住', async () => {
    const home = await freshHome();
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith('nxc-'));
    const cli = startCli(home, ['--composition']);
    await until('REPL 起來', () => cli.stdout().includes('模型：'));
    const composition = await compositionOf(cli.child.pid!);
    expect(composition).toBeDefined();
    process.kill(composition!, 'SIGKILL');
    const { code } = await cli.exited;
    expect(code).toBe(70);
    expect(cli.stderr()).toContain('橋斷了');
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith('nxc-'))).toEqual(before);
  }, 120_000);
});

interface Recorded {
  readonly loaded: readonly string[];
  readonly lines: readonly string[];
}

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
