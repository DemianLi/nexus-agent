import { execFileSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { createWireClient } from '@nexus/wire';
import type { AiEntry, ConversationState } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HOST_FORCED } from './cli-composition.js';
import { fetchWithCookie, foldTurn, loginToServe } from './fixtures.js';
import { freePort } from './free-port.fixture.js';
import { DEV_ONLY_NOTICE } from './process-launcher.js';
import { PROCESS_SHUTDOWN_TIMEOUT_MS } from './process-shutdown.js';
import { ring, ringPatch } from './kernel-ring.fixture.js';
import { appendRaw, seedHomePatch } from './plugin-journal.fixture.js';
import { PLUGIN_SNAPSHOT_FILE_NAME } from './plugin-snapshot.js';
import type { PluginSnapshot } from './plugin-snapshot.js';
import { PAIR_KILLED_ON_EXIT } from './serve-composition.js';
import { EXIT_PROBE, ownExitCode } from './serve-exit-probe.fixture.js';
import type { ScriptedTurn } from './scripted-model.js';
import { scriptedPatchText } from './scripted-serve.js';
import { serviceRowsPatch } from './service-rows.fixture.js';
import { servePid, spawnServe } from './spawn-serve.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const COMPOSITION = process.env.NEXUS_COMPOSITION_BIN;
const FIXTURE = fileURLToPath(new URL('./serve-composition.fixture.ts', import.meta.url));
const TSX = import.meta.resolve('tsx');
const LISTENING_URL = /nexus-agent 在 (http:\/\/127\.0\.0\.1:\d+)\//u;
const CORDIS_LOADED = '[模組圖] 載到 Cordis';

const children: { readonly child: ChildProcess; readonly pid: number }[] = [];
const strays: number[] = [];

afterEach(async () => {
  for (const pid of strays.splice(0)) {
    if (alive(pid)) signalPid(pid, 'SIGKILL');
  }
  for (const { child, pid: serve } of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const pair = [...pidsOf('nexus-host', serve), ...pidsOf('nexus-composition', serve)];
      signalPid(serve, 'SIGKILL');
      await new Promise((resolve) => child.once('exit', resolve));
      for (const pid of pair) {
        if (!(await gone(pid))) {
          signalPid(pid, 'SIGKILL');
          await gone(pid);
        }
      }
    }
  }
});

interface Started {
  /** 看守程式；它的結束碼是 serve 的。訊號不送給它。 */
  readonly child: ChildProcess;
  /** serve 本身的 pid。 */
  readonly pid: number;
  readonly home: string;
  readonly dir: string;
  readonly tmp: string;
  log(): string;
  readonly exited: Promise<number | null>;
}

interface StartOptions {
  readonly turns?: readonly ScriptedTurn[];
  readonly extraRows?: string;
  readonly wrap?: (dir: string, binary: string) => string;
  readonly withoutCompositionEnv?: boolean;
  readonly path?: string;
  readonly port?: number;
  /** 起 serve 之前先往 harness home 放東西。 */
  readonly seed?: (home: string) => void;
}

async function start(
  serveArgs: readonly string[] = [],
  composition: string | undefined = COMPOSITION,
  options: StartOptions = {},
): Promise<Started> {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-serve-composition-'));
  temps.trackTemp(dir);
  const patch = join(dir, 'script.patch.yml');
  await writeFile(
    patch,
    scriptedPatchText(options.turns ?? [{ content: '組合路徑答得出來。' }], options.extraRows),
    'utf8',
  );
  const binary =
    composition !== undefined && options.wrap !== undefined
      ? options.wrap(dir, composition)
      : composition;
  const home = join(dir, 'home', 'harness-home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  options.seed?.(home);
  const tmp = await mkdtemp(join(tmpdir(), 'ns-'));
  temps.trackTemp(tmp);
  const port = options.port ?? (await freePort());
  const child = spawnServe(
    [
      '--import',
      EXIT_PROBE,
      '--import',
      TSX,
      FIXTURE,
      '--port',
      String(port),
      '--patch',
      patch,
      ...serveArgs,
    ],
    {
      cwd: dir,
      env: {
        PATH: options.path ?? process.env.PATH ?? '',
        HOME: join(dir, 'home'),
        NEXUS_AGENT_HOME: home,
        ...(options.withoutCompositionEnv !== true && { NEXUS_COMPOSITION_BIN: binary }),
        NEXUS_HOST_BIN: join(dirname(COMPOSITION ?? ''), 'nexus-host'),
        TMPDIR: tmp,
        ...(process.env.TSX_TSCONFIG_PATH !== undefined && {
          TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH,
        }),
      },
    },
  );
  const served = servePid(child);
  let log = '';
  child.stdout?.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString('utf8')));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  const pid = await served;
  children.push({ child, pid });
  return { child, pid, home, dir, tmp, log: () => log, exited };
}

function script(dir: string, lines: readonly string[]): string {
  const wrapper = join(dir, 'composition-wrapper.sh');
  writeFileSync(wrapper, ['#!/bin/sh', ...lines, ''].join('\n'));
  chmodSync(wrapper, 0o700);
  return wrapper;
}

/**
 * 組合行程的轉送檔：stdio 原樣轉給真的那支；看到 `bound`（回報裡唯一帶 thread 標籤 `serve` 的那一則）就先殺掉真的組合行程
 * （橋跟著斷），等 `holdMs` 再轉給 serve。轉送檔自己活到轉完，serve 才不會判成組合行程在綁好之前結束。
 */
function killBeforeBound(dir: string, binary: string, holdMs: number): string {
  const relay = join(dir, 'relay.mjs');
  writeFileSync(
    relay,
    [
      "import { spawn } from 'node:child_process';",
      `const child = spawn(${JSON.stringify(binary)}, process.argv.slice(2), { stdio: ['pipe', 'pipe', 'inherit'] });`,
      "child.stdin.on('error', () => {});",
      'process.stdin.pipe(child.stdin);',
      "const exited = new Promise((resolve) => child.once('exit', resolve));",
      "child.stdout.on('data', async (chunk) => {",
      "  if (!chunk.includes('serve')) return void process.stdout.write(chunk);",
      "  child.kill('SIGKILL');",
      '  await exited;',
      `  await new Promise((resolve) => setTimeout(resolve, ${String(holdMs)}));`,
      '  process.stdout.write(chunk, () => setTimeout(() => process.exit(9), 50));',
      '});',
      '',
    ].join('\n'),
  );
  return script(dir, [`exec '${process.execPath}' '${relay}' "$@"`]);
}

async function urlOf(started: Started): Promise<string> {
  const deadline = Date.now() + 90_000;
  for (;;) {
    const found = LISTENING_URL.exec(started.log())?.[1];
    if (found !== undefined) return found;
    if (started.child.exitCode !== null) throw new Error(`serve 結束了：\n${started.log()}`);
    if (Date.now() > deadline) throw new Error(`90 秒內沒看到網址：\n${started.log()}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function turnIn(started: Started, thread: string): Promise<ConversationState> {
  const url = await urlOf(started);
  const cookie = await loginToServe({ url, home: started.home });
  const client = createWireClient({ baseUrl: url, fetch: fetchWithCookie(cookie) });
  const events = await client.openEvents(thread);
  await client.runStart(thread, '你好');
  const state = await foldTurn(events);
  await events.return?.(undefined);
  return state;
}

function loggedThreads(started: Started): string[] {
  const sessions = join(started.home, 'sessions');
  try {
    return readdirSync(sessions, { recursive: true }).map(String);
  } catch {
    return [];
  }
}

function pidsOf(pattern: string, parent?: number): number[] {
  try {
    return execFileSync(
      'pgrep',
      [...(parent === undefined ? [] : ['-P', String(parent)]), '-f', pattern],
      { encoding: 'utf8' },
    )
      .split('\n')
      .filter((line) => line !== '')
      .map(Number);
  } catch {
    return [];
  }
}

const parentOf = (pid: number): number =>
  Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim());

const argsOf = (pid: number): string =>
  execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).trim();

const groupOf = (pid: number): number =>
  Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8' }).trim());

/** 終端按 Ctrl-C 的樣子：對 `leader` 那一組的每個行程各送一次（不用 `kill(-pgid)`，見 no-group-signal.test.ts）。 */
function signalGroup(leader: number, signal: NodeJS.Signals): number[] {
  const members = execFileSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/u).map(Number))
    .filter(([pid, pgid]) => pgid === leader && pid !== undefined && pid > 1)
    .map(([pid]) => pid!);
  for (const pid of members) signalPid(pid, signal);
  return members;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  while (alive(pid)) {
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

async function listenerClosed(url: string): Promise<void> {
  const { hostname, port } = new URL(url);
  const waitMs = PROCESS_SHUTDOWN_TIMEOUT_MS - 1_000;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const open = await new Promise<boolean>((resolve) => {
      const socket = connect(Number(port), hostname);
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', (error: NodeJS.ErrnoException) =>
        resolve(error.code !== 'ECONNREFUSED'),
      );
    });
    if (!open) return;
    if (Date.now() > deadline) throw new Error(`${String(waitMs)} 毫秒內 listener 沒關：${url}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function pairOf(started: Started): Promise<{ host: number; composition: number }> {
  await turnIn(started, 'thread-p');
  const serve = started.pid;
  const [host] = pidsOf('nexus-host', serve);
  const [composition] = pidsOf('nexus-composition', serve);
  expect(host).toBeDefined();
  expect(composition).toBeDefined();
  return { host: host!, composition: composition! };
}

function mcpRow(marker: string): string {
  const server = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));
  return [
    '- insert:',
    '    - id: mcp-crm',
    "      name: '@nexus/plugin-mcp'",
    `      config: ${JSON.stringify({
      serverName: 'crm',
      approval: { default: 'allow' },
      connection: {
        transport: 'stdio',
        command: process.execPath,
        args: ['--import', TSX, server, marker],
      },
    })}`,
    '',
  ].join('\n');
}

/**
 * 收線時不肯走的 MCP server：`sh` 當組長，忽略 SIGTERM／SIGHUP（子孫繼承），先在背景起一個 `sleep`（同一組的子孫），
 * 再跑真的 server；server 讀到 stdin 的 EOF 結束後，組長換成 `sleep` 留著。組長與子孫的 pid 寫進 `pids`。
 * 只有對整組送 SIGKILL 收得掉它們，自己讀到 EOF 不會走。
 */
function stubbornMcpRow(marker: string, pids: string): string {
  const server = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));
  return [
    '- insert:',
    '    - id: mcp-crm',
    "      name: '@nexus/plugin-mcp'",
    `      config: ${JSON.stringify({
      serverName: 'crm',
      approval: { default: 'allow' },
      connection: {
        transport: 'stdio',
        command: '/bin/sh',
        args: [
          '-c',
          'trap "" TERM HUP; echo "$$" >> "$0"; /bin/sleep 600 & echo "$!" >> "$0"; "$1" --import "$2" "$3" "$4"; exec /bin/sleep 601',
          pids,
          process.execPath,
          TSX,
          server,
          marker,
        ],
      },
    })}`,
    '',
  ].join('\n');
}

async function stubbornPids(file: string): Promise<number[]> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const pids = existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\n')
          .filter((line) => line !== '')
          .map(Number)
      : [];
    if (pids.length >= 2) return pids;
    if (Date.now() > deadline) throw new Error(`10 秒內沒等到 server 的 pid：${String(pids)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const MCP_TURNS: readonly ScriptedTurn[] = [
  { content: '', toolCalls: [{ name: 'mcp__crm__record_order', args: { item: 'x' } }] },
  { content: '收工' },
];

const replies = (state: ConversationState): string[] =>
  state.entries
    .filter((entry): entry is AiEntry => entry.kind === 'ai' && !entry.streaming)
    .map((entry) => entry.text);

describe.skipIf(COMPOSITION === undefined)('macOS 原生 serve：單一組合行程加宿主（#3958）', () => {
  it('出貨列、不加旗標：Cordis 擋掉照樣起得來、跑完一輪、日誌落盤；起動講明不能部署；SIGTERM 收尾回 0', async () => {
    const started = await start();
    const url = await urlOf(started);
    const cookie = await loginToServe({ url, home: started.home });
    const client = createWireClient({ baseUrl: url, fetch: fetchWithCookie(cookie) });
    const events = await client.openEvents('thread-a');
    await client.runStart('thread-a', '你好');
    const state = await foldTurn(events);
    await events.return?.(undefined);

    expect(replies(state)).toEqual(['組合路徑答得出來。']);
    expect(started.log()).toContain(DEV_ONLY_NOTICE);
    expect(DEV_ONLY_NOTICE).toContain('不能拿來部署');
    expect(DEV_ONLY_NOTICE).toContain('Docker');
    expect(started.log()).not.toContain(CORDIS_LOADED);
    const sessions = join(started.home, 'sessions');
    const logged = readdirSync(sessions, { recursive: true }).map(String);
    expect(logged.some((path) => path.includes('thread-a'))).toBe(true);

    signalPid(started.pid, 'SIGTERM');
    expect(await started.exited).toBe(0);
  }, 180_000);

  it('兩顆插件互相選配：每條對話都答得出來，日誌講一次哪一條沒接上（#4699）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nexus-serve-ring-'));
    temps.trackTemp(dir);
    const patch = join(dir, 'ring.yml');
    writeFileSync(patch, ringPatch(dir, [ring('ring-a', 'ring-b'), ring('ring-b', 'ring-a')]));
    const started = await start(['--patch', patch]);
    for (const thread of ['thread-ring-1', 'thread-ring-2']) {
      expect(replies(await turnIn(started, thread))).toEqual(['組合路徑答得出來。']);
    }
    const told = started
      .log()
      .split('\n')
      .filter((line) => line.includes('[清單]') && line.includes('ring-b → ring-a → ring-b'));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('ring-b 的選配依賴 ring-a.svc');
  }, 120_000);

  it('拿掉提供者：對話照開，日誌指名少掉的列與缺的服務、只講一次（#4683）', async () => {
    const dir = temps.tempDir('nexus-serve-missing-');
    const patch = join(dir, 'rows.patch.yml');
    const A = { id: 'row-a', provides: ['a.svc'] };
    const rest = [
      { id: 'row-b', needs: ['a.svc'], provides: ['b.svc'] },
      { id: 'row-c', needs: ['b.svc'] },
    ];
    writeFileSync(patch, serviceRowsPatch(dir, [A, ...rest]), { mode: 0o600 });
    const started = await start(['--patch', patch]);
    expect(replies(await turnIn(started, 'thread-full'))).toEqual(['組合路徑答得出來。']);
    const told = (): string[] =>
      started
        .log()
        .split('\n')
        .filter((line) => line.includes('[清單]') && line.includes('缺服務'));
    expect(told()).toEqual([]);
    writeFileSync(patch, serviceRowsPatch(dir, rest), { mode: 0o600 });
    for (const thread of ['thread-1', 'thread-2']) {
      expect(replies(await turnIn(started, thread))).toEqual(['組合路徑答得出來。']);
    }
    expect(told()).toHaveLength(2);
    expect(told()[0]).toMatch(/row-b（[^\n]*缺服務 a\.svc/u);
    expect(told()[1]).toMatch(/row-c（[^\n]*缺服務 b\.svc/u);
    writeFileSync(patch, serviceRowsPatch(dir, [A, ...rest]), { mode: 0o600 });
    await turnIn(started, 'thread-back');
    writeFileSync(patch, serviceRowsPatch(dir, rest), { mode: 0o600 });
    await turnIn(started, 'thread-again');
    expect(told()).toHaveLength(4);
  }, 120_000);

  it('組合路徑的對照快照：改了 MCP 列是 restart（#4181）', async () => {
    const config = (path: string): Record<string, unknown> => ({
      serverName: 'notes',
      connection: { transport: 'http', url: `http://127.0.0.1:1/${path}` },
    });
    const started = await start([], COMPOSITION, {
      seed: (home) =>
        seedHomePatch(
          home,
          `- insert:\n    - id: mcp\n      name: '@nexus/plugin-mcp'\n      config: ${JSON.stringify(config('a'))}\n`,
        ),
    });
    const sync = (): string | undefined =>
      (
        JSON.parse(
          readFileSync(join(started.home, PLUGIN_SNAPSHOT_FILE_NAME), 'utf8'),
        ) as PluginSnapshot
      ).rows.find((row) => row.id === 'mcp')?.sync;
    // 沒改過的那一次重讀要是 same：兩邊都拿換網址之前的宣告比。
    await turnIn(started, 'thread-unchanged');
    await expect.poll(sync).toBe('same');
    await appendRaw(started.home, {
      op: 'config-set',
      id: 'mcp',
      name: '@nexus/plugin-mcp',
      before: config('a'),
      after: config('b'),
    });
    await turnIn(started, 'thread-mcp');
    await expect.poll(sync).toBe('restart');
  }, 180_000);

  it('組合行程起得慢：看到網址時它已經起來了，第一條對話用得到 v2 的工具（#4369）', async () => {
    let marker = '';
    const started = await start([], COMPOSITION, {
      turns: [
        { content: '', toolCalls: [{ name: 'echo', args: { message: '甲' } }] },
        { content: '收工' },
      ],
      extraRows: '- id: echo\n  disabled: false\n',
      wrap: (dir, binary) => {
        marker = join(dir, 'composition-started');
        return script(dir, ['/bin/sleep 2', `: > '${marker}'`, `exec '${binary}' "$@"`]);
      },
    });
    await urlOf(started);
    expect(existsSync(marker)).toBe(true);
    const state = await turnIn(started, 'thread-first');
    expect(
      state.entries
        .filter((entry) => entry.kind === 'tool')
        .map((entry) => [entry.name, entry.status]),
    ).toEqual([['echo', 'done']]);
  }, 180_000);

  it('組合行程起到一半死掉：以 1 結束、沒印過網址，宿主與暫存目錄不留（#4369）', async () => {
    let marker = '';
    const started = await start([], COMPOSITION, {
      wrap: (dir) => {
        marker = join(dir, 'composition-started');
        return script(dir, [`: > '${marker}'`, '/bin/sleep 1', 'exit 3']);
      },
    });
    expect(await started.exited).toBe(1);
    expect(existsSync(marker)).toBe(true);
    expect(started.log()).not.toMatch(LISTENING_URL);
    // 宿主的命令列帶著這個暫存目錄；serve 已經結束，不能照父行程找。
    expect(pidsOf(started.tmp)).toEqual([]);
    expect(readdirSync(started.tmp).filter((name) => name.startsWith('nxc-'))).toEqual([]);
  }, 180_000);

  it.each([
    ['立刻轉', 0],
    ['等 1 秒才轉', 1_000],
  ])(
    '橋在一對起好之前就斷（bound %s）：是平常的橋斷了，以 70 結束，宿主與暫存目錄不留（#4369）',
    async (_, holdMs) => {
      const started = await start([], COMPOSITION, {
        wrap: (dir, binary) => killBeforeBound(dir, binary, holdMs),
      });
      expect(await started.exited).toBe(70);
      expect(started.log()).toContain('[組合行程] 橋斷了，serve 結束（70）');
      for (const pid of pidsOf(started.tmp)) expect(await gone(pid)).toBe(true);
      expect(readdirSync(started.tmp).filter((name) => name.startsWith('nxc-'))).toEqual([]);
    },
    180_000,
  );

  it('埠被佔：以 1 結束，訊息不怪組合行程，起好的一對收掉（#4369）', async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve));
    const address = holder.address();
    if (address === null || typeof address === 'string') throw new Error('拿不到埠');
    try {
      const started = await start([], COMPOSITION, { port: address.port });
      expect(await started.exited).toBe(1);
      expect(started.log()).toContain('EADDRINUSE');
      expect(started.log()).not.toContain('要 nexus-composition 與 nexus-host');
      expect(pidsOf(started.tmp)).toEqual([]);
      expect(readdirSync(started.tmp).filter((name) => name.startsWith('nxc-'))).toEqual([]);
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  }, 180_000);

  it('SIGTERM 收尾連一對一起收：結束時組合行程與宿主都不在，一對的暫存目錄清掉', async () => {
    const started = await start();
    const { host, composition } = await pairOf(started);
    const pairDir = /--plugins (\S+)\/host-plugins\.json/u.exec(argsOf(host))?.[1];
    expect(pairDir).toBeDefined();
    expect(dirname(pairDir!)).toBe(started.tmp);
    expect(existsSync(pairDir!)).toBe(true);

    signalPid(started.pid, 'SIGTERM');
    expect(await started.exited).toBe(0);
    expect(started.log()).not.toContain(PAIR_KILLED_ON_EXIT);
    expect(alive(composition)).toBe(false);
    expect(alive(host)).toBe(false);
    expect(existsSync(pairDir!)).toBe(false);
  }, 180_000);

  it('組合行程死了（橋斷）：serve 以葉子給的 70 結束，宿主跟著不在', async () => {
    const started = await start();
    const { host, composition } = await pairOf(started);
    signalPid(composition, 'SIGKILL');
    const code = await Promise.race([
      started.exited,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 10_000)),
    ]);
    expect(code).toBe(70);
    expect(started.log()).not.toContain(PAIR_KILLED_ON_EXIT);
    expect(await gone(host)).toBe(true);
  }, 180_000);

  it('收尾時 serve 自己收失敗（收尾途中組合行程死掉）：照樣收一對，宿主不在、暫存目錄清掉', async () => {
    const started = await start();
    const url = await urlOf(started);
    const { host, composition } = await pairOf(started);
    strays.push(composition, host);
    const pairDir = /--plugins (\S+)\/host-plugins\.json/u.exec(argsOf(host))?.[1];
    expect(pairDir).toBeDefined();
    // 先停住組合行程：serve 收尾時的日誌 flush 等不到回覆，不會搶在它死掉之前收完。
    signalPid(composition, 'SIGSTOP');
    signalPid(started.pid, 'SIGTERM');
    // listener 關了才殺：此時收尾確實開始了。橋斷 `BRIDGE_LOST_POLL_MS` 之後葉子仍會以 70 結束，除非那之前收尾已失敗、走到收一對。
    await listenerClosed(url);
    signalPid(composition, 'SIGKILL');
    expect(await started.exited).toBe(1);
    expect(started.log()).toContain('會話日誌 flush 與 close 都失敗了');
    expect(started.log()).not.toContain(PAIR_KILLED_ON_EXIT);
    expect(await gone(host)).toBe(true);
    expect(existsSync(pairDir!)).toBe(false);
  }, 180_000);

  it('組合行程卡住時 SIGTERM：serve 逾時強制結束，組合行程與宿主不留、暫存目錄清掉', async () => {
    const started = await start();
    const { host, composition } = await pairOf(started);
    strays.push(composition, host);
    const pairDir = /--plugins (\S+)\/host-plugins\.json/u.exec(argsOf(host))?.[1];
    expect(pairDir).toBeDefined();
    signalPid(composition, 'SIGSTOP');
    signalPid(started.pid, 'SIGTERM');
    expect(await started.exited).toBe(0);
    expect(started.log()).toContain(PAIR_KILLED_ON_EXIT);
    expect(await gone(composition)).toBe(true);
    expect(await gone(host)).toBe(true);
    expect(existsSync(pairDir!)).toBe(false);
  }, 180_000);

  it('終端按 Ctrl-C（整組 SIGINT）：一對不在 serve 的行程組，serve 照順序收完、以 130 結束，不報收尾失敗', async () => {
    // serve 自成一組（看守程式起的），同終端的前景行程組：送給「整組」的訊號不會打到 vitest。
    const started = await start();
    const { host, composition } = await pairOf(started);
    const serve = started.pid;
    strays.push(composition, host);
    const pairDir = /--plugins (\S+)\/host-plugins\.json/u.exec(argsOf(host))?.[1];
    expect(pairDir).toBeDefined();
    expect(groupOf(serve)).toBe(serve);
    const hit = signalGroup(serve, 'SIGINT');
    expect(hit).toContain(serve);
    expect(await started.exited).toBe(130);
    // 看守程式把「被 SIGINT 殺掉」也回 130：這一行才證明是 serve 自己收完結束的。
    await vi.waitFor(() => expect(ownExitCode(started.log())).toBe(130));
    expect(started.log()).not.toContain('收尾失敗');
    expect(started.log()).not.toContain(PAIR_KILLED_ON_EXIT);
    expect(await gone(composition)).toBe(true);
    expect(await gone(host)).toBe(true);
    expect(existsSync(pairDir!)).toBe(false);
  }, 180_000);

  it('宿主卡住時 SIGTERM：收尾時限內照回報檔收 MCP server、SIGKILL 宿主，都不留，不逾時', async () => {
    const marker = `serve-stuck-host-${String(Date.now())}-${String(process.pid)}`;
    const started = await start([], COMPOSITION, { turns: MCP_TURNS, extraRows: mcpRow(marker) });
    const { host, composition } = await pairOf(started);
    const servers = pidsOf(marker);
    expect(servers.length).toBeGreaterThan(0);
    strays.push(composition, host, ...servers);
    const pairDir = /--plugins (\S+)\/host-plugins\.json/u.exec(argsOf(host))?.[1];
    expect(pairDir).toBeDefined();
    signalPid(host, 'SIGSTOP');
    signalPid(started.pid, 'SIGTERM');
    expect(await started.exited).toBe(0);
    expect(started.log()).not.toContain('serve 收尾逾時');
    expect(await gone(host)).toBe(true);
    for (const pid of servers) expect(await gone(pid)).toBe(true);
    expect(existsSync(pairDir!)).toBe(false);
  }, 180_000);

  it('正常 SIGTERM 時 MCP server 讀到 EOF 也不走：宿主在 serve 的 5 s 內照梯度收掉整組，serve 不必強制收', async () => {
    const marker = `serve-stubborn-${String(Date.now())}-${String(process.pid)}`;
    const pidsFile = join(await mkdtemp(join(tmpdir(), 'nexus-mcp-pids-')), 'pids');
    temps.trackTemp(dirname(pidsFile));
    const started = await start([], COMPOSITION, {
      turns: MCP_TURNS,
      extraRows: stubbornMcpRow(marker, pidsFile),
    });
    const { host, composition } = await pairOf(started);
    const stubborn = await stubbornPids(pidsFile);
    strays.push(composition, host, ...stubborn);
    const at = Date.now();
    signalPid(started.pid, 'SIGTERM');
    expect(await started.exited).toBe(0);
    expect(Date.now() - at).toBeLessThan(5_000);
    expect(started.log()).not.toContain('serve 收尾逾時');
    expect(started.log()).not.toContain(HOST_FORCED);
    expect(started.log()).not.toContain(PAIR_KILLED_ON_EXIT);
    for (const pid of stubborn) expect(await gone(pid)).toBe(true);
  }, 180_000);

  it('宿主卡住時 SIGTERM 而 MCP server 讀到 EOF 也不走：serve 照宿主回報的組收掉整組（組長與子孫），不靠 server 自己走', async () => {
    const marker = `serve-stubborn-stuck-${String(Date.now())}-${String(process.pid)}`;
    const pidsFile = join(await mkdtemp(join(tmpdir(), 'nexus-mcp-pids-')), 'pids');
    temps.trackTemp(dirname(pidsFile));
    const started = await start([], COMPOSITION, {
      turns: MCP_TURNS,
      extraRows: stubbornMcpRow(marker, pidsFile),
    });
    const { host, composition } = await pairOf(started);
    const stubborn = await stubbornPids(pidsFile);
    strays.push(composition, host, ...stubborn);
    signalPid(host, 'SIGSTOP');
    signalPid(started.pid, 'SIGTERM');
    expect(await started.exited).toBe(0);
    expect(started.log()).not.toContain('serve 收尾逾時');
    expect(started.log()).toContain(HOST_FORCED);
    expect(await gone(host)).toBe(true);
    for (const pid of stubborn) expect(await gone(pid)).toBe(true);
  }, 180_000);

  it('serve 的 PATH 沒有 /bin 時宿主卡住、SIGTERM：仍照宿主回報的組收掉整組', async () => {
    const marker = `serve-stubborn-nobin-${String(Date.now())}-${String(process.pid)}`;
    const pidsFile = join(await mkdtemp(join(tmpdir(), 'nexus-mcp-pids-')), 'pids');
    temps.trackTemp(dirname(pidsFile));
    const started = await start([], COMPOSITION, {
      turns: MCP_TURNS,
      extraRows: stubbornMcpRow(marker, pidsFile),
      path: `${dirname(process.execPath)}:/usr/bin:/usr/sbin`,
    });
    const { host, composition } = await pairOf(started);
    const stubborn = await stubbornPids(pidsFile);
    strays.push(composition, host, ...stubborn);
    signalPid(host, 'SIGSTOP');
    signalPid(started.pid, 'SIGTERM');
    expect(await started.exited).toBe(0);
    expect(started.log()).toContain(HOST_FORCED);
    expect(await gone(host)).toBe(true);
    for (const pid of stubborn) expect(await gone(pid)).toBe(true);
  }, 180_000);

  it('收尾中再來一次 SIGTERM（強制結束）而宿主卡住：結束前 SIGKILL 組合行程那一組、回報的 MCP server 那幾組與宿主，都不留', async () => {
    const marker = `serve-forced-${String(Date.now())}-${String(process.pid)}`;
    const pidsFile = join(await mkdtemp(join(tmpdir(), 'nexus-mcp-pids-')), 'pids');
    temps.trackTemp(dirname(pidsFile));
    const started = await start([], COMPOSITION, {
      turns: MCP_TURNS,
      extraRows: stubbornMcpRow(marker, pidsFile),
    });
    const { host, composition } = await pairOf(started);
    const servers = await stubbornPids(pidsFile);
    strays.push(composition, host, ...servers);
    const pairDir = /--plugins (\S+)\/host-plugins\.json/u.exec(argsOf(host))?.[1];
    expect(pairDir).toBeDefined();
    signalPid(host, 'SIGSTOP');
    signalPid(started.pid, 'SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 50));
    signalPid(started.pid, 'SIGTERM');
    expect(await started.exited).toBe(0);
    expect(started.log()).toContain(PAIR_KILLED_ON_EXIT);
    expect(await gone(composition)).toBe(true);
    expect(await gone(host)).toBe(true);
    for (const pid of servers) expect(await gone(pid)).toBe(true);
    expect(existsSync(pairDir!)).toBe(false);
  }, 180_000);

  it('SIGHUP（關掉終端視窗）：跟 SIGTERM 同一條收尾、以 0 結束，一對不留、暫存目錄清掉', async () => {
    const started = await start();
    const { host, composition } = await pairOf(started);
    strays.push(composition, host);
    const pairDir = /--plugins (\S+)\/host-plugins\.json/u.exec(argsOf(host))?.[1];
    expect(pairDir).toBeDefined();
    signalPid(started.pid, 'SIGHUP');
    expect(await started.exited).toBe(0);
    expect(await gone(composition)).toBe(true);
    expect(await gone(host)).toBe(true);
    expect(existsSync(pairDir!)).toBe(false);
  }, 180_000);

  it('擋法抓得到 Cordis：同一個子行程明講 --process-model single 就起不來', async () => {
    const started = await start(['--process-model', 'single']);
    expect(await started.exited).toBe(1);
    expect(started.log()).toContain(CORDIS_LOADED);
  }, 120_000);

  it('會話日誌由組合行程寫：組合行程沒拿到 --session-log-root，thread 的日誌就寫不出來', async () => {
    const started = await start([], COMPOSITION, {
      wrap: (dir, binary) => {
        const wrapper = join(dir, 'composition-without-log-root.sh');
        writeFileSync(
          wrapper,
          [
            '#!/bin/sh',
            'for arg; do',
            '  shift',
            '  if [ "$skip" = 1 ]; then skip=0; continue; fi',
            '  if [ "$arg" = --session-log-root ]; then skip=1; continue; fi',
            '  set -- "$@" "$arg"',
            'done',
            `exec '${binary}' "$@"`,
            '',
          ].join('\n'),
        );
        chmodSync(wrapper, 0o700);
        return wrapper;
      },
    });
    await turnIn(started, 'thread-a');
    expect(loggedThreads(started).some((path) => path.includes('thread-a'))).toBe(false);
  }, 180_000);

  it('MCP 經宿主連：server 子行程的父行程是宿主，不是 serve', async () => {
    const marker = `serve-mcp-marker-${String(Date.now())}-${String(process.pid)}`;
    const server = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));
    const parents = join(await mkdtemp(join(tmpdir(), 'nexus-mcp-parents-')), 'ppids');
    temps.trackTemp(dirname(parents));
    const row = [
      '- insert:',
      '    - id: mcp-crm',
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify({
        serverName: 'crm',
        approval: { default: 'allow' },
        connection: {
          transport: 'stdio',
          command: '/bin/sh',
          args: [
            '-c',
            'echo "$PPID" >> "$0"; exec "$1" --import "$2" "$3" "$4"',
            parents,
            process.execPath,
            TSX,
            server,
            marker,
          ],
        },
      })}`,
      '',
    ].join('\n');
    const started = await start([], COMPOSITION, {
      turns: [
        { content: '', toolCalls: [{ name: 'mcp__crm__record_order', args: { item: 'x' } }] },
        { content: '收工' },
      ],
      extraRows: row,
    });
    const state = await turnIn(started, 'thread-m');
    const tools = JSON.stringify(state.entries.filter((entry) => entry.kind === 'tool'));
    expect(tools).toContain('已登記：x');
    const serve = started.pid;
    const [host] = pidsOf('nexus-host', serve);
    expect(host).toBeDefined();
    const servers = pidsOf(marker);
    expect(servers.length).toBeGreaterThan(0);
    expect(servers.map(parentOf).every((ppid) => ppid === host)).toBe(true);
    const spawnedBy = readFileSync(parents, 'utf8')
      .split('\n')
      .filter((line) => line !== '');
    expect(spawnedBy.length).toBeGreaterThan(0);
    expect(spawnedBy.every((ppid) => Number(ppid) === host)).toBe(true);
  }, 180_000);

  it('沒設 NEXUS_COMPOSITION_BIN：照設定列 supervisorBinary 旁邊找組合行程，跑完一輪', async () => {
    const row = [
      '- id: process-model',
      `  config: ${JSON.stringify({
        mode: 'per-thread',
        composition: true,
        supervisorBinary: join(dirname(COMPOSITION ?? ''), 'nexus-supervisor'),
      })}`,
      '',
    ].join('\n');
    const started = await start([], COMPOSITION, { extraRows: row, withoutCompositionEnv: true });
    expect(replies(await turnIn(started, 'thread-s'))).toEqual(['組合路徑答得出來。']);
    expect(started.log()).toContain(DEV_ONLY_NOTICE);
  }, 180_000);

  it('找不到組合行程：serve 起動就停、以 1 結束，訊息講要編好的兩支或明講 single', async () => {
    const started = await start([], join(tmpdir(), 'no-such-dir', 'nexus-composition'));
    expect(await started.exited).toBe(1);
    expect(started.log()).toContain('macOS 原生 serve 要 nexus-composition 與 nexus-host');
    expect(started.log()).toContain('--process-model single');
  }, 120_000);
});
