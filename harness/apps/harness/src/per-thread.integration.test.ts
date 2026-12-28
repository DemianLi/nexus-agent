/**
 * per-thread 整支跑起來（[#2341](https://github.com/DemianLi/nexus-agent/issues/2341)）：`serve.ts --process-model per-thread` 換成真的監督行程，
 * 它起前台與每條 thread 的對話行程，wire 從前台的 port 打。模型換成腳本（`scripted-serve.ts` 那份 patch），讀不到 `.env`。
 *
 * 只在 Linux 跑，`NEXUS_SUPERVISOR_BIN` 指到 `nexus-supervisor`；沒設就跳過。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  MAX_PERSISTENCE_WINDOW_MS,
  resumeClosingInterruptedTurn,
  SESSION_LOG_FORMAT_VERSION,
  SessionAlreadyOwnedError,
  TOOL_NOT_STARTED_TEXT,
  TOOL_OUTCOME_UNKNOWN_TEXT,
} from '@nexus/core';
import type { SessionEvent, StoredSessionHeader } from '@nexus/core';
import { PAIR_ATTACH_METHOD, PairClient } from '@nexus/host-bridge';
import { DEFAULT_REBIND_WAIT_MS, publicToolName } from '@nexus/plugin-mcp';

import {
  startLegacyHttp,
  startMeasureHttp,
  startModernHttp,
  startSessionHttp,
} from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import type { RecordedRequest } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import {
  answerResponse,
  appendDecision,
  createMuxFetch,
  createWireClient,
  decodeSseData,
  EMBED_PATH_PREFIX,
  emptyConversation,
  isApprovalPending,
  MCP_SERVERS_PATH,
  QUESTION_PENDING_KIND,
  reduceConversation,
  uniformDecisions,
  WIRE_CHANNELS,
  WIRE_MUX_PATH,
  WireRejectedError,
} from '@nexus/wire';
import type { AiEntry, ConversationState, Event, MuxSocket, WireClient } from '@nexus/wire';
import { afterEach, describe, expect, it, onTestFailed, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';

import { ACCOUNT_AUDIT_FILE } from './accounts/account-audit.js';
import { embedAuditLines, redeemEmbedCookie } from './embed/embed-redeem.fixture.js';
import { EMBED_IDENTITIES_FILE } from './embed/identities.js';
import { CREDENTIALS_FILE } from './credentials.js';
import {
  createCompositionSessionStore,
  createSessionLogLink,
} from './composition-session-store.js';
import {
  approvalAt,
  loginToServe,
  fetchWithCookie,
  foldTurn,
  wireTextOf as textOf,
} from './fixtures.js';
import {
  fakeEndpoint,
  isMainCall,
  liveModelPatch,
  mainOnly,
} from './log-derived-history.fixture.js';
import type { Body, FakeEndpoint, Reply, WireMessage } from './log-derived-history.fixture.js';
import { freePort } from './free-port.fixture.js';
import { FrontForwarder } from './front-forward.js';
import { SLOW_QUERY, SLOW_QUERY_MS } from './mcp-fixture-server.js';
import { HARNESS_HOME_ENV, harnessSessionsDir } from './harness-home.js';
import { openJsonlSessionStore, projectKey, sessionPathsIn } from './jsonl-session-store.js';
import { acquireSessionLease } from './session-lease.js';
import { composeEntries, defaultSources } from './plugin-config.js';
import { appendRaw, journalPathOf, seedHomePatch } from './plugin-journal.fixture.js';
import { readJournal } from './plugin-journal.js';
import { PLUGIN_SNAPSHOT_FILE_NAME } from './plugin-snapshot.js';
import { HARNESS_CACHE_DIR_NAME } from './harness-home.js';
import { DOWN_WAIT_MS } from './front-downlinks.js';
import { HOST_PLUGINS_FILE, SUPERVISOR_AUDIT_FILE } from './process-launcher.js';
import type { ScriptedTurn } from './scripted-model.js';
import { servePid, spawnServe } from './spawn-serve.js';
import { scriptedPatchText } from './scripted-serve.js';
import { measureDurability } from './measure/session-log-durability.js';
import {
  decodeConversationReport,
  encodeConversationCommand,
  frame,
  PROTOCOL_VERSION,
  takeFrames,
} from './supervisor-protocol.js';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const SUPERVISOR = process.env.NEXUS_SUPERVISOR_BIN;
/** `nexus-composition` 的執行檔：一對（#2769）的整合測試要它；沒設就跳過。 */
const COMPOSITION = process.env.NEXUS_COMPOSITION_BIN;
const COMPOSITION_MODES = COMPOSITION === undefined ? [false] : [false, true];
const SERVE = fileURLToPath(new URL('./serve.ts', import.meta.url));
const TSX = import.meta.resolve('tsx');
const SOURCE_PATHS =
  process.env.TSX_TSCONFIG_PATH === undefined
    ? {}
    : { TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH };
const LISTENING_URL = /nexus-agent 在 (http:\/\/127\.0\.0\.1:\d+)\//g;
/** 各台 serve 的 origin 對它的 harness home：登入要把帳號寫進那台的 home。 */
const homesByOrigin = new Map<string, string>();

interface Running {
  /** 看守程式；它的結束碼是監督行程（single 時是 serve）的。訊號不送給它。 */
  readonly child: ChildProcess;
  /** serve 本身的 pid，per-thread 時就是監督行程。 */
  readonly pid: number;
  readonly port: number;
  /** harness home。 */
  readonly home: string;
  log(): string;
  /** 第 `n` 個（從 1 起）印出來的網址；前台重啟一次印一個新的。 */
  loginUrl(n: number): Promise<string>;
}

const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }
});

/** {@link start} 的其餘選項。 */
interface StartOptions {
  /** 沿用這個目錄（同一個 home、同一份落盤）：重啟整台用。省略是開新的。 */
  readonly dir?: string;
  /** 模型換成這個假 OpenAI 端點（`--live`），不用腳本；看得到每一次請求的 body。 */
  readonly liveBaseUrl?: string;
  /** 加在 serve 後面的旗標，對話行程也收（`CONVERSATION_FLAGS`）。 */
  readonly serveArgs?: readonly string[];
  /**
   * 啟動器寫完 `host-plugins.json`、換成監督行程之前，包裝腳本先跑的一段 shell（`$NEXUS_AGENT_HOME` 是 harness home）。
   * 啟動器每次啟動都整份重寫清單，測試放在 home 的檔到不了宿主；要讓宿主讀到特定內容，只能在這裡之後蓋。
   */
  readonly beforeSupervisor?: string;
  /** process-model 那一列開 `composition`：啟動器自己在監督行程旁邊找 `nexus-composition` 並帶 `--composition`（#3419）。 */
  readonly composition?: boolean;
  readonly single?: boolean;
  /** 接在啟動器的旗標**之後**交給監督行程：同名旗標後面的算，蓋得掉啟動器給的（例如 `--idle-ms`）。 */
  readonly supervisorOverrides?: readonly string[];
}

async function start(
  turns: readonly ScriptedTurn[],
  extraRows = '',
  prepareHome?: (home: string) => Promise<void>,
  supervisorArgs: readonly string[] = [],
  options: StartOptions = {},
): Promise<Running> {
  const dir = options.dir ?? (await mkdtemp(join(tmpdir(), 'nexus-per-thread-')));
  if (options.dir === undefined) temps.trackTemp(dir);
  const patch = join(dir, 'script.patch.yml');
  // 監督行程的旗標由啟動器組，測試要加的經一支 `exec` 包裝：pid 不變，`childrenRunning` 照樣找得到子行程。
  // 啟動器在 `supervisorBinary` 旁邊找宿主，所以包裝旁邊也要有一個。
  let supervisorBinary = SUPERVISOR!;
  const overrides = options.supervisorOverrides ?? [];
  if (supervisorArgs.length > 0 || overrides.length > 0 || options.beforeSupervisor !== undefined) {
    supervisorBinary = join(dir, 'supervisor-wrapper.sh');
    const quote = (args: readonly string[]) => args.map((arg) => `'${arg}'`).join(' ');
    const quoted = quote([SUPERVISOR!, ...supervisorArgs]);
    await writeFile(
      supervisorBinary,
      `#!/bin/sh\n${options.beforeSupervisor ?? ''}\nexec ${quoted} "$@" ${quote(overrides)}\n`,
      { mode: 0o755 },
    );
    await symlink(join(dirname(SUPERVISOR!), 'nexus-host'), join(dir, 'nexus-host'));
    if (options.composition === true && COMPOSITION !== undefined) {
      await symlink(COMPOSITION, join(dir, 'nexus-composition'));
    }
  }
  const compositionRow = options.composition === true ? '    composition: true\n' : '';
  const rows =
    options.single === true
      ? `- id: process-model\n  config:\n    mode: single\n${extraRows}`
      : `- id: process-model\n  config:\n    mode: per-thread\n    supervisorBinary: ${supervisorBinary}\n${compositionRow}${extraRows}`;
  await writeFile(
    patch,
    options.liveBaseUrl === undefined
      ? scriptedPatchText(turns, rows)
      : liveModelPatch(options.liveBaseUrl, rows),
    'utf8',
  );
  const home = join(dir, 'home');
  const harnessHome = join(home, 'harness-home');
  await mkdir(harnessHome, { recursive: true, mode: 0o700 });
  await prepareHome?.(harnessHome);
  const port = await freePort();
  const child = spawnServe(
    [
      '--import',
      TSX,
      SERVE,
      '--port',
      String(port),
      '--patch',
      patch,
      ...(options.liveBaseUrl === undefined ? [] : ['--live']),
      ...(options.serveArgs ?? []),
    ],
    {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        NEXUS_AGENT_HOME: harnessHome,
        ...(options.liveBaseUrl !== undefined && { NVIDIA_API_KEY: 'nvapi-fake-for-per-thread' }),
        ...SOURCE_PATHS,
      },
    },
  );
  const served = servePid(child);
  children.push(child);
  homesByOrigin.set(`http://127.0.0.1:${String(port)}`, harnessHome);
  let log = '';
  const listeners = new Set<() => void>();
  const onData = (chunk: Buffer): void => {
    log += chunk.toString('utf8');
    for (const listener of listeners) listener();
  };
  child.stdout?.on('data', onData);
  child.stderr?.on('data', onData);
  return {
    child,
    pid: await served,
    port,
    home: harnessHome,
    log: () => log,
    loginUrl: (n) =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(new Error(`60 秒內沒看到第 ${String(n)} 個網址：\n${log}`));
        }, 60_000);
        const check = (): void => {
          const found = [...log.matchAll(LISTENING_URL)][n - 1]?.[1];
          if (found === undefined) return;
          clearTimeout(timer);
          listeners.delete(check);
          resolve(found);
        };
        listeners.add(check);
        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`監督行程結束了（exit ${String(code)}）：\n${log}`));
        });
        check();
      }),
  };
}

/** 每次重新登入：前台重啟之後登入的狀態都沒了。 */
function loginTo(url: string): Promise<string> {
  const { origin } = new URL(url);
  const home = homesByOrigin.get(origin);
  if (home === undefined) throw new Error(`不認得這台 serve：${origin}`);
  return loginToServe({ url: origin, home }, { fresh: true });
}

async function clientOf(url: string): Promise<WireClient> {
  const cookie = await loginTo(url);
  return createWireClient({ baseUrl: new URL(url).origin, fetch: fetchWithCookie(cookie) });
}

/** 下行走 WebSocket mux（#2262，網頁預設的那條），其餘走 HTTP。 */
async function muxClientOf(url: string): Promise<WireClient> {
  const cookie = await loginTo(url);
  const { origin, host } = new URL(url);
  const socketUrl = `${origin.replace('http:', 'ws:')}${WIRE_MUX_PATH}`;
  return createWireClient({
    baseUrl: origin,
    fetch: fetchWithCookie(cookie),
    streamFetch: createMuxFetch({
      url: socketUrl,
      createSocket: (target) =>
        new WebSocket(target, { headers: { cookie, origin, host } }) as unknown as MuxSocket,
      fallback: () => Promise.reject(new Error('不該退回 SSE')),
    }),
  });
}

/** 監督行程（就是我們起的那個 pid，`execve` 換了程式不換 pid）底下，命令列含 `entry` 的子行程。 */
function childrenRunning(parent: number, entry: string): number[] {
  const found: number[] = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/u.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      if (ppid !== parent) continue;
      const cmdline = readFileSync(`/proc/${name}/cmdline`, 'utf8');
      if (cmdline.includes(entry)) found.push(Number(name));
    } catch {
      // 行程剛走。
    }
  }
  return found;
}

/** 前台的 plugin 對照快照上列著的 thread：前台收到 `up` 之後綁上的才列，收到 `down` 就拿掉。 */
async function liveThreadsOf(home: string): Promise<string[]> {
  const rows = (
    JSON.parse(await readFile(join(home, PLUGIN_SNAPSHOT_FILE_NAME), 'utf8')) as {
      rows: { live?: { threads: string[] }[] }[];
    }
  ).rows;
  return [...new Set(rows.flatMap((row) => row.live ?? []).flatMap(({ threads }) => threads))];
}

/** 監督行程預設補一個還沒綁 thread 的預熱行程（`--warm 1`）。 */
const WARM = 1;

/** 等到命令列含 `entry` 的子行程恰好 `count` 個（預熱池是背景補的），回它們。 */
async function settled(parent: number, entry: string, count: number): Promise<number[]> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const found = childrenRunning(parent, entry);
    if (found.length === count || Date.now() > deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const replies = (state: ConversationState): string[] =>
  state.entries
    .filter((entry): entry is AiEntry => entry.kind === 'ai' && !entry.streaming)
    .map((entry) => entry.text);

async function turn(client: WireClient, thread: string, text: string): Promise<ConversationState> {
  const events = await client.openEvents(thread);
  await client.runStart(thread, text);
  const state = await foldTurn(events);
  await events.return?.(undefined);
  return state;
}

/** 量前台的併發（#2341 驗收）：設成要開幾條串流才跑，量完印數字，不斷言門檻。 */
const MEASURE_STREAMS = Number(process.env.NEXUS_MEASURE_FRONT ?? '0');

/** `/proc/<pid>/stat` 的 utime＋stime，單位是 clock tick（Linux 是 100 Hz）。 */
function cpuTicks(pid: number): number {
  const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return Number(fields[11]) + Number(fields[12]);
}

function socketOf(pid: number): string | undefined {
  const argv = readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0');
  const index = argv.indexOf('--socket');
  return index === -1 ? undefined : argv[index + 1];
}

function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))] ?? Number.NaN;
}

describe.skipIf(SUPERVISOR === undefined || MEASURE_STREAMS === 0)(
  'per-thread：前台併發量測',
  () => {
    it('每輪約 2400 顆、開到指定條數：前台 CPU 與每顆經前台多出來的時間', async () => {
      const running = await start([{ content: 'x'.repeat(2400), tokenDelayMs: 2 }]);
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      const forwarder = new FrontForwarder();
      const abort = new AbortController();
      const threads = Array.from({ length: MEASURE_STREAMS }, (_, i) => `thread-load-${String(i)}`);
      const body = JSON.stringify({ channels: [...WIRE_CHANNELS] });
      const openDirect = (thread: string, socket: string) =>
        forwarder.forward(
          new Request(`http://localhost/threads/${thread}/stream`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body,
            signal: abort.signal,
          }),
          socket,
        );

      /** 一條線上每一顆到的時間。 */
      const follow = async (stream: AsyncIterable<unknown>, times: number[]): Promise<void> => {
        for await (const _frame of stream) times.push(performance.now());
      };
      const lines: {
        viaFront: number[];
        direct: number[];
        control: number[];
        done: Promise<unknown>;
      }[] = [];
      for (const thread of threads) {
        const front = await client.openEvents(thread, { signal: abort.signal });
        // 這條綁到哪個 socket 監督行程沒講出來：每個對話行程都試，綁著的那一個才回 event-stream。
        let bound: { socket: string; body: ReadableStream<Uint8Array> } | undefined;
        for (let attempt = 0; bound === undefined && attempt < 50; attempt += 1) {
          for (const pid of childrenRunning(supervisor, 'conversation-process')) {
            const socket = socketOf(pid);
            if (socket === undefined) continue;
            const response = await openDirect(thread, socket).catch(() => undefined);
            if (
              response?.body != null &&
              response.headers.get('content-type')?.startsWith('text/event-stream') === true
            ) {
              bound = { socket, body: response.body };
              break;
            }
            await response?.body?.cancel();
          }
          if (bound === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
        }
        expect(bound).toBeDefined();
        // 對照組：同一個 socket 再直接開一條，兩條直連之間的差是量具本身（這支測試的事件圈、排程）的雜訊。
        const controlBody = (await openDirect(thread, bound!.socket)).body!;
        const line = { viaFront: [], direct: [], control: [] } as Omit<
          (typeof lines)[number],
          'done'
        >;
        lines.push({
          ...line,
          done: Promise.all([
            follow(front, line.viaFront).catch(() => {}),
            follow(decodeSseData(bound!.body), line.direct).catch(() => {}),
            follow(decodeSseData(controlBody), line.control).catch(() => {}),
          ]),
        });
      }
      const [frontPid] = childrenRunning(supervisor, 'front-process');
      const loop = monitorEventLoopDelay({ resolution: 1 });
      loop.enable();
      const ticksBefore = cpuTicks(frontPid!);
      const began = performance.now();
      await Promise.all(threads.map((thread) => client.runStart(thread, '開始')));
      // 停的條件：每條的三條線收到一樣多顆（而且超過 2000）、一秒沒有新的；最多等 120 秒。
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        const last = Math.max(...lines.flatMap(({ viaFront }) => viaFront.slice(-1)));
        const even = lines.every(
          ({ viaFront, direct, control }) =>
            viaFront.length > 2000 &&
            viaFront.length === direct.length &&
            direct.length === control.length,
        );
        if (even && performance.now() - last > 1_000) break;
        if (performance.now() - began > 120_000) break;
      }
      const cpu = (cpuTicks(frontPid!) - ticksBefore) / 100;
      loop.disable();
      const lastFrame = Math.max(...lines.flatMap(({ viaFront }) => viaFront.slice(-1)));
      const wall = (lastFrame - began) / 1_000;
      const diff = (a: number[], b: number[]) => a.slice(0, b.length).map((at, i) => at - b[i]!);
      const hops = lines.flatMap(({ viaFront, direct }) => diff(viaFront, direct));
      const noise = lines.flatMap(({ control, direct }) => diff(control, direct));
      const ms = (values: number[]) =>
        `p50 ${percentile(values, 50).toFixed(3)}、p99 ${percentile(values, 99).toFixed(3)}、最大 ${percentile(values, 100).toFixed(3)} ms`;
      console.log(
        `[C3 併發量測] 條數 ${String(MEASURE_STREAMS)}；` +
          `每條顆數 ${JSON.stringify(lines.map(({ viaFront, direct, control }) => [viaFront.length, direct.length, control.length]))}；` +
          `前台 CPU ${cpu.toFixed(2)} 秒／牆鐘 ${wall.toFixed(2)} 秒＝${((cpu / wall) * 100).toFixed(1)}% 一核；` +
          `經前台多出來的時間 ${ms(hops)}（${String(hops.length)} 顆）；對照（兩條直連之差）${ms(noise)}；` +
          `量測端事件圈延遲 p99 ${(loop.percentile(99) / 1e6).toFixed(1)} ms、最大 ${(loop.max / 1e6).toFixed(1)} ms`,
      );
      abort.abort();
      await Promise.all(lines.map(({ done }) => done));
      forwarder.close();
    }, 600_000);
  },
);

describe.skipIf(SUPERVISOR === undefined)('per-thread：監督行程、前台與對話行程', () => {
  it('一條 thread 一個對話行程；前台被殺，監督行程重起它，對話行程不斷、下一輪照常；起好過的前台再死超過起動失敗上限次也照樣重起', async () => {
    const running = await start([{ content: '第一輪的回覆。' }, { content: '第二輪的回覆。' }]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));

    expect(replies(await turn(client, 'thread-a', '你好'))).toEqual(['第一輪的回覆。']);
    const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
    expect(conversations).toHaveLength(1 + WARM);

    const [front] = childrenRunning(supervisor, 'front-process');
    expect(front).toBeDefined();
    signalPid(front!, 'SIGKILL');
    const again = await clientOf(await running.loginUrl(2));
    expect(childrenRunning(supervisor, 'front-process')).not.toContain(front);
    expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);

    // 腳本吃到第二輪：是同一個對話行程、同一份組裝接著答，不是重起的。
    expect(replies(await turn(again, 'thread-a', '再一輪'))).toEqual(['第二輪的回覆。']);
    expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);

    for (let login = 3; login <= 7; login += 1) {
      const [next] = childrenRunning(supervisor, 'front-process');
      signalPid(next!, 'SIGKILL');
      await running.loginUrl(login);
    }
    expect(running.child.exitCode).toBeNull();
  }, 180_000);

  it('對話行程起在自己的暫存目錄、上了寫入限制，起動時那一行講出來；照樣講得完一輪', async () => {
    const running = await start([{ content: '受限也答得出來。' }]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    expect(replies(await turn(client, 'thread-a', '你好'))).toEqual(['受限也答得出來。']);
    const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
    expect(conversations).toHaveLength(1 + WARM);
    const line = running
      .log()
      .split('\n')
      .find((text) => text.includes('對話行程：'));
    expect(line).toBeDefined();
    const required = process.env.NEXUS_REQUIRE_LANDLOCK === '1';
    if (required) expect(line).not.toContain('沒有 Landlock');
    const confined = !line!.includes('沒有 Landlock');
    const tmpdirs = conversations.map((pid) => {
      const environ = readFileSync(`/proc/${String(pid)}/environ`, 'utf8').split('\0');
      const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
      // 上 Landlock 之前先設 no_new_privs：設了就是規則那一段跑過了（套用失敗的話行程根本起不來）。
      expect(/^NoNewPrivs:\s+(\d)$/mu.exec(status)?.[1]).toBe(confined ? '1' : '0');
      return environ.find((entry) => entry.startsWith('TMPDIR='))?.slice('TMPDIR='.length);
    });
    for (const tmpdir of tmpdirs) {
      expect(tmpdir).toMatch(new RegExp(`^${join(running.home, 'run')}/t\\d+$`, 'u'));
    }
    expect(new Set(tmpdirs).size).toBe(tmpdirs.length);
  }, 180_000);

  it('舊 thread（header 記的根就是 --workspace）在寫入限制下寫得進工作區，新 thread 照樣在私有根', async () => {
    const dir = realpathSync(await mkdtemp(join(tmpdir(), 'nexus-per-thread-legacy-')));
    temps.trackTemp(dir);
    const workspace = join(dir, 'workspace');
    await mkdir(workspace);
    const serveArgs = ['--workspace', workspace];
    const write = (path: string): ScriptedTurn => ({
      content: '',
      toolCalls: [{ name: 'write_file', args: { file_path: path, content: 'x' } }],
    });

    const first = await start([{ content: '先開一條。' }], '', undefined, [], { dir, serveArgs });
    await turn(await clientOf(await first.loginUrl(1)), 'thread-old', '你好');
    signalPid(first.pid, 'SIGTERM');
    await new Promise((resolve) => first.child.once('exit', resolve));

    const log = sessionPathsIn(
      join(harnessSessionsDir({ [HARNESS_HOME_ENV]: first.home }), projectKey(dir)),
      'thread-old',
    ).log;
    const [header, ...rest] = (await readFile(log, 'utf8')).split('\n');
    const parsed = JSON.parse(header!) as { workspaceRoot?: string };
    expect(parsed.workspaceRoot).toContain(join(first.home, 'thread-roots'));
    parsed.workspaceRoot = workspace;
    await writeFile(log, [JSON.stringify(parsed), ...rest].join('\n'), 'utf8');

    const second = await start([write('/legacy.txt'), { content: '寫好了。' }], '', undefined, [], {
      dir,
      serveArgs,
    });
    const client = await clientOf(await second.loginUrl(1));
    expect(replies(await turn(client, 'thread-old', '寫一個檔'))).toContain('寫好了。');
    expect(await readFile(join(workspace, 'legacy.txt'), 'utf8')).toBe('x');
    rmSync(join(workspace, 'legacy.txt'));
    expect(replies(await turn(client, 'thread-new', '寫一個檔'))).toContain('寫好了。');
    expect(existsSync(join(workspace, 'legacy.txt'))).toBe(false);
    const newLog = sessionPathsIn(
      join(harnessSessionsDir({ [HARNESS_HOME_ENV]: second.home }), projectKey(dir)),
      'thread-new',
    ).log;
    const newHeader = JSON.parse((await readFile(newLog, 'utf8')).split('\n')[0]!) as {
      workspaceRoot: string;
    };
    expect(await readFile(join(newHeader.workspaceRoot, 'legacy.txt'), 'utf8')).toBe('x');
  }, 240_000);

  it('前台被殺時有一輪在跑：重新登入之後，全域下行重開得了，新前台從對話行程接回在跑與跑完', async () => {
    const reply = `慢慢串的回覆${'，還在串'.repeat(10)}。`;
    let finishReply = (): void => {};
    const held = new Promise<void>((resolve) => (finishReply = resolve));
    const model = await fakeEndpoint(
      mainOnly(() => ({ content: reply, delayUntil: held })),
      true,
    );
    onTestFinished(async () => {
      finishReply();
      await model.close();
    });
    const running = await start([], '', undefined, [], { liveBaseUrl: model.baseURL });
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    const downlink = new AbortController();
    await client.openEvents('thread-r', { signal: downlink.signal });
    await client.runStart('thread-r', '你好');

    const [front] = childrenRunning(supervisor, 'front-process');
    signalPid(front!, 'SIGKILL');
    // 登入的狀態住在前台的記憶體：新前台不認重啟之前那顆 cookie，網頁要重新登入（對話行程與那一輪照跑）。
    const reconnected = await clientOf(await running.loginUrl(2));
    const runningInList = async (): Promise<boolean | undefined> => {
      const outcome = await reconnected.listThreads();
      if (outcome.kind !== 'ok') return undefined;
      return outcome.result.items.find(({ threadId }) => threadId === 'thread-r')?.running;
    };
    const feedLine = new AbortController();
    const feed = await reconnected.openThreadFeed(feedLine.signal);
    const statuses: boolean[] = [];
    void (async () => {
      for await (const frame of feed) {
        if (frame.type === 'status' && frame.threadId === 'thread-r') statuses.push(frame.running);
      }
    })().catch(() => {});
    // 狀態不補送（`openThreadFeed` 的契約）：線開好之後的「在跑」從列表拿，跑完那一顆由新前台的線送。
    await expect.poll(runningInList, { timeout: 20_000 }).toBe(true);
    finishReply();
    await expect.poll(() => statuses.at(-1), { timeout: 30_000 }).toBe(false);
    await expect.poll(runningInList, { timeout: 20_000 }).toBe(false);

    const history = await reconnected.threadHistory('thread-r');
    expect(history.kind).toBe('ok');
    expect(JSON.stringify(history)).toContain('還在串');
    downlink.abort();
    feedLine.abort();
  }, 180_000);

  it('下行走 WebSocket mux：經前台轉給對話行程，一輪照常串完', async () => {
    const running = await start([{ content: '經 mux 串過來的回覆。', tokenDelayMs: 10 }]);
    const client = await muxClientOf(await running.loginUrl(1));
    expect(replies(await turn(client, 'thread-mux', '你好'))).toEqual(['經 mux 串過來的回覆。']);
  }, 180_000);

  it('兩條 thread 各一個對話行程', async () => {
    const running = await start([{ content: '回覆。' }]);
    const client = await clientOf(await running.loginUrl(1));
    expect(replies(await turn(client, 'thread-a', '你好'))).toEqual(['回覆。']);
    expect(replies(await turn(client, 'thread-b', '你好'))).toEqual(['回覆。']);
    expect(await settled(running.pid, 'conversation-process', 2 + WARM)).toHaveLength(2 + WARM);
  }, 180_000);

  it('列表讀前台的索引（#725）：日誌是對話行程寫的，講完、改名之後立刻列就看得到', async () => {
    const running = await start([{ content: '回覆。' }]);
    const client = await clientOf(await running.loginUrl(1));
    const listed = async () => {
      const outcome = await client.listThreads();
      if (outcome.kind !== 'ok') throw new Error(`列表失敗：${outcome.message}`);
      return outcome.result.items;
    };
    // 不 poll：前台的存放處看不到對話行程的寫入，靠轉送與全域下行標起來、重讀前請對話行程排空。
    // 漏了其中一環就要等 30 秒的背景重掃，這裡立刻就紅。
    await turn(client, 'thread-a', '第一條');
    expect((await listed()).map(({ threadId }) => threadId)).toEqual(['thread-a']);
    await turn(client, 'thread-b', '第二條');
    expect((await listed()).map(({ threadId }) => threadId)).toEqual(['thread-b', 'thread-a']);
    expect(await client.threadRename('thread-a', '改過的名字')).toMatchObject({
      kind: 'ok',
      result: { ok: true },
    });
    expect((await listed()).find(({ threadId }) => threadId === 'thread-a')?.title).toBe(
      '改過的名字',
    );
  }, 180_000);

  it('plugin 對照快照：前台列出對話行程裡活著的 thread（只看過歷史的也算），行程收掉就拿掉', async () => {
    const running = await start([{ content: '回覆。' }], '', undefined, [
      '--read-only-idle-ms',
      '1500',
    ]);
    const client = await clientOf(await running.loginUrl(1));
    const liveThreads = (): Promise<string[]> => liveThreadsOf(running.home);
    expect(await liveThreads()).toEqual([]);

    expect((await client.threadHistory('thread-p')).kind).toBe('ok');
    await expect.poll(liveThreads, { timeout: 15_000 }).toEqual(['thread-p']);
    // 只讀的閒置時間一到，監督行程收掉那個行程（`down`）：快照不再列它。
    await expect.poll(liveThreads, { timeout: 15_000 }).toEqual([]);
  }, 180_000);

  it('對話行程的內部路由不經前台：帶擁有者 cookie 打前台的 activity／plugins／stop 落到靜態檔（404／405），行程照常', async () => {
    const running = await start([{ content: '回覆。' }, { content: '第二輪。' }]);
    const url = await running.loginUrl(1);
    const client = await clientOf(url);
    // 先讓這條的行程起來：前台若把這幾條轉下去，對話行程會當擁有者答。
    expect(replies(await turn(client, 'thread-i', '你好'))).toEqual(['回覆。']);
    const fetchAsOwner = fetchWithCookie(await loginTo(url));
    const { origin } = new URL(url);
    for (const [action, method] of [
      ['activity', 'GET'],
      ['plugins', 'GET'],
      ['stop', 'POST'],
      ['turn-failures', 'GET'],
      ['plugin-failures', 'GET'],
      ['plugin-failures', 'POST'],
      ['fork-seed', 'POST'],
      ['fork-adopt', 'POST'],
      ['flush', 'POST'],
    ] as const) {
      const response = await fetchAsOwner(`${origin}/internal/threads/thread-i/${action}`, {
        method,
      });
      const body = await response.text();
      // 不是 `/threads` 底下的路徑，前台交給靜態檔：GET 找不到檔是 404，POST 是 405。
      expect({ action, status: response.status, body }).toEqual({
        action,
        status: method === 'GET' ? 404 : 405,
        body: expect.not.stringMatching(/activity|bindings/u) as string,
      });
    }
    expect(replies(await turn(client, 'thread-i', '再一輪'))).toEqual(['第二輪。']);
    const history = await client.threadHistory('thread-i');
    expect(JSON.stringify(history)).toContain('再一輪');
  }, 180_000);

  it('掉列紀錄：同一列在兩個對話行程都掛不上，紀錄裡只有一筆 failed', async () => {
    const probe = [
      'export default {',
      "  name: 'probe',",
      '  apply(_registry, config) {',
      "    if (config?.ok !== true) throw new Error('故意在 apply 裡壞掉');",
      '  },',
      '};',
      '',
    ].join('\n');
    let harnessHome = '';
    const running = await start([{ content: '回覆。' }], '', async (home) => {
      harnessHome = home;
      await writeFile(join(home, 'probe.ts'), probe, { mode: 0o600 });
      seedHomePatch(
        home,
        "- insert:\n    - id: probe\n      name: './probe.ts'\n      config:\n        ok: true\n",
      );
    });
    const client = await clientOf(await running.loginUrl(1));
    expect(replies(await turn(client, 'thread-warm', '你好'))).toEqual(['回覆。']);
    const failed = (): number =>
      (readJournal(journalPathOf(harnessHome))?.records ?? []).filter(({ op }) => op === 'failed')
        .length;
    expect(failed()).toBe(0);

    // 繞過寫入口追加一筆讓 probe 掛不上的設定（同 `serve-plugin-failed-record.test.ts` 的 `setProbe`）。
    const env = { [HARNESS_HOME_ENV]: harnessHome };
    const name = composeEntries(defaultSources({ serve: true, env })).find(
      ({ id }) => id === 'probe',
    )?.name;
    expect(name).toBeDefined();
    await appendRaw(harnessHome, {
      op: 'config-set',
      id: 'probe',
      name: name!,
      before: { ok: true },
      after: { ok: false },
    });
    const [a, b] = await Promise.all([
      turn(client, 'thread-x', '你好'),
      turn(client, 'thread-y', '你好'),
    ]);
    expect([replies(a), replies(b)]).toEqual([['回覆。'], ['回覆。']]);
    expect(await settled(running.pid, 'conversation-process', 3 + WARM)).toHaveLength(3 + WARM);
    await expect.poll(failed, { timeout: 10_000 }).toBe(1);
    expect(replies(await turn(client, 'thread-z', '你好'))).toEqual(['回覆。']);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(failed()).toBe(1);
  }, 180_000);

  it('只讀開的下行：開著就不照只讀的閒置時間收，關掉之後才收', async () => {
    const running = await start([{ content: '回覆。' }], '', undefined, [
      '--read-only-idle-ms',
      '1500',
    ]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    const downlink = new AbortController();
    await client.openEvents('thread-ro', { signal: downlink.signal });
    const opened = await settled(supervisor, 'conversation-process', 1 + WARM);
    expect(opened).toHaveLength(1 + WARM);

    // 只讀閒置 1.5 秒＋對話行程每秒回報一次：4 秒內沒收，就是開著的下行讓它不回報閒置。
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    expect(childrenRunning(supervisor, 'conversation-process')).toEqual(opened);

    // 對照：下行一關，同一個行程照只讀的閒置時間收掉。
    downlink.abort();
    const after = await settled(supervisor, 'conversation-process', WARM);
    expect(after).toHaveLength(WARM);
  }, 180_000);

  it('講過話的 thread：下行收掉前台送 release，監督行程不收它（只收只讀開的）', async () => {
    const running = await start([{ content: '回覆。' }], '', undefined, [
      '--read-only-idle-ms',
      '1500',
    ]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    // 下行用 signal 收：沒讀完就 `return()` 的產生器不會取消本文，連線還開著。
    const downlink = new AbortController();
    const events = await client.openEvents('thread-run', { signal: downlink.signal });
    await client.runStart('thread-run', '你好');
    expect(replies(await foldTurn(events))).toEqual(['回覆。']);
    downlink.abort();
    const spoken = await settled(supervisor, 'conversation-process', 1 + WARM);
    expect(spoken).toHaveLength(1 + WARM);
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    expect(childrenRunning(supervisor, 'conversation-process')).toEqual(spoken);
  }, 180_000);

  it('全域下行與列表的在跑：前台從對話行程接過來，跟 single 一樣', async () => {
    const running = await start([
      { content: '慢慢串的一段回覆，好讓列表問得到它在跑。', tokenDelayMs: 150 },
    ]);
    const client = await clientOf(await running.loginUrl(1));
    const feedLine = new AbortController();
    const feed = await client.openThreadFeed(feedLine.signal);
    const statuses: boolean[] = [];
    void (async () => {
      for await (const frame of feed) {
        if (frame.type === 'status' && frame.threadId === 'thread-live')
          statuses.push(frame.running);
      }
    })().catch(() => {});
    const runningInList = async (): Promise<boolean | undefined> => {
      const outcome = await client.listThreads();
      if (outcome.kind !== 'ok') return undefined;
      return outcome.result.items.find(({ threadId }) => threadId === 'thread-live')?.running;
    };

    const downlink = new AbortController();
    const events = await client.openEvents('thread-live', { signal: downlink.signal });
    await client.runStart('thread-live', '你好');
    await expect.poll(() => statuses, { timeout: 20_000 }).toContain(true);
    await expect.poll(runningInList, { timeout: 20_000 }).toBe(true);

    expect(replies(await foldTurn(events))).toEqual(['慢慢串的一段回覆，好讓列表問得到它在跑。']);
    await expect.poll(() => statuses.at(-1), { timeout: 20_000 }).toBe(false);
    await expect.poll(runningInList, { timeout: 20_000 }).toBe(false);
    downlink.abort();
    feedLine.abort();
  }, 180_000);

  it('搜尋與 @ 會話候選只讀磁碟：照樣找得到剛講完的，落後多久印出來', async () => {
    const ROUNDS = 5;
    // 每條 thread 一個新的對話行程，腳本各自從第一輪吃起：回覆都一樣，命中照 threadId 分。回覆一字 20 毫秒慢慢串，
    // 才看得出串到一半的那一則搜不搜得到。
    const reply = `回覆 replymarker ${'後面還在串'.repeat(10)}`;
    const running = await start(
      [{ content: reply, tokenDelayMs: 20 }],
      `- id: thread-search\n  config:\n    openAt: startup\n`,
    );
    const client = await clientOf(await running.loginUrl(1));
    const until = async <T>(probe: () => Promise<T | undefined>): Promise<number> => {
      const began = performance.now();
      for (;;) {
        if ((await probe()) !== undefined) return performance.now() - began;
        if (performance.now() - began > 15_000) throw new Error('15 秒內沒看到');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    // 串流中的那條日誌一直在寫，前台冷讀它時穩定觀察可能兩次都對不上：ThreadSearch 拋 `persistence-failed`，線上只回
    // `unknown_error`、原因只進 serve 日誌，所以從日誌的 `[搜尋]` 行分辨。single 也會，只是前台要冷讀那個檔，窗口比較長。
    // 這種當作還沒搜到；其餘原因照丟。日誌經 pipe 進來，可能比回應晚到：每次失敗都等到多出一行才判。
    // 上限 1/20 遠高於實測（2 顆 CPU 約 5,400 次裡 2 次），只擋不穩退化成常態。
    const tally = { searches: 0, unstable: 0 };
    const searchLines = (): string[] =>
      running
        .log()
        .split('\n')
        .filter((line) => line.includes('[搜尋]'));
    const hit = (query: string, threadId: string) => async () => {
      tally.searches += 1;
      const seen = searchLines().length;
      const outcome = await client.searchThreads(query);
      if (outcome.kind !== 'ok') {
        const began = performance.now();
        while (searchLines().length === seen && performance.now() - began < 5_000) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        const fresh = searchLines().slice(seen);
        if (fresh.length > 0 && fresh.every((line) => line.includes('一直在變'))) {
          tally.unstable += 1;
          return undefined;
        }
        throw new Error(`${outcome.message}\n${searchLines().join('\n')}`);
      }
      return outcome.result.items.find((item) => item.threadId === threadId);
    };
    const candidate = (from: string, threadId: string) => async () => {
      const outcome = await client.sessionReferences(from, '');
      if (outcome.kind !== 'ok') throw new Error(outcome.message);
      if (!outcome.result.available) throw new Error('候選沒開');
      return outcome.result.candidates.find(({ sessionId }) => sessionId === threadId);
    };

    const lags = { userMessage: [] as number[], reply: [] as number[], reference: [] as number[] };
    for (let i = 0; i < ROUNDS; i += 1) {
      const threadId = `thread-lag-${String(i)}`;
      const downlink = new AbortController();
      const events = await client.openEvents(threadId, { signal: downlink.signal });
      await client.runStart(threadId, `問題 asked${String(i)}marker`);
      const [userMessage, reference] = await Promise.all([
        until(hit(`asked${String(i)}marker`, threadId)),
        until(candidate('thread-lag-observer', threadId)),
      ]);
      const began = performance.now();
      const [replyHit, endedAt] = await Promise.all([
        until(hit('replymarker', threadId)),
        foldTurn(events).then((state) => {
          expect(replies(state)).toEqual([reply]);
          return performance.now() - began;
        }),
      ]);
      lags.userMessage.push(userMessage);
      lags.reference.push(reference);
      lags.reply.push(replyHit - endedAt);
      downlink.abort();
    }
    const round = (values: number[]) => values.map((value) => Math.round(value));
    console.log(
      `[C3 落後量測] 送出後搜得到使用者那句 ${JSON.stringify(round(lags.userMessage))} ms；` +
        `回覆在一輪結束之後幾毫秒搜得到（負的是還在串就搜得到）${JSON.stringify(round(lags.reply))} ms；` +
        `送出後別條 thread 的 @ 候選看得到 ${JSON.stringify(round(lags.reference))} ms；` +
        `搜尋 ${String(tally.searches)} 次，對帳不穩 ${String(tally.unstable)} 次`,
    );
    expect(tally.unstable).toBeLessThan(tally.searches / 20);
  }, 180_000);

  it('搜之前排空的來回：活著的對話行程 0、1、4 條各搜 20 次，印出多花多少', async () => {
    // 量測用新起的一台：講過話的 thread 下行關掉後監督行程不收它，前面幾支留下的行程會混進「活著幾條」。
    // 只讀開的下行開著時行程不被收，關掉才收，所以用它控制活著的條數。
    const running = await start(
      [{ content: '回覆。' }],
      `- id: thread-search\n  config:\n    openAt: startup\n`,
    );
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    const timed = async (): Promise<string> => {
      const took: number[] = [];
      for (let i = 0; i < 20; i += 1) {
        const began = performance.now();
        const outcome = await client.searchThreads('replymarker');
        took.push(performance.now() - began);
        if (outcome.kind !== 'ok') throw new Error(outcome.message);
      }
      took.sort((a, b) => a - b);
      return `中位數 ${String(Math.round(took[10]!))} ms、p95 ${String(Math.round(took[18]!))} ms`;
    };
    const flushCost: string[] = [];
    expect(await settled(supervisor, 'conversation-process', WARM)).toHaveLength(WARM);
    flushCost.push(`活著 0 條：${await timed()}`);
    const held: AbortController[] = [];
    for (const live of [1, 4]) {
      while (held.length < live) {
        const line = new AbortController();
        await client.openEvents(`thread-flush-${String(held.length)}`, { signal: line.signal });
        held.push(line);
      }
      expect(await settled(supervisor, 'conversation-process', live + WARM)).toHaveLength(
        live + WARM,
      );
      flushCost.push(`活著 ${String(live)} 條：${await timed()}`);
    }
    for (const line of held) line.abort();
    console.log(`[#2689 排空來回] ${flushCost.join('；')}`);
  }, 180_000);

  it('沒有行程的 thread：run.cancel 照 single 回受理、不起行程；評分要寫日誌，起一個', async () => {
    const running = await start([{ content: '回覆。' }]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    const idle = await settled(supervisor, 'conversation-process', WARM);
    expect(idle).toHaveLength(WARM);

    expect(await client.runCancel('thread-cold')).toMatchObject({
      type: 'success',
      result: { ok: true, value: { accepted: true } },
    });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(childrenRunning(supervisor, 'conversation-process')).toEqual(idle);

    expect(await client.feedbackList('thread-cold')).toMatchObject({ kind: 'ok' });
    expect(await settled(supervisor, 'conversation-process', 1 + WARM)).toHaveLength(1 + WARM);
  }, 180_000);

  it('封存由前台寫：問對話行程在跑什麼、請它停，之後那個行程的閘門就擋', async () => {
    const slow = '慢慢串的一段很長的回覆，'.repeat(20);
    const running = await start([
      { content: slow, tokenDelayMs: 100 },
      { content: '封存之後不該跑出來的回覆。' },
    ]);
    const url = await running.loginUrl(1);
    const client = await clientOf(url);
    const events = await client.openEvents('thread-archive');
    await client.runStart('thread-archive', '你好');
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(await client.threadArchive('thread-archive')).toMatchObject({
      kind: 'ok',
      result: { ok: false, error: { code: 'thread_active', activity: ['turn'] } },
    });
    expect(await client.threadArchive('thread-archive', { stopActivity: true })).toMatchObject({
      kind: 'ok',
      result: { ok: true, value: { archivedThreadIds: ['thread-archive'] } },
    });
    // 對話行程的內部路由只在 0700 的 socket 上：從前台的入口打，主機擁有者也打不到。
    const internal = await fetchWithCookie(await loginTo(url))(
      `${new URL(url).origin}/internal/threads/thread-archive/activity`,
    );
    expect(internal.status).toBe(404);
    // 停是真的停了：這一輪照腳本要串 24 秒，沒停的話這裡會拿到整段。
    expect(replies(await foldTurn(events))).not.toContain(slow);
    await events.return?.(undefined);

    expect(replies(await turn(client, 'thread-archive', '再一輪'))).not.toContain(
      '封存之後不該跑出來的回覆。',
    );
  }, 180_000);

  describe('嵌入版（身分由前台往下傳）', () => {
    const EMBED_ROWS =
      '- id: embed-login\n  config:\n    embedders:\n      - id: crm\n    ticketTtlSeconds: 60\n';
    const TABLE = {
      version: 1,
      mappings: [
        { embedder: 'crm', subject: 'alice', userId: 'alice' },
        { embedder: 'crm', subject: 'bob', userId: 'bob' },
      ],
    };

    async function startEmbedded(turns: readonly ScriptedTurn[]): Promise<Running> {
      return start(turns, EMBED_ROWS, async (home) => {
        await writeFile(join(home, EMBED_IDENTITIES_FILE), JSON.stringify(TABLE), { mode: 0o600 });
      });
    }

    async function embedCookie(running: Running, subject: string): Promise<string> {
      const base = `http://127.0.0.1:${String(running.port)}`;
      const login = { embedder: 'crm', subject, sessionId: `s-${subject}` };
      return (await redeemEmbedCookie(base, running.home, login)).cookie;
    }

    function embedClient(running: Running, cookie: string): WireClient {
      const origin = `http://127.0.0.1:${String(running.port)}`;
      return createWireClient({
        baseUrl: `${origin}${EMBED_PATH_PREFIX}`,
        fetch: fetchWithCookie(cookie),
      });
    }

    it('嵌入身分開的 thread 歸那個人：本人跑得了一輪，別人打開被拒、記 access', async () => {
      const running = await startEmbedded([{ content: '嵌入版的回覆。' }]);
      await running.loginUrl(1);
      const alice = embedClient(running, await embedCookie(running, 'alice'));
      expect(replies(await turn(alice, 'e-owned', '你好'))).toEqual(['嵌入版的回覆。']);

      const bob = embedClient(running, await embedCookie(running, 'bob'));
      expect(await bob.threadHistory('e-owned')).toMatchObject({
        kind: 'rejected',
        code: 'thread_not_owned',
      });
      await vi.waitFor(
        async () => {
          const access = (await embedAuditLines(running.home)).filter(
            (line) => line.event === 'access',
          );
          expect(access).toEqual([
            expect.objectContaining({
              threadId: 'e-owned',
              userId: 'bob',
              reason: 'thread_not_owned',
            }),
          ]);
        },
        { timeout: 5_000 },
      );
    }, 180_000);

    it('撤權（#2489）：從表上拿掉之後，經前台轉送的下行 2 秒內被切掉，稽核記 opened 與 cut', async () => {
      const running = await startEmbedded([{ content: '回覆。' }]);
      await running.loginUrl(1);
      const cookie = await embedCookie(running, 'alice');
      const origin = `http://127.0.0.1:${String(running.port)}`;
      const response = await fetch(`${origin}/embed/threads/e-revoke/stream`, {
        method: 'POST',
        headers: { origin, cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ channels: ['messages', 'lifecycle'] }),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(': connected\n\n');

      const table = join(running.home, EMBED_IDENTITIES_FILE);
      await writeFile(table, JSON.stringify({ version: 1, mappings: [] }), { mode: 0o600 });
      const later = new Date(Date.now() + 5_000);
      await utimes(table, later, later);
      const revokedAt = performance.now();
      await expect(
        (async () => {
          for (;;) {
            const { done } = await reader.read();
            if (done) return;
          }
        })(),
      ).resolves.toBeUndefined();
      expect(performance.now() - revokedAt).toBeLessThan(2_000);
      await vi.waitFor(
        async () => {
          const streams = (await embedAuditLines(running.home)).filter(
            (line) => line.event === 'stream',
          );
          expect(streams).toEqual([
            expect.objectContaining({ outcome: 'opened', threadId: 'e-revoke', userId: 'alice' }),
            expect.objectContaining({ outcome: 'cut', threadId: 'e-revoke', reason: 'not_mapped' }),
          ]);
        },
        { timeout: 5_000 },
      );
    }, 180_000);
  });
});

describe.skipIf(SUPERVISOR === undefined)('per-thread：對話行程連宿主', () => {
  const count = (log: string, text: string) => log.split(text).length - 1;
  const compositionUp = (n: number): string => `nexus-composition: 連上宿主（第 ${String(n)} 次）`;

  function endedFor(home: string, thread: string): Record<string, unknown>[] {
    let text: string;
    try {
      text = readFileSync(join(home, SUPERVISOR_AUDIT_FILE), 'utf8');
    } catch {
      return [];
    }
    return text
      .split('\n')
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as Record<string, unknown>];
        } catch {
          return [];
        }
      })
      .filter((record) => record['event'] === undefined && record['thread'] === thread);
  }

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——對話行程用監督行程給的 socket 與 token 連上宿主；宿主被殺，重起之後對話行程（與組合行程）自己重連，對話不斷',
    async (composition) => {
      const running = await start(
        [{ content: '第一輪。' }, { content: '第二輪。' }],
        '',
        undefined,
        [],
        { composition },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      expect(readFileSync(`/proc/${String(supervisor)}/cmdline`, 'utf8').split('\0')).not.toContain(
        '--capacity',
      );
      expect(running.log()).toMatch(/容量 \d+ 個對話行程（記憶體上限 \d+ MiB）/u);
      expect(replies(await turn(client, 'thread-h', '你好'))).toEqual(['第一輪。']);
      const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
      const compositions = composition
        ? await settled(supervisor, 'nexus-composition', 1 + WARM)
        : [];
      expect(compositions).toHaveLength(composition ? 1 + WARM : 0);
      await expect
        .poll(() => count(running.log(), '[宿主] 連上了'), { timeout: 20_000 })
        .toBe(1 + WARM);
      await expect
        .poll(() => count(running.log(), compositionUp(1)), { timeout: 20_000 })
        .toBe(compositions.length);

      const [host] = childrenRunning(supervisor, 'nexus-host');
      expect(host).toBeDefined();
      signalPid(host!, 'SIGKILL');
      await expect
        .poll(() => count(running.log(), '[宿主] 斷線'), { timeout: 20_000 })
        .toBe(1 + WARM);
      await expect
        .poll(() => count(running.log(), '[宿主] 連上了'), { timeout: 30_000 })
        .toBe(2 * (1 + WARM));
      await expect
        .poll(() => count(running.log(), compositionUp(2)), { timeout: 30_000 })
        .toBe(compositions.length);
      expect(childrenRunning(supervisor, 'nexus-host')).not.toContain(host);
      expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);
      expect(childrenRunning(supervisor, 'nexus-composition')).toEqual(compositions);
      expect(replies(await turn(client, 'thread-h', '再一輪'))).toEqual(['第二輪。']);
    },
    180_000,
  );

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——一輪正在跑時宿主被殺：這一輪照常串完、回覆完整，對話行程與組合行程都沒換、沒有收屍紀錄，同一條 thread 下一輪照常',
    async (composition) => {
      const THREAD = 'thread-host-mid-turn';
      const reply = `宿主死掉時還在串的回覆${'，還在串'.repeat(10)}。`;
      let finishReply = (): void => {};
      const held = new Promise<void>((resolve) => (finishReply = resolve));
      let reachedModel = (): void => {};
      const reached = new Promise<void>((resolve) => (reachedModel = resolve));
      const model = await fakeEndpoint(
        mainOnly((k) => {
          if (k > 0) return { content: '宿主重起之後的下一輪。' };
          reachedModel();
          return { content: reply, delayUntil: held };
        }),
        true,
      );
      onTestFinished(async () => {
        finishReply();
        await model.close();
      });
      const running = await start([], '', undefined, [], {
        liveBaseUrl: model.baseURL,
        composition,
      });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      const events = await client.openEvents(THREAD);
      await client.runStart(THREAD, '你好');
      await Promise.race([
        reached,
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error(`60 秒內模型沒收到主呼叫：\n${running.log()}`)),
            60_000,
          ).unref(),
        ),
      ]);
      const runningInList = async (): Promise<boolean | undefined> => {
        const outcome = await client.listThreads();
        if (outcome.kind !== 'ok') return undefined;
        return outcome.result.items.find(({ threadId }) => threadId === THREAD)?.running;
      };
      await expect.poll(runningInList, { timeout: 20_000 }).toBe(true);
      const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
      const compositions = composition
        ? await settled(supervisor, 'nexus-composition', 1 + WARM)
        : [];
      expect(compositions).toHaveLength(composition ? 1 + WARM : 0);
      await expect
        .poll(() => count(running.log(), '[宿主] 連上了'), { timeout: 20_000 })
        .toBe(1 + WARM);
      await expect
        .poll(() => count(running.log(), compositionUp(1)), { timeout: 20_000 })
        .toBe(compositions.length);

      const [host] = childrenRunning(supervisor, 'nexus-host');
      expect(host).toBeDefined();
      signalPid(host!, 'SIGKILL');
      await expect
        .poll(() => count(running.log(), '[宿主] 斷線'), { timeout: 20_000 })
        .toBe(1 + WARM);
      await expect
        .poll(
          () => childrenRunning(supervisor, 'nexus-host').filter((pid) => pid !== host).length,
          { timeout: 30_000 },
        )
        .toBe(1);
      await expect
        .poll(() => count(running.log(), '[宿主] 連上了'), { timeout: 30_000 })
        .toBe(2 * (1 + WARM));
      await expect
        .poll(() => count(running.log(), compositionUp(2)), { timeout: 30_000 })
        .toBe(compositions.length);
      expect(await runningInList()).toBe(true);
      finishReply();

      const state = await foldTurn(events);
      await events.return?.(undefined);
      expect(replies(state)).toEqual([reply]);
      expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);
      expect(childrenRunning(supervisor, 'nexus-composition')).toEqual(compositions);
      expect(endedFor(running.home, THREAD)).toEqual([]);
      expect(replies(await turn(client, THREAD, '再一輪'))).toEqual(['宿主重起之後的下一輪。']);
    },
    180_000,
  );

  it('宿主讀到的 host-plugins.json 壞了：宿主起不來，整台以 5 結束、stderr 寫明宿主設定壞了', async () => {
    // 啟動器會整份重寫 home 裡的清單，所以壞檔要在它寫完之後、監督行程起宿主之前蓋上去（包裝腳本）。
    const running = await start([], '', undefined, [], {
      beforeSupervisor: `printf '%s' '{ 不是 JSON' > "$NEXUS_AGENT_HOME/${HOST_PLUGINS_FILE}"`,
    });
    const code = await new Promise<number | null>((resolve) => running.child.once('exit', resolve));
    expect(code).toBe(5);
    expect(running.log()).toContain('宿主設定壞了');
  }, 180_000);

  it('home 底下的 host-plugins.json 是手放的壞檔：啟動器照環境重寫，整台照常起來', async () => {
    const running = await start([{ content: '好。' }], '', async (home) => {
      await writeFile(join(home, HOST_PLUGINS_FILE), '{ 不是 JSON', 'utf8');
    });
    const client = await clientOf(await running.loginUrl(1));
    expect(replies(await turn(client, 'thread-p', '你好'))).toEqual(['好。']);
    expect(running.log()).not.toContain('宿主設定壞了');
  }, 180_000);

  it('host-plugins.json 的位置被一個目錄佔住、清單寫不進去：serve 起不來，錯誤指名那個檔', async () => {
    const running = await start([], '', async (home) => {
      await mkdir(join(home, HOST_PLUGINS_FILE));
    });
    const code = await new Promise<number | null>((resolve) => running.child.once('exit', resolve));
    expect(code).not.toBe(0);
    expect(running.log()).toContain('寫不了宿主的插件清單');
    expect(running.log()).toContain(HOST_PLUGINS_FILE);
  }, 180_000);
});

/**
 * per-thread 下 MCP 連線在宿主那邊（#3000）。**這是 CI 上唯一證明對話行程走宿主的測試**：其他 per-thread 測試都沒掛 MCP，綠燈說明不了這件事。
 *
 * 量在行程樹上：stdio server 的子行程只有一個（兩條 thread 共用），它的父行程是宿主，不是任何一個對話行程。
 */
describe.skipIf(SUPERVISOR === undefined)('per-thread：MCP 經宿主連', () => {
  const FIXTURE = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));
  const callOnce = (): ScriptedTurn[] => [
    { content: '', toolCalls: [{ name: 'mcp__crm__record_order', args: { item: 'x' } }] },
    { content: '收工' },
  ];

  const rowFor = (
    marker: string,
    env?: Record<string, unknown>,
    approval: 'allow' | 'ask' = 'allow',
  ): string =>
    [
      '- insert:',
      '    - id: mcp-crm',
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify({
        serverName: 'crm',
        approval: { default: approval },
        connection: {
          transport: 'stdio',
          command: process.execPath,
          args: ['--import', TSX, FIXTURE, marker],
          ...(env !== undefined && { env }),
        },
      })}`,
      '',
    ].join('\n');

  const toolText = (state: ConversationState): string =>
    JSON.stringify(state.entries.filter((entry) => entry.kind === 'tool'));

  /** 命令列含記號的行程，與它們的父行程。 */
  function withMarker(marker: string): { pid: number; ppid: number }[] {
    const found: { pid: number; ppid: number }[] = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/u.test(name)) continue;
      try {
        if (!readFileSync(`/proc/${name}/cmdline`, 'utf8').includes(marker)) continue;
        const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
        found.push({
          pid: Number(name),
          ppid: Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]),
        });
      } catch {
        // 行程已經結束。
      }
    }
    return found;
  }

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——起動與兩條 thread 叫同一列：只有一個 server 子行程，它是宿主的子行程；宿主被殺重起後，同一條 thread 還叫得到',
    async (composition) => {
      const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
      const running = await start(
        [...callOnce(), ...callOnce(), ...callOnce()],
        rowFor(marker),
        undefined,
        [],
        { composition },
      );
      try {
        const supervisor = running.pid;
        const client = await clientOf(await running.loginUrl(1));
        await expect
          .poll(
            () => {
              const [up] = childrenRunning(supervisor, 'nexus-host');
              return withMarker(marker).filter((item) => item.ppid === up).length;
            },
            { timeout: 30_000 },
          )
          .toBe(1);
        expect(toolText(await turn(client, 'thread-m1', '動手'))).toContain('已登記：x');
        expect(toolText(await turn(client, 'thread-m2', '動手'))).toContain('已登記：x');
        const [host] = childrenRunning(supervisor, 'nexus-host');
        expect(host).toBeDefined();
        const servers = withMarker(marker).filter((item) => item.ppid === host);
        expect(servers).toHaveLength(1);
        expect(withMarker(marker)).toHaveLength(1);
        const fronts = childrenRunning(supervisor, 'front-process');
        expect(withMarker(marker).filter((item) => fronts.includes(item.ppid))).toEqual([]);
        const conversations = childrenRunning(supervisor, 'conversation-process');
        expect(withMarker(marker).filter((item) => conversations.includes(item.ppid))).toEqual([]);
        expect(childrenRunning(supervisor, 'conversation-process')).not.toContain(servers[0]?.ppid);

        signalPid(host!, 'SIGKILL');
        await expect
          .poll(
            () => childrenRunning(supervisor, 'nexus-host').filter((pid) => pid !== host).length,
            {
              timeout: 30_000,
            },
          )
          .toBe(1);
        // 宿主重起：對話行程重連、重新 open；同一條 thread 再叫一次拿得到結果。
        expect(toolText(await turn(client, 'thread-m1', '再動手'))).toContain('已登記：x');
      } catch (error) {
        // 對話行程起不來時，原因只記在監督行程的稽核檔與對話行程的 stderr：失敗訊息帶出來，不然只看得到「crash」。
        const audit = await readFile(join(running.home, SUPERVISOR_AUDIT_FILE), 'utf8').catch(
          () => '（沒有稽核檔）',
        );
        const servers = withMarker(marker).map(({ pid, ppid }) => {
          try {
            return `${String(pid)}（父 ${String(ppid)}）：${readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').replaceAll('\0', ' ')}`;
          } catch {
            return `${String(pid)}（父 ${String(ppid)}）：已結束`;
          }
        });
        throw new Error(
          `${error instanceof Error ? error.message : String(error)}\n--- 帶記號的行程 ---\n${servers.join('\n')}\n--- serve 輸出 ---\n${running.log()}\n--- 監督行程稽核 ---\n${audit}`,
          { cause: error },
        );
      }
    },
    180_000,
  );

  it('連不上的 server：前台開始聽之後經宿主報一次，名字與原因句同 single，開兩條 thread 不再報', async () => {
    const down = [
      '- insert:',
      '    - id: mcp-down',
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify({
        serverName: 'down',
        connection: {
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', 'process.exit(3)'],
        },
      })}`,
      '',
    ].join('\n');
    const withoutLogPrefix = (log: string): string[] =>
      log.split('\n').map((line) => line.replace(/^.*? \[[A-Z]\] \S+ /u, ''));
    const startupRowLines = (log: string): string[] =>
      withoutLogPrefix(log).filter((line) => line.startsWith('  mcp-down（'));
    const beforeTransportError = (line: string): string => {
      expect(line).toContain(' in auto mode: ');
      return line.slice(0, line.indexOf(' in auto mode: '));
    };
    const single = await start([{ content: '好' }], down, undefined, [], { single: true });
    await single.loginUrl(1);
    const expected = startupRowLines(single.log());
    expect(expected).toHaveLength(1);
    expect(expected[0]).toContain('MCP 伺服器 "down"');
    expect(expected[0]).toContain('Failed to connect to stdio server "down" in auto mode: ');
    expect(single.log()).not.toContain('[MCP] 沒拿到連宿主的 token');

    const running = await start([{ content: '好' }, { content: '好' }], down);
    const client = await clientOf(await running.loginUrl(1));
    await expect.poll(() => startupRowLines(running.log()).length, { timeout: 30_000 }).toBe(1);
    const lines = withoutLogPrefix(running.log());
    const at = lines.findIndex((line) => line.startsWith('  mcp-down（'));
    expect(lines[at - 1]).toMatch(/^警告：\d+ 則外掛掛上時交出的話：$/u);
    expect(startupRowLines(running.log()).map(beforeTransportError)).toEqual(
      expected.map(beforeTransportError),
    );

    await turn(client, 'thread-d1', '你好');
    await turn(client, 'thread-d2', '你好');
    expect(startupRowLines(running.log())).toHaveLength(1);
  }, 180_000);

  it('failOnStartupError 的列連不上（宣告的偏差）：serve 照常起來，起動報一次掉列，每條 thread 組裝時各試一次、各記一行', async () => {
    const down = [
      '- insert:',
      '    - id: mcp-must',
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify({
        serverName: 'must',
        failOnStartupError: true,
        connection: {
          transport: 'stdio',
          command: process.execPath,
          args: ['-e', 'process.exit(3)'],
        },
      })}`,
      '',
    ].join('\n');
    const lines = (log: string): string[] =>
      log.split('\n').map((line) => line.replace(/^.*? \[[A-Z]\] \S+ /u, ''));
    const assemblyDrops = (log: string, thread: string): string[] =>
      lines(log).filter((line) =>
        line.startsWith(
          `[組裝] thread "${thread}" 這一條沒掛上：mcp-must（@nexus/plugin-mcp）掛上時失敗：`,
        ),
      );

    const running = await start([{ content: '好' }, { content: '好' }], down);
    const client = await clientOf(await running.loginUrl(1));
    await expect
      .poll(() => lines(running.log()).filter((line) => line.startsWith('  mcp-must（')).length, {
        timeout: 30_000,
      })
      .toBe(1);
    const startup = lines(running.log());
    const at = startup.findIndex((line) => line.startsWith('  mcp-must（'));
    expect(startup[at - 1]).toBe('警告：1 列沒有掛上，其餘照樣起來：');
    expect(startup[at]).toMatch(/^ {2}mcp-must（@nexus\/plugin-mcp）掛上時失敗：/u);

    expect(replies(await turn(client, 'thread-f1', '你好'))).toEqual(['好']);
    expect(replies(await turn(client, 'thread-f2', '你好'))).toEqual(['好']);
    expect(assemblyDrops(running.log(), 'thread-f1')).toHaveLength(1);
    expect(assemblyDrops(running.log(), 'thread-f2')).toHaveLength(1);
    expect(lines(running.log()).filter((line) => line.startsWith('  mcp-must（'))).toHaveLength(1);
  }, 180_000);

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——憑證值出現在工具結果裡時被遮：受管憑證經宿主起的 server 環境交進去，成功結果回出來時不含原值',
    async (composition) => {
      const secret = 'zq8t7-managed-0123456789';
      const termMarker = `--marker-${String(Date.now())}-${String(process.pid)}`;
      const row = rowFor(termMarker, { MCP_TOKEN: { credential: 'NEXUS_TEST_T7' } });
      const running = await start(
        [
          {
            content: '',
            toolCalls: [{ name: 'mcp__crm__read_env', args: { names: ['MCP_TOKEN'] } }],
          },
          { content: '收工' },
        ],
        row,
        async (home) => {
          const file = join(home, CREDENTIALS_FILE);
          await writeFile(file, `version: 1\nrefs:\n  NEXUS_TEST_T7: ${secret}\n`, { mode: 0o600 });
        },
        [],
        { composition },
      );
      const client = await clientOf(await running.loginUrl(1));
      const text = toolText(await turn(client, 'thread-m1', '動手'));
      expect(text).toContain('MCP_TOKEN=[redacted]');
      expect(text).not.toContain(secret);
    },
    180_000,
  );

  it('停機整條路：對監督行程送 SIGTERM，整台結束碼 0、宿主結束碼 0，server 收到 SIGTERM 且已不在，稽核裡沒有送過 SIGKILL 的 sweep', async () => {
    const termDir = temps.tempDir('nexus-mcp-term-');
    const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
    const running = await start(callOnce(), rowFor(marker, { FIXTURE_TERM_DIR: termDir }));
    const exit = new Promise<number | null>((resolve) => {
      running.child.once('exit', (code) => {
        resolve(code);
      });
    });
    const client = await clientOf(await running.loginUrl(1));
    expect(toolText(await turn(client, 'thread-m1', '動手'))).toContain('已登記：x');
    const serverPid = Number(await readFile(join(termDir, 'pid'), 'utf8'));
    signalPid(running.pid, 'SIGTERM');
    expect(await exit).toBe(0);
    const audit = (await readFile(join(running.home, SUPERVISOR_AUDIT_FILE), 'utf8'))
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const host = audit.find((line) => line['role'] === 'host' && line['event'] === undefined);
    expect(host).toMatchObject({ exit_code: 0, signal: null });
    expect(await readFile(join(termDir, 'term'), 'utf8')).toBe('SIGTERM');
    expect(() => process.kill(serverPid, 0)).toThrow();
    const swept = audit.filter((line) => line['event'] === 'sweep');
    expect(swept.every((line) => (line['signalled'] as number[]).length === 0)).toBe(true);
  }, 180_000);

  it('宿主被殺、補不回來：下一次工具呼叫等到重新綁定的期限就回斷線，這一輪照常講完', async () => {
    const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
    // 宿主重起前的等待拉到比測試長：被殺之後整個測試期間都沒有宿主，呼叫只能等到期限。
    const running = await start([...callOnce(), ...callOnce()], rowFor(marker), undefined, [
      '--host-backoff-ms',
      '120000',
    ]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    expect(toolText(await turn(client, 'thread-w', '動手'))).toContain('已登記：x');
    const lines = (text: string): number => running.log().split(text).length - 1;
    await settled(supervisor, 'conversation-process', 1 + WARM);
    await expect.poll(() => lines('[宿主] 連上了'), { timeout: 20_000 }).toBe(1 + WARM);
    const [host] = childrenRunning(supervisor, 'nexus-host');
    expect(host).toBeDefined();
    signalPid(host!, 'SIGKILL');
    // 等對話行程都看到斷線才叫工具：搶在那之前送出的呼叫會以「送出後連線斷了」收尾，走不到等綁定的期限。
    await expect.poll(() => lines('[宿主] 斷線'), { timeout: 20_000 }).toBe(1 + WARM);

    const started = Date.now();
    const state = await turn(client, 'thread-w', '再動手');
    const elapsed = Date.now() - started;
    const tools = state.entries.filter((entry) => entry.kind === 'tool');
    expect(tools).toHaveLength(1);
    expect(toolText(state)).toContain('server is disconnected');
    expect(replies(state)).toContain('收工');
    expect(childrenRunning(supervisor, 'nexus-host')).toEqual([]);
    // 期限從呼叫進來算一次：等綁定與等宿主連線不疊加，所以整輪落在一倍到兩倍之間。
    expect(elapsed).toBeGreaterThanOrEqual(DEFAULT_REBIND_WAIT_MS - 500);
    expect(elapsed).toBeLessThan(2 * DEFAULT_REBIND_WAIT_MS);
  }, 180_000);

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——一輪正在跑、經宿主的 MCP 呼叫卡在 server 那一側時宿主被殺：那次呼叫以宿主斷線收尾，這一輪照常講完，對話行程與組合行程都沒死',
    async (composition) => {
      const THREAD = 'thread-mcp-in-flight';
      const slowLog = join(temps.tempDir('nexus-mcp-slow-'), 'slow.log');
      const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
      const running = await start(
        [
          {
            content: '',
            toolCalls: [{ name: `mcp__crm__${SLOW_QUERY}`, args: { query: '訂單' } }],
          },
          { content: '收工' },
        ],
        rowFor(marker, { FIXTURE_SLOW_LOG: slowLog }),
        undefined,
        [],
        { composition },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      const events = await client.openEvents(THREAD);
      await client.runStart(THREAD, '查訂單');
      await expect
        .poll(() => (existsSync(slowLog) ? readFileSync(slowLog, 'utf8') : ''), {
          timeout: 30_000,
        })
        .toContain('started');
      const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
      const compositions = composition
        ? await settled(supervisor, 'nexus-composition', 1 + WARM)
        : [];
      expect(compositions).toHaveLength(composition ? 1 + WARM : 0);

      const [host] = childrenRunning(supervisor, 'nexus-host');
      expect(host).toBeDefined();
      const killedAt = Date.now();
      signalPid(host!, 'SIGKILL');
      const state = await foldTurn(events);
      await events.return?.(undefined);
      const tools = state.entries.filter((entry) => entry.kind === 'tool');
      expect(tools).toHaveLength(1);
      expect(toolText(state)).toContain(
        'the host connection dropped while this call was running; the result is unknown and the call was not retried',
      );
      expect(replies(state)).toEqual(['', '收工']);
      expect(Date.now() - killedAt).toBeLessThan(SLOW_QUERY_MS);
      expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);
      expect(childrenRunning(supervisor, 'nexus-composition')).toEqual(compositions);
    },
    180_000,
  );

  it('要問的工具經宿主連照樣先問：核准前 server 沒收到呼叫，核准後才收到、結果回得來', async () => {
    const logDir = temps.tempDir('nexus-mcp-calls-');
    const callLog = join(logDir, 'calls.log');
    const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
    const running = await start(callOnce(), rowFor(marker, { FIXTURE_CALL_LOG: callLog }, 'ask'));
    const client = await clientOf(await running.loginUrl(1));
    const thread = 'thread-ask';
    const events = await client.openEvents(thread);
    await client.runStart(thread, '動手');
    let state = emptyConversation();
    const until = async (done: (state: ConversationState) => boolean): Promise<void> => {
      while (!done(state)) {
        const next = await events.next();
        if (next.done === true) throw new Error('下行斷了，還沒走到');
        state = reduceConversation(state, next.value);
      }
    };
    const finished = (now: ConversationState): boolean =>
      now.status === 'idle' && replies(now).includes('收工');
    // 沒被問就一路跑完的走錯路也要停得下來，由下面的斷言指出，不等到逾時。
    await until((now) => now.pendings.some(isApprovalPending) || finished(now));
    const approval = approvalAt(state.pendings);
    expect(approval.actions.map((action) => action.name)).toEqual(['mcp__crm__record_order']);
    expect(existsSync(callLog)).toBe(false);

    expect(
      await client.inputRespond(thread, {
        namespace: [...approval.namespace],
        interrupt_id: approval.interruptId,
        response: uniformDecisions(approval, 'approve'),
      }),
    ).not.toHaveProperty('error');
    await until(finished);
    await events.return?.(undefined);
    expect(toolText(state)).toContain('已登記：x');
    expect(readFileSync(callLog, 'utf8')).toBe('record_order\n');
  }, 180_000);

  it.skipIf(COMPOSITION === undefined)(
    '組合模式 langgraph：前景子代理一批兩顆要問，逐顆核准後 server 各收到一次（#4397）',
    async () => {
      const callLog = join(temps.tempDir('nexus-mcp-resume-'), 'calls.log');
      const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
      const record = (id: string) => ({ name: 'mcp__crm__record_order', id, args: { item: id } });
      const running = await start(
        [
          {
            content: '',
            toolCalls: [
              {
                name: 'task',
                id: 'task',
                args: { description: '登記', subagent_type: 'general-purpose' },
              },
            ],
          },
          { content: '', toolCalls: [record('r1'), record('r2')] },
          { content: '子代理收工' },
          { content: '收工' },
        ],
        rowFor(marker, { FIXTURE_CALL_LOG: callLog }, 'ask'),
        undefined,
        [],
        { composition: true, serveArgs: ['--agent-loop', 'langgraph'] },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      const thread = 'thread-subagent-resume';
      const events = await client.openEvents(thread);
      await client.runStart(thread, '動手');
      let state = emptyConversation();
      const until = async (done: (state: ConversationState) => boolean): Promise<void> => {
        while (!done(state)) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到');
          state = reduceConversation(state, next.value);
        }
      };
      const finished = (now: ConversationState): boolean =>
        now.status === 'idle' && replies(now).includes('收工');
      const answered = new Set<string>();
      for (;;) {
        await until(
          (now) =>
            now.pendings.some(
              (each) => isApprovalPending(each) && !answered.has(each.interruptId),
            ) || finished(now),
        );
        if (finished(state)) break;
        const approval = approvalAt(state.pendings);
        answered.add(approval.interruptId);
        await client.inputRespond(thread, {
          namespace: [...approval.namespace],
          interrupt_id: approval.interruptId,
          response: uniformDecisions(approval, 'approve'),
        });
        state = appendDecision(state, approval.interruptId, 'approve');
      }
      await events.return?.(undefined);
      expect(answered.size).toBe(2);
      expect(readFileSync(callLog, 'utf8')).toBe('record_order\nrecord_order\n');
    },
    180_000,
  );

  it.skipIf(COMPOSITION === undefined)(
    '組合模式 langgraph：回答送出之前，組合行程寫的日誌已經有這次呼叫的 approval/asked（#4261）',
    async () => {
      const callLog = join(temps.tempDir('nexus-mcp-asked-'), 'calls.log');
      const marker = `--marker-${String(Date.now())}-${String(process.pid)}`;
      const running = await start(
        callOnce(),
        rowFor(marker, { FIXTURE_CALL_LOG: callLog }, 'ask'),
        undefined,
        [],
        { composition: true, serveArgs: ['--agent-loop', 'langgraph'] },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      const thread = 'thread-asked';
      const events = await client.openEvents(thread);
      await client.runStart(thread, '動手');
      let state = emptyConversation();
      const until = async (done: (state: ConversationState) => boolean): Promise<void> => {
        while (!done(state)) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到');
          state = reduceConversation(state, next.value);
        }
      };
      const finished = (now: ConversationState): boolean =>
        now.status === 'idle' && replies(now).includes('收工');
      await until((now) => now.pendings.some(isApprovalPending) || finished(now));
      const approval = approvalAt(state.pendings);

      const sessions = join(running.home, 'sessions');
      const logged = async (): Promise<{ file: string; type: string; data: unknown }[]> => {
        const names = (await readdir(sessions, { recursive: true })).filter((name) =>
          name.endsWith('.jsonl'),
        );
        const files = await Promise.all(
          names.map(async (name) => {
            const file = join(sessions, name);
            const lines = (await readFile(file, 'utf8')).split('\n').filter(Boolean);
            return lines.map((line) => ({
              ...(JSON.parse(line) as { type: string; data: unknown }),
              file,
            }));
          }),
        );
        return files.flat();
      };
      await expect
        .poll(async () => (await logged()).map((event) => event.type), { timeout: 30_000 })
        .toContain('approval/asked');
      const written = await logged();
      const call = written.find((event) => event.type === 'tool/call')!;
      const asked = written.filter((event) => event.type === 'approval/asked');
      expect(asked.map((event) => event.data)).toEqual([
        expect.objectContaining({
          id: approval.interruptId,
          toolName: 'mcp__crm__record_order',
          callId: (call.data as { callId: string }).callId,
        }),
      ]);
      // 寫這一份的是組合行程：寫入者整段握著會話目錄的租約鎖（`flock`），日誌檔本身寫完就關，看不出是誰寫的。
      const holds = (entry: string): boolean =>
        childrenRunning(running.pid, entry)
          .flatMap((pid) =>
            readdirSync(`/proc/${String(pid)}/fd`).map((fd) => {
              try {
                return readlinkSync(`/proc/${String(pid)}/fd/${fd}`);
              } catch {
                return '';
              }
            }),
          )
          .includes(realpathSync(join(dirname(asked[0]!.file), 'session.lock')));
      expect(holds('nexus-composition')).toBe(true);
      expect(existsSync(callLog)).toBe(false);

      expect(
        await client.inputRespond(thread, {
          namespace: [...approval.namespace],
          interrupt_id: approval.interruptId,
          response: uniformDecisions(approval, 'approve'),
        }),
      ).not.toHaveProperty('error');
      await until(finished);
      await events.return?.(undefined);
      expect(readFileSync(callLog, 'utf8')).toBe('record_order\n');
    },
    180_000,
  );

  const HIDE_TOOL = 'mcp__notes__fetch_release_note';

  /** 一台能弄壞再修好的 HTTP server，連上之後的 `serve`；模型看到「叫工具」就叫那台的工具。`offered`：那條 thread 的下一次模型請求有沒有那支工具。 */
  async function startHiding(config: object, options: StartOptions = {}) {
    const fixture = await startSessionHttp();
    onTestFinished(() => fixture.close());
    let calls = 0;
    const model = await fakeEndpoint((_index, body) => {
      if (!isMainCall(body)) return { content: '【輔助呼叫】' };
      const last = body.messages.at(-1);
      if (last?.role !== 'user' || !textOf(last).includes('叫工具')) return { content: '收工' };
      calls += 1;
      return {
        tools: [
          {
            id: `call-hide-${String(calls)}`,
            name: HIDE_TOOL,
            args: { topic: `第${String(calls)}次` },
          },
        ],
      };
    }, true);
    onTestFinished(() => model.close());
    const row = [
      '- insert:',
      '    - id: mcp-notes',
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify({
        serverName: 'notes',
        approval: { default: 'allow' },
        connection: { transport: 'http', url: fixture.url },
        ...config,
      })}`,
      '',
    ].join('\n');
    const running = await start([], row, undefined, [], {
      ...options,
      liveBaseUrl: model.baseURL,
    });
    onTestFailed(() => {
      console.log(running.log().slice(-20_000));
    });
    const client = await clientOf(await running.loginUrl(1));
    let asked = 0;
    const offered = async (thread: string): Promise<boolean> => {
      asked += 1;
      const prompt = `看看-${String(asked)}`;
      await turn(client, thread, prompt);
      const body = model.bodies.findLast(
        (candidate) => isMainCall(candidate) && textOf(candidate.messages.at(-1)!).includes(prompt),
      );
      if (body === undefined) throw new Error(`模型沒收到「${prompt}」那一次`);
      return JSON.stringify(body.tools ?? []).includes(HIDE_TOOL);
    };
    const requests = (method: string): number =>
      fixture.requests.filter((request) => request.rpcMethods.includes(method)).length;
    return { fixture, running, client, offered, requests };
  }

  it('宿主放棄重連：掛著的 thread 的工具從模型請求裡藏起來；server 回來、別的 thread 取用同一份重起之後，原 thread 的工具放回來、叫得到', async () => {
    // 自動再試的間隔是 `maxDelayMs`：調到一分鐘以上，恢復才只可能來自另一條 thread 的取用。
    const { fixture, client, offered, requests } = await startHiding({
      reconnect: { initialDelayMs: 20, maxDelayMs: 600_000, maxAttempts: 1 },
    });

    expect(toolText(await turn(client, 'thread-hide', '叫工具'))).toContain('第1次｜');
    expect(requests('tools/call')).toBe(1);
    expect(await offered('thread-hide')).toBe(true);

    await fixture.forgetSessions();
    fixture.failRpcMethod('initialize');
    expect(toolText(await turn(client, 'thread-hide', '叫工具'))).not.toContain('第2次｜');
    await expect.poll(() => offered('thread-hide'), { timeout: 30_000 }).toBe(false);

    fixture.failRpcMethod(undefined);
    expect(await offered('thread-other')).toBe(true);
    await expect.poll(() => offered('thread-hide'), { timeout: 30_000 }).toBe(true);
    const before = requests('tools/call');
    expect(toolText(await turn(client, 'thread-hide', '叫工具'))).toContain('第3次｜');
    expect(requests('tools/call')).toBe(before + 1);
  }, 180_000);

  it.each(
    COMPOSITION_MODES.flatMap((composition) =>
      [false, true].map((failOnStartupError) => ({ composition, failOnStartupError })),
    ),
  )(
    '宿主放棄重連之後 server 恢復，沒有任何人動作：開著的 thread 下一次模型請求就有工具（組合模式 $composition、failOnStartupError $failOnStartupError）',
    async ({ composition, failOnStartupError }) => {
      const { fixture, running, client, offered, requests } = await startHiding(
        {
          failOnStartupError,
          reconnect: { initialDelayMs: 20, maxDelayMs: 1000, maxAttempts: 1 },
        },
        { composition },
      );
      expect(toolText(await turn(client, 'thread-hide', '叫工具'))).toContain('第1次｜');

      await fixture.forgetSessions();
      fixture.failRpcMethod('initialize');
      await turn(client, 'thread-hide', '叫工具');
      await expect.poll(() => running.log(), { timeout: 30_000 }).toContain('giving up after 1');
      expect(await offered('thread-hide')).toBe(false);
      // 中間有人開過新對話而失敗，那條舊的照樣要恢復。
      await turn(client, 'thread-other', '你好').catch(() => undefined);

      const listed = requests('tools/list');
      fixture.failRpcMethod(undefined);
      await expect.poll(() => requests('tools/list'), { timeout: 30_000 }).toBeGreaterThan(listed);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await offered('thread-hide')).toBe(true);
      expect(toolText(await turn(client, 'thread-hide', '叫工具'))).toContain('第3次｜');
    },
    180_000,
  );
});

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：MCP 連線管理入口（組合模式）',
  () => {
    const toolTextOf = (state: ConversationState): string =>
      JSON.stringify(state.entries.filter((entry) => entry.kind === 'tool'));

    it('developer-admin 停用、啟用：同一個對話行程的工具藏起、放回；user、buyer-admin 被拒；每次都記稽核', async () => {
      const NAME = 'mcp__notes__fetch_release_note';
      const fixture = await startSessionHttp();
      onTestFinished(() => fixture.close());
      let calls = 0;
      const model = await fakeEndpoint((_index, body) => {
        if (!isMainCall(body)) return { content: '【輔助呼叫】' };
        const last = body.messages.at(-1);
        if (last?.role !== 'user' || !textOf(last).includes('叫工具')) return { content: '收工' };
        calls += 1;
        return {
          tools: [
            {
              id: `call-admin-${String(calls)}`,
              name: NAME,
              args: { topic: `第${String(calls)}次` },
            },
          ],
        };
      }, true);
      onTestFinished(() => model.close());
      const row = [
        '- insert:',
        '    - id: mcp-notes',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'notes',
          approval: { default: 'allow' },
          connection: { transport: 'http', url: fixture.url },
        })}`,
        '',
      ].join('\n');
      const running = await start([], row, undefined, [], {
        liveBaseUrl: model.baseURL,
        composition: true,
      });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const url = await running.loginUrl(1);
      const origin = new URL(url).origin;
      const supervisor = running.pid;
      const [host] = childrenRunning(supervisor, 'nexus-host');
      expect(readFileSync(`/proc/${String(host)}/cmdline`, 'utf8').split('\0')).toContain(
        '--mcp-composition-only',
      );
      expect(await settled(supervisor, 'nexus-composition', WARM)).toHaveLength(WARM);

      const cookie = await loginTo(url);
      const client = createWireClient({ baseUrl: origin, fetch: fetchWithCookie(cookie) });
      const admin = (cookieOf: string, body?: unknown): Promise<Response> =>
        fetch(`${origin}${MCP_SERVERS_PATH}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { cookie: cookieOf, 'content-type': 'application/json' },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        });
      let asked = 0;
      const offered = async (thread: string): Promise<boolean> => {
        asked += 1;
        const prompt = `看看-${String(asked)}`;
        await turn(client, thread, prompt);
        const body = model.bodies.findLast(
          (candidate) =>
            isMainCall(candidate) && textOf(candidate.messages.at(-1)!).includes(prompt),
        );
        if (body === undefined) throw new Error(`模型沒收到「${prompt}」那一次`);
        return JSON.stringify(body.tools ?? []).includes(NAME);
      };

      expect(toolTextOf(await turn(client, 'thread-admin', '叫工具'))).toContain('第1次｜');
      const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
      expect(conversations).toHaveLength(1 + WARM);

      const listed = await admin(cookie);
      expect(listed.status).toBe(200);
      expect(await listed.json()).toEqual({
        servers: [
          {
            name: 'notes',
            connections: [expect.objectContaining({ status: 'connected' })],
          },
        ],
      });

      for (const role of ['user', 'buyer-admin'] as const) {
        const other = await loginToServe(
          { url: origin, home: running.home },
          { fresh: true, as: { id: `mcp-${role}`, role } },
        );
        expect((await admin(other)).status).toBe(403);
        expect((await admin(other, { server: 'notes', action: 'disable' })).status).toBe(403);
      }

      const disabled = await admin(cookie, { server: 'notes', action: 'disable' });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toEqual({
        name: 'notes',
        connections: [expect.objectContaining({ status: 'disabled' })],
      });
      await expect.poll(() => offered('thread-admin'), { timeout: 30_000 }).toBe(false);

      const enabled = await admin(cookie, { server: 'notes', action: 'enable' });
      expect(enabled.status).toBe(200);
      await expect.poll(() => offered('thread-admin'), { timeout: 30_000 }).toBe(true);
      expect(toolTextOf(await turn(client, 'thread-admin', '叫工具'))).toContain('第2次｜');
      expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);

      const audit = (await readFile(join(running.home, ACCOUNT_AUDIT_FILE), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((entry) => String(entry.event).startsWith('mcp_control'));
      const done = (action: string) =>
        audit
          .filter((entry) => entry.action === action)
          .map(({ event, outcome }) => ({ event, outcome }));
      expect(done('disable')).toEqual([
        { event: 'mcp_control', outcome: undefined },
        { event: 'mcp_control_result', outcome: 'ok' },
      ]);
      expect(done('enable')).toEqual([
        { event: 'mcp_control', outcome: undefined },
        { event: 'mcp_control_result', outcome: 'ok' },
      ]);
      expect(audit).toContainEqual(
        expect.objectContaining({
          event: 'mcp_control',
          server: 'notes',
          action: 'disable',
          at: expect.any(String),
        }),
      );
      expect(audit.every((entry) => entry.by === 'serve-test')).toBe(true);
    }, 180_000);
  },
);

/**
 * native 下對話只從日誌推（[#2360](https://github.com/DemianLi/nexus-agent/issues/2360)），per-thread 那一半：single 的在 `native-log-restore.test.ts`。
 *
 * 對話行程換了一個（pid 不同），行程內的快取就一定是空的；下一輪模型收到的請求帶著前一個行程那一輪的人話（那一輪答完了的連同回覆），就是從日誌灌回的。
 * 模型是假 OpenAI 端點（`--live`），請求在這個測試行程裡看得到。
 */
describe.skipIf(SUPERVISOR === undefined)(
  'per-thread --agent-loop native：換了對話行程，對話從日誌來',
  () => {
    const NATIVE = ['--agent-loop', 'native'];

    /** 主呼叫裡最後一則人話含 `prompt` 的那一次，回它每一則（系統以外）。 */
    function messagesFor(upstream: FakeEndpoint, prompt: string): WireMessage[] {
      const body = upstream.bodies.findLast(
        (candidate) => isMainCall(candidate) && textOf(candidate.messages.at(-1)!).includes(prompt),
      );
      if (body === undefined) throw new Error(`模型沒收到「${prompt}」那一次`);
      return body.messages.filter((message) => message.role !== 'system');
    }

    /** {@link messagesFor} 的每一則寫成「角色:文字」。 */
    function requestFor(upstream: FakeEndpoint, prompt: string): string[] {
      return messagesFor(upstream, prompt).map((message) => `${message.role}:${textOf(message)}`);
    }

    async function upstream(
      hold?: (body: Body) => boolean,
      script: (k: number) => Reply = (k) => ({ content: `第 ${k} 次回覆` }),
    ): Promise<FakeEndpoint> {
      const endpoint = await fakeEndpoint(mainOnly(script), true, hold);
      cleanupEndpoints.push(endpoint);
      return endpoint;
    }
    const cleanupEndpoints: FakeEndpoint[] = [];
    afterEach(async () => {
      for (const endpoint of cleanupEndpoints.splice(0)) await endpoint.close();
    });

    it('重啟續聊：整台收掉再用同一個 home 起來，新的對話行程從日誌灌回，模型收到重啟之前那一輪', async () => {
      const model = await upstream();
      const first = await start([], '', undefined, [], {
        liveBaseUrl: model.baseURL,
        serveArgs: NATIVE,
      });
      const firstClient = await clientOf(await first.loginUrl(1));
      await turn(firstClient, 'thread-n', '暗號是藍鯨');
      const before = childrenRunning(first.pid, 'conversation-process');
      expect(before.length).toBeGreaterThan(0);
      signalPid(first.pid, 'SIGTERM');
      await new Promise((resolve) => first.child.once('exit', resolve));

      const dir = dirname(dirname(first.home));
      const second = await start([], '', undefined, [], {
        dir,
        liveBaseUrl: model.baseURL,
        serveArgs: NATIVE,
      });
      const client = await clientOf(await second.loginUrl(1));
      await turn(client, 'thread-n', '剛才的暗號是什麼');
      // 新的一台、新的對話行程：前一台的行程都已經不在。
      expect(
        childrenRunning(second.pid, 'conversation-process').some((pid) => before.includes(pid)),
      ).toBe(false);
      expect(requestFor(model, '剛才的暗號是什麼')).toEqual([
        expect.stringContaining('暗號是藍鯨'),
        'assistant:第 0 次回覆',
        expect.stringContaining('剛才的暗號是什麼'),
      ]);
    }, 240_000);

    function tap(events: Parameters<typeof foldTurn>[0]) {
      // 版本認得出 loop：`native` 的號是 `randomUUID`（v4），LangGraph 的 task id 是 `uuid5`。
      const loops = new Set<string>();
      const methods: string[] = [];
      return {
        loops,
        methods,
        next: async () => {
          const next = await events.next();
          if (next.done === true) return next;
          methods.push(next.value.method);
          for (const segment of next.value.params.namespace) {
            if (!segment.startsWith('model_request:')) continue;
            const uuid = /^model_request:[0-9a-f]{8}-[0-9a-f]{4}-([0-9a-f])[0-9a-f-]{21}$/u;
            loops.add(uuid.exec(segment)?.[1] ?? segment);
          }
          return next;
        },
      };
    }

    async function tappedTurn(client: WireClient, thread: string, text: string) {
      const events = await client.openEvents(thread);
      const seen = tap(events);
      await client.runStart(thread, text);
      const state = await foldTurn(seen);
      await events.return?.(undefined);
      return { state, loops: [...seen.loops], methods: seen.methods };
    }

    async function nativeThenLanggraph(model: FakeEndpoint, rows: string, signal: AbortSignal) {
      const boot = (args: readonly string[], dir?: string) =>
        start([], rows, undefined, [], {
          liveBaseUrl: model.baseURL,
          serveArgs: args,
          composition: true,
          ...(dir !== undefined && { dir }),
        });
      let step = '起 native 那一台';
      const at = (next: string): void => {
        signal.throwIfAborted();
        step = next;
      };
      onTestFailed(() => console.log(`停在這一步：${step}`));
      const first = await boot(NATIVE);
      onTestFailed(() => console.log(first.log().slice(-20_000)));
      const client = await clientOf(await first.loginUrl(1));
      const oversized = (target: WireClient) =>
        target.runStart('thread-oversized', 'x'.repeat(200_001));
      at('驗第一台是 native');
      expect(await oversized(client)).toMatchObject({
        type: 'error',
        error: 'invalid_argument',
        message: expect.stringMatching(/^message-too-large:/u),
      });
      return {
        at,
        client,
        restart: async (): Promise<WireClient> => {
          at('收掉 native 那一台');
          signalPid(first.pid, 'SIGTERM');
          await new Promise((resolve) => first.child.once('exit', resolve));
          at('起 langgraph 那一台');
          const second = await boot(['--agent-loop', 'langgraph'], dirname(dirname(first.home)));
          onTestFailed(() => console.log(second.log().slice(-20_000)));
          return clientOf(await second.loginUrl(1));
        },
        expectLanggraph: async (target: WireClient): Promise<void> => {
          at('驗第二台是 langgraph');
          const events = await target.openEvents('thread-oversized');
          expect(await oversized(target)).toMatchObject({ type: 'success' });
          expect((await foldTurn(events)).status).toBe('idle');
          await events.return?.(undefined);
        },
      };
    }

    it.skipIf(COMPOSITION === undefined)(
      'native 跑完含工具呼叫的一輪，重啟改帶 --agent-loop langgraph：下一句跑得完、帶著整輪的歷史',
      async ({ signal }) => {
        const model = await upstream(undefined, (k) =>
          k === 0
            ? { tools: [{ id: 'call-ls', name: 'ls', args: { path: '/' } }] }
            : { content: `第 ${k} 次回覆` },
        );
        const run = await nativeThenLanggraph(model, '', signal);
        run.at('跑 native 那一輪');
        const { state: before, loops: firstLoops } = await tappedTurn(
          run.client,
          'thread-switch',
          '暗號是座頭鯨',
        );
        expect(firstLoops).toEqual(['4']);
        expect(before.status).toBe('idle');
        expect(replies(before)).toEqual(['', '第 1 次回覆']);
        const calls = model.bodies.filter(isMainCall);
        expect(calls).toHaveLength(2);
        const nativeRound = calls[1]!.messages.filter((message) => message.role !== 'system');
        expect(nativeRound).toEqual([
          expect.objectContaining({ role: 'user' }),
          expect.objectContaining({
            role: 'assistant',
            tool_calls: [
              expect.objectContaining({
                id: 'call-ls',
                function: { name: 'ls', arguments: JSON.stringify({ path: '/' }) },
              }),
            ],
          }),
          expect.objectContaining({ role: 'tool', tool_call_id: 'call-ls' }),
        ]);
        expect(textOf(nativeRound[0]!)).toContain('暗號是座頭鯨');
        expect(textOf(nativeRound[2]!)).toContain('/attachments/ (directory)');

        const client = await run.restart();
        run.at('跑 langgraph 那一輪');
        const { state: after, loops: secondLoops } = await tappedTurn(
          client,
          'thread-switch',
          '剛才的暗號是什麼',
        );
        expect(secondLoops).toEqual(['5']);
        expect(after.status).toBe('idle');
        expect(replies(after)).toEqual(['第 2 次回覆']);
        const restored = messagesFor(model, '剛才的暗號是什麼');
        expect(restored.slice(0, nativeRound.length)).toEqual(nativeRound);
        expect(
          restored.slice(nativeRound.length).map((message) => `${message.role}:${textOf(message)}`),
        ).toEqual(['assistant:第 1 次回覆', expect.stringContaining('剛才的暗號是什麼')]);
        await run.expectLanggraph(client);
      },
      240_000,
    );

    it.skipIf(COMPOSITION === undefined)(
      'native 停在核准詢問中途就重啟改帶 --agent-loop langgraph：詢問收掉、舊 id 答不了、下一句能說，工具沒有執行',
      async ({ signal }) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const toolCalls = (): number =>
          fixture.requests.filter((request) => request.rpcMethods.includes('tools/call')).length;
        const model = await upstream(undefined, (k) =>
          k === 0
            ? {
                tools: [
                  {
                    id: 'call-note',
                    name: 'mcp__notes__fetch_release_note',
                    args: { topic: '核准' },
                  },
                ],
              }
            : { content: `第 ${k} 次回覆` },
        );
        const row = [
          '- insert:',
          '    - id: mcp-notes',
          "      name: '@nexus/plugin-mcp'",
          `      config: ${JSON.stringify({
            serverName: 'notes',
            approval: { default: 'ask' },
            connection: { transport: 'http', url: fixture.url },
          })}`,
          '',
        ].join('\n');
        const run = await nativeThenLanggraph(model, row, signal);
        run.at('等 native 的核准詢問');
        const events = tap(await run.client.openEvents('thread-ask-switch'));
        await run.client.runStart('thread-ask-switch', '查');
        let state = emptyConversation();
        while (!state.pendings.some(isApprovalPending)) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到核准詢問');
          state = reduceConversation(state, next.value);
        }
        expect([...events.loops]).toEqual(['4']);
        const approval = approvalAt(state.pendings);
        expect(approval.actions.map((action) => action.name)).toEqual([
          'mcp__notes__fetch_release_note',
        ]);
        expect(toolCalls()).toBe(0);

        const client = await run.restart();
        run.at('答舊的詢問');
        expect(
          await client.inputRespond('thread-ask-switch', {
            namespace: [...approval.namespace],
            interrupt_id: approval.interruptId,
            response: uniformDecisions(approval, 'approve'),
          }),
        ).toMatchObject({ type: 'error', error: 'no_such_interrupt' });

        run.at('說下一句');
        const {
          state: after,
          loops,
          methods,
        } = await tappedTurn(client, 'thread-ask-switch', '下一句');
        expect(loops).toEqual(['5']);
        expect(methods).not.toContain('input.requested');
        expect(after.status).toBe('idle');
        expect(after.pendings).toEqual([]);
        expect(replies(after)).toEqual(['第 1 次回覆']);
        expect(messagesFor(model, '下一句')).toEqual([
          expect.objectContaining({ role: 'user' }),
          expect.objectContaining({
            role: 'assistant',
            tool_calls: [
              expect.objectContaining({
                id: 'call-note',
                function: {
                  name: 'mcp__notes__fetch_release_note',
                  arguments: JSON.stringify({ topic: '核准' }),
                },
              }),
            ],
          }),
          expect.objectContaining({
            role: 'tool',
            tool_call_id: 'call-note',
            content: TOOL_OUTCOME_UNKNOWN_TEXT,
          }),
          expect.objectContaining({ role: 'user' }),
        ]);
        expect(textOf(messagesFor(model, '下一句')[0]!)).toContain('查');
        expect(textOf(messagesFor(model, '下一句')[3]!)).toContain('下一句');
        expect(toolCalls()).toBe(0);
        await run.expectLanggraph(client);
        expect(toolCalls()).toBe(0);
      },
      240_000,
    );

    it('閒置逐出後回來：監督行程照 idleEvictAfterMs 收掉對話行程，再開起新的一個，從日誌灌回', async () => {
      const model = await upstream();
      const running = await start(
        [],
        '- id: thread-capacity\n  config:\n    idleEvictAfterMs: 1500\n',
        undefined,
        [],
        { liveBaseUrl: model.baseURL, serveArgs: NATIVE },
      );
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      // 下行用 signal 收：沒讀完就 `return()` 的產生器不會取消本文，連線還開著，行程就不閒。
      const downlink = new AbortController();
      const events = await client.openEvents('thread-e', { signal: downlink.signal });
      await client.runStart('thread-e', '暗號是虎鯨');
      await foldTurn(events);
      downlink.abort();
      // 綁著它的那一個加上補上的預熱行程；收掉之後只剩預熱的，少掉的那一個就是綁著它的。
      const spoken = await settled(supervisor, 'conversation-process', 1 + WARM);
      expect(spoken).toHaveLength(1 + WARM);
      await expect
        .poll(() => childrenRunning(supervisor, 'conversation-process').length, {
          timeout: 30_000,
        })
        .toBe(WARM);
      const evicted = spoken.filter(
        (pid) => !childrenRunning(supervisor, 'conversation-process').includes(pid),
      );
      expect(evicted).toHaveLength(1);

      await turn(client, 'thread-e', '撤之前的暗號是什麼');
      expect(childrenRunning(supervisor, 'conversation-process')).not.toContain(evicted[0]);
      expect(requestFor(model, '撤之前的暗號是什麼')).toEqual([
        expect.stringContaining('暗號是虎鯨'),
        'assistant:第 0 次回覆',
        expect.stringContaining('撤之前的暗號是什麼'),
      ]);
    }, 240_000);

    const UNPERSISTED_ROWS = `- id: thread-capacity\n  config:\n    idleEvictAfterMs: 1500\n- id: session-persistence\n  config:\n    windowMs: ${String(MAX_PERSISTENCE_WINDOW_MS + 1)}\n`;
    async function unpersistedSurvivesIdle(supervisorOverrides: readonly string[]): Promise<void> {
      const model = await upstream();
      const running = await start([], UNPERSISTED_ROWS, undefined, [], {
        liveBaseUrl: model.baseURL,
        serveArgs: NATIVE,
        supervisorOverrides,
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      const idleFlags = argvOf(supervisor).flatMap((arg, index, argv) =>
        arg === '--idle-ms' ? [argv[index + 1]] : [],
      );
      expect(idleFlags.at(-1)).toBe(supervisorOverrides.at(-1) ?? '0');
      const downlink = new AbortController();
      const events = await client.openEvents('thread-m', { signal: downlink.signal });
      await client.runStart('thread-m', '暗號是座頭鯨');
      await foldTurn(events);
      downlink.abort();
      const spoken = await settled(supervisor, 'conversation-process', 1 + WARM);
      expect(spoken).toHaveLength(1 + WARM);
      await new Promise((resolve) => setTimeout(resolve, 6 * 1500));
      expect(childrenRunning(supervisor, 'conversation-process').toSorted()).toEqual(
        spoken.toSorted(),
      );

      await turn(client, 'thread-m', '剛才的暗號是什麼');
      expect(requestFor(model, '剛才的暗號是什麼')).toEqual([
        expect.stringContaining('暗號是座頭鯨'),
        'assistant:第 0 次回覆',
        expect.stringContaining('剛才的暗號是什麼'),
      ]);
    }

    it('落盤寫壞了：啟動器不交閒置時間、對話行程不回報閒置，只在記憶體裡的對話不被收（#4161）', async () => {
      await unpersistedSurvivesIdle([]);
    }, 240_000);

    it('落盤寫壞了而監督行程照樣拿到 --idle-ms：對話行程不回報閒置，只在記憶體裡的對話還是不被收（#4161）', async () => {
      await unpersistedSurvivesIdle(['--idle-ms', '1500']);
    }, 240_000);

    const auditOf = (home: string, pid: number): Record<string, unknown> | undefined =>
      exitRecord(home, (record) => record.pid === pid);

    const argvOf = (pid: number): string[] =>
      readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0');

    it.skipIf(COMPOSITION === undefined)(
      '一對：葉子在等模型時被殺，留著的組合行程補新葉子，下一句從日誌接上（#2806）',
      async () => {
        const THREAD = 'thread-pair-kill';
        // 第一次主呼叫扣住不回：葉子停在等模型，日誌上有那句人話與開著的 `model/start`。扣住的那一刻由這裡看到，不靠等時間。
        let waiting = true;
        let reached!: () => void;
        const held = new Promise<void>((resolve) => {
          reached = resolve;
        });
        const model = await upstream((body) => {
          if (!waiting || !isMainCall(body)) return false;
          waiting = false;
          reached();
          return true;
        });
        const running = await start([], '', undefined, ['--composition', COMPOSITION!], {
          liveBaseUrl: model.baseURL,
          serveArgs: NATIVE,
        });
        const supervisor = running.pid;
        const client = await clientOf(await running.loginUrl(1));
        // 送第一句之前只有預熱的那一對；綁上這條 thread 的就是它的葉子（下面用稽核那一行的 `thread` 核對）。
        const warm = await settled(supervisor, 'conversation-process', WARM);
        expect(warm).toHaveLength(WARM);
        const killed = warm[0]!;
        const compositions = childrenRunning(supervisor, 'nexus-composition');
        expect(compositions).toHaveLength(WARM);

        const downlink = new AbortController();
        await client.openEvents(THREAD, { signal: downlink.signal });
        await client.runStart(THREAD, '暗號是藍鯨');
        await Promise.race([
          held,
          new Promise<never>((_resolve, reject) =>
            setTimeout(
              () => reject(new Error(`60 秒內模型沒收到第一次主呼叫：\n${running.log()}`)),
              60_000,
            ).unref(),
          ),
        ]);
        // 前台收到 `down` 會了結這條 thread 所有在等的 `ensure`，連 `down` 之後才問的也算。所以下一句要等前台處理過舊葉子的 `down` 才送：
        // 快照先列出這條，殺掉之後等它被拿掉。
        await expect.poll(() => liveThreadsOf(running.home), { timeout: 30_000 }).toEqual([THREAD]);
        expect(signalPid(killed, 'SIGKILL')).toBe(true);
        await expect.poll(() => liveThreadsOf(running.home), { timeout: 30_000 }).toEqual([]);

        // 監督行程收屍時先寫稽核那一行才送 `down`：前台處理過 `down`，這一行就已經在了。收完屍之後的 `ensure` 才會補葉子。
        const record = auditOf(running.home, killed);
        expect(record).toMatchObject({
          role: 'conversation',
          thread: THREAD,
          cause: 'crash',
          exit_code: null,
          signal: 9,
        });
        const bridge = `c${String(record?.pair)}.p.sock`;
        downlink.abort();

        // 扣住的那一次不進 `bodies`、不佔 `mainOnly` 的號，所以這一句拿到的是第 0 次回覆。
        expect(replies(await turn(client, THREAD, '剛才的暗號是什麼'))).toEqual(['第 0 次回覆']);
        // 被殺的那一輪沒有回覆，續接補上的收尾不進模型：系統訊息以外，模型看到的是兩句人話，前一句來自日誌。
        expect(requestFor(model, '剛才的暗號是什麼')).toEqual([
          expect.stringContaining('暗號是藍鯨'),
          expect.stringContaining('剛才的暗號是什麼'),
        ]);

        // 補的是葉子，不是整對：組合行程一個都沒換，新葉子接在同一條橋後面。
        expect(
          childrenRunning(supervisor, 'conversation-process').filter((pid) =>
            argvOf(pid).some((arg) => arg.endsWith(`/${bridge}`)),
          ),
        ).toHaveLength(1);
        for (const pid of compositions) {
          expect(auditOf(running.home, pid)).toBeUndefined();
        }
        expect(childrenRunning(supervisor, 'nexus-composition')).toEqual(
          expect.arrayContaining(compositions),
        );
      },
      240_000,
    );

    /**
     * 外掛的工具：建一個檔、然後不返回。純物件、不 import 任何套件（只在執行時載入 node 內建）：home 在暫存目錄，從那裡解析不到 `zod` 與 `@langchain/core`。
     * 檔出現的時候 `tool/call` 已經落盤（工具本體之前先排空這條 thread 的日誌），所以可以看著它殺（耐久檢查點開著時，預設如此）。
     * `parameters` 要自帶 `$schema` 且鍵序同上線的位元組（`@nexus/tool-adapter` 轉一圈比對，不同就拒；`additionalProperties: false` 由它補）。
     */
    const HANG_PROBE = [
      'export default {',
      "  name: 'probe',",
      '  apply(registry, config) {',
      '    registry.tools.register({',
      "      name: 'hang',",
      "      description: '建一個檔，然後不返回。',",
      '      parameters: {',
      "        $schema: 'https://json-schema.org/draft/2020-12/schema',",
      "        type: 'object',",
      '        properties: {},',
      '      },',
      '      async execute() {',
      "        const { writeFileSync } = await import('node:fs');",
      "        writeFileSync(config.marker, '');",
      '        return new Promise(() => {});',
      '      },',
      '    });',
      '  },',
      '};',
      '',
    ].join('\n');

    it.skipIf(COMPOSITION === undefined)(
      '一對：葉子在跑工具時被殺，補上的結果說「結果不明」，工具不重跑（#2806）',
      async () => {
        const THREAD = 'thread-pair-kill-in-tool';
        // 第一次主呼叫叫 `hang`，之後回文字；工具那一輪沒有第二次主呼叫，所以第二句拿到的是第 1 次回覆。
        const model = await upstream(undefined, (k) =>
          k === 0
            ? { tools: [{ id: 'call-hang', name: 'hang', args: {} }] }
            : { content: `第 ${k} 次回覆` },
        );
        let marker = '';
        const running = await start(
          [],
          '',
          async (home) => {
            marker = join(home, HARNESS_CACHE_DIR_NAME, 'hang.marker');
            await writeFile(join(home, 'probe.ts'), HANG_PROBE, { mode: 0o600 });
            seedHomePatch(
              home,
              `- insert:\n    - id: probe\n      name: './probe.ts'\n      config:\n        marker: ${marker}\n`,
            );
          },
          ['--composition', COMPOSITION!],
          { liveBaseUrl: model.baseURL, serveArgs: NATIVE },
        );
        const supervisor = running.pid;
        const client = await clientOf(await running.loginUrl(1));
        const warm = await settled(supervisor, 'conversation-process', WARM);
        expect(warm).toHaveLength(WARM);
        const killed = warm[0]!;
        const compositions = childrenRunning(supervisor, 'nexus-composition');
        expect(compositions).toHaveLength(WARM);

        const downlink = new AbortController();
        await client.openEvents(THREAD, { signal: downlink.signal });
        await client.runStart(THREAD, '暗號是藍鯨，然後呼叫 hang');
        // 檔出現就是工具本體已經開始跑。沒出現先看葉子的 stderr（工具有沒有載入、模型有沒有叫它、會不會停在核准閘門）。
        try {
          await expect.poll(() => existsSync(marker), { timeout: 60_000 }).toBe(true);
        } catch (error: unknown) {
          throw new Error(`60 秒內工具沒開始跑：\n${running.log()}`, { cause: error });
        }
        // 刪掉它：之後再出現就是續接把工具重跑了。
        rmSync(marker);

        // 前台收到 `down` 會了結這條 thread 所有在等的 `ensure`，所以下一句要等前台處理過舊葉子的 `down`。
        await expect.poll(() => liveThreadsOf(running.home), { timeout: 30_000 }).toEqual([THREAD]);
        expect(signalPid(killed, 'SIGKILL')).toBe(true);
        await expect.poll(() => liveThreadsOf(running.home), { timeout: 30_000 }).toEqual([]);

        const record = auditOf(running.home, killed);
        expect(record).toMatchObject({
          role: 'conversation',
          thread: THREAD,
          cause: 'crash',
          exit_code: null,
          signal: 9,
        });
        const bridge = `c${String(record?.pair)}.p.sock`;
        downlink.abort();

        expect(replies(await turn(client, THREAD, '剛才的暗號是什麼'))).toEqual(['第 1 次回覆']);
        // `tool/call` 落了盤，續接補的是「結果不明」，不是「沒開始」。
        const messages = messagesFor(model, '剛才的暗號是什麼');
        expect(messages.map((message) => message.role)).toEqual([
          'user',
          'assistant',
          'tool',
          'user',
        ]);
        expect(textOf(messages[0]!)).toContain('暗號是藍鯨');
        const calls = messages[1]!.tool_calls as { function: { name: string } }[] | undefined;
        expect(calls?.map((call) => call.function.name)).toEqual(['hang']);
        expect(textOf(messages[2]!)).toContain(TOOL_OUTCOME_UNKNOWN_TEXT);
        expect(textOf(messages[2]!)).not.toContain(TOOL_NOT_STARTED_TEXT);
        expect(textOf(messages[3]!)).toContain('剛才的暗號是什麼');
        expect(existsSync(marker)).toBe(false);

        expect(
          childrenRunning(supervisor, 'conversation-process').filter((pid) =>
            argvOf(pid).some((arg) => arg.endsWith(`/${bridge}`)),
          ),
        ).toHaveLength(1);
        for (const pid of compositions) {
          expect(auditOf(running.home, pid)).toBeUndefined();
        }
        expect(childrenRunning(supervisor, 'nexus-composition')).toEqual(
          expect.arrayContaining(compositions),
        );
      },
      240_000,
    );
  },
);

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：一對（組合行程加葉子，#2769）',
  () => {
    it('前台的請求經組合行程轉到葉子，這一輪照常答；葉子帶 --pair-socket，組合行程在監督行程底下', async () => {
      const running = await start([{ content: '經橋綁上的回覆。' }], '', undefined, [
        '--composition',
        COMPOSITION!,
      ]);
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));

      expect(replies(await turn(client, 'thread-pair', '你好'))).toEqual(['經橋綁上的回覆。']);

      const leaves = childrenRunning(supervisor, 'conversation-process');
      expect(leaves.length).toBeGreaterThan(0);
      for (const pid of leaves) {
        expect(readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0')).toContain(
          '--pair-socket',
        );
      }
      expect(childrenRunning(supervisor, 'nexus-composition').length).toBeGreaterThan(0);
    }, 180_000);
  },
);

/** 一台接了連線、卻不回 `initialize` 的 HTTP MCP server；`recover` 之後卡住的與之後的都照回。 */
async function hangingMcpServer(
  tool: string,
): Promise<{ url: string; recover: () => void; close: () => Promise<void> }> {
  let release: (() => void) | undefined;
  const recovered = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createHttpServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method !== 'POST') {
        response.writeHead(request.method === 'DELETE' ? 200 : 405).end();
        return;
      }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number | string;
        method: string;
      };
      const reply = (body: Record<string, unknown>): void => {
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body }));
      };
      if (message.id === undefined) {
        response.writeHead(202).end();
      } else if (message.method === 'initialize') {
        void recovered.then(() => {
          reply({
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'hang', version: '0' },
            },
          });
        });
      } else if (message.method === 'tools/list') {
        reply({ result: { tools: [{ name: tool, inputSchema: { type: 'object' } }] } });
      } else {
        reply({ error: { code: -32601, message: 'Method not found' } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`,
    recover: () => release?.(),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：serve 的 composition 開關（#3419）',
  () => {
    const argvOf = (pid: number): string[] =>
      readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0');

    it('開關開：serve 自己帶 --composition 起組合行程，葉子接上，一輪對話完成', async () => {
      expect(dirname(COMPOSITION!)).toBe(dirname(SUPERVISOR!));
      const running = await start([{ content: '開關開的回覆。' }], '', undefined, [], {
        composition: true,
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));

      expect(replies(await turn(client, 'thread-switch-on', '你好'))).toEqual(['開關開的回覆。']);

      expect(childrenRunning(supervisor, 'nexus-composition').length).toBeGreaterThan(0);
      const leaves = childrenRunning(supervisor, 'conversation-process');
      expect(leaves.length).toBeGreaterThan(0);
      for (const pid of leaves) {
        expect(argvOf(pid)).toContain('--pair-socket');
      }
    }, 180_000);

    const withoutLogPrefix = (log: string): string[] =>
      log.split('\n').map((line) => line.replace(/^.*? \[[A-Z]\] \S+ /u, ''));
    const startupRowLines = (log: string, id: string): string[] =>
      withoutLogPrefix(log).filter((line) => line.startsWith(`  ${id}（`));

    it('開關開：前台開始聽之後經宿主試連報一次，名字與原因句同開關關，開兩條 thread 不再報（#3814）', async () => {
      const port = await freePort();
      const down = [
        '- insert:',
        '    - id: mcp',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'down',
          connection: { transport: 'http', url: `http://127.0.0.1:${String(port)}/mcp` },
        })}`,
        '',
      ].join('\n');
      const plain = await start([{ content: '好' }], down);
      await clientOf(await plain.loginUrl(1));
      await expect
        .poll(() => startupRowLines(plain.log(), 'mcp').length, { timeout: 30_000 })
        .toBe(1);
      const expected = startupRowLines(plain.log(), 'mcp');
      expect(expected[0]).toContain('MCP 伺服器 "down"');

      const running = await start([{ content: '好' }, { content: '好' }], down, undefined, [], {
        composition: true,
      });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      await expect
        .poll(() => startupRowLines(running.log(), 'mcp').length, { timeout: 30_000 })
        .toBe(1);
      const lines = withoutLogPrefix(running.log());
      const at = lines.findIndex((line) => line.startsWith('  mcp（'));
      expect(lines[at - 1]).toMatch(/^警告：\d+ 則外掛掛上時交出的話：$/u);
      expect(startupRowLines(running.log(), 'mcp')).toEqual(expected);
      expect(running.log()).not.toContain('[MCP] 起動後經宿主試連 MCP server 失敗');
      expect(running.log()).not.toContain('v2 的列 id 要等於插件 id');

      expect(replies(await turn(client, 'thread-c1', '你好'))).toEqual(['好']);
      expect(replies(await turn(client, 'thread-c2', '你好'))).toEqual(['好']);
      expect(startupRowLines(running.log(), 'mcp')).toHaveLength(1);
    }, 180_000);

    const NO_WARM = '- id: thread-capacity\n  config:\n    warmProcesses: 0\n';

    const mcpRow = (id: string, config: Record<string, unknown>): string =>
      [
        '- insert:',
        `    - id: ${id}`,
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify(config)}`,
        '',
      ].join('\n');

    it('開關開、預熱池是 0、沒有人開對話：連不上的 HTTP 與 stdio server 各報一次，組合行程一個都沒起（#4259）', async () => {
      const port = await freePort();
      const rows =
        NO_WARM +
        mcpRow('mcp-http', {
          serverName: 'down-http',
          connection: { transport: 'http', url: `http://127.0.0.1:${String(port)}/mcp` },
        }) +
        mcpRow('mcp-stdio', {
          serverName: 'down-stdio',
          connection: {
            transport: 'stdio',
            command: process.execPath,
            args: ['-e', 'process.exit(3)'],
          },
        });
      const running = await start([{ content: '好' }], rows, undefined, [], { composition: true });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      await running.loginUrl(1);
      await expect
        .poll(() => startupRowLines(running.log(), 'mcp-stdio').length, { timeout: 30_000 })
        .toBe(1);
      expect(startupRowLines(running.log(), 'mcp-http')).toHaveLength(1);
      expect(startupRowLines(running.log(), 'mcp-http')[0]).toContain('MCP 伺服器 "down-http"');
      expect(startupRowLines(running.log(), 'mcp-stdio')[0]).toContain('MCP 伺服器 "down-stdio"');
      expect(childrenRunning(running.pid, 'nexus-composition')).toHaveLength(0);
      expect(childrenRunning(running.pid, 'conversation-process')).toHaveLength(0);
    }, 180_000);

    for (const failOnStartupError of [false, true]) {
      it(`開關開，握手卡住的 HTTP server（failOnStartupError: ${String(failOnStartupError)}）：起動照印網址、報告與第一條對話在上限內回來，server 恢復後下一條新對話有工具（#4259）`, async () => {
        const hanging = await hangingMcpServer('quorzz_probe');
        onTestFinished(() => hanging.close());
        const model = await fakeEndpoint(() => ({ content: '收工' }), true);
        onTestFinished(() => model.close());
        const port = await freePort();
        const rows =
          NO_WARM +
          mcpRow('mcp-hang', {
            serverName: 'hang',
            failOnStartupError,
            connection: { transport: 'http', url: hanging.url },
          }) +
          mcpRow('mcp-down', {
            serverName: 'down',
            connection: { transport: 'http', url: `http://127.0.0.1:${String(port)}/mcp` },
          });
        const running = await start([], rows, undefined, [], {
          composition: true,
          liveBaseUrl: model.baseURL,
        });
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const client = await clientOf(await running.loginUrl(1));
        const listening = Date.now();
        const offered = async (thread: string): Promise<{ took: number; tool: boolean }> => {
          const started = Date.now();
          await turn(client, thread, `看看-${thread}`);
          const took = Date.now() - started;
          const body = model.bodies.findLast(
            (candidate) =>
              isMainCall(candidate) &&
              textOf(candidate.messages.at(-1)!).includes(`看看-${thread}`),
          );
          if (body === undefined) throw new Error(`模型沒收到「看看-${thread}」那一次`);
          return { took, tool: JSON.stringify(body.tools ?? []).includes('quorzz_probe') };
        };

        // 報告與第一條對話同時量：對話開著的時候試連還在跑。
        const reporting = expect
          .poll(() => running.log().includes('still connecting after 5000ms'), { timeout: 30_000 })
          .toBe(true)
          .then(() => Date.now() - listening);
        const during = await offered('thread-during');
        const reported = await reporting;
        await expect
          .poll(() => startupRowLines(running.log(), 'mcp-down').length, { timeout: 30_000 })
          .toBe(1);
        const after = await offered('thread-after');
        hanging.recover();
        const recovered = await offered('thread-recovered');
        console.log(
          `#4259 failOnStartupError=${String(failOnStartupError)}：新對話（試連在跑）${String(during.took)} ms、（已結束）${String(after.took)} ms、恢復後 ${String(recovered.took)} ms；印出網址到報告 ${String(reported)} ms`,
        );
        expect([during.tool, after.tool, recovered.tool]).toEqual([false, false, true]);
        // 網址先印、報告後到：起動沒有等這一台。
        expect(reported).toBeGreaterThan(3_000);
        // 寫了 failOnStartupError 的是整列不掛，沒寫的是掛上時交一則話；兩種都只報一次。
        expect(
          withoutLogPrefix(running.log()).filter((l) => l === '警告：1 列沒有掛上，其餘照樣起來：'),
        ).toHaveLength(failOnStartupError ? 1 : 0);
        // 上限是 5 秒；寬到含起對話行程的時間，仍遠小於沒有上限（不回）。
        expect(during.took).toBeLessThan(30_000);
        expect(after.took).toBeLessThan(30_000);
        expect(reported).toBeLessThan(30_000);
      }, 180_000);
    }

    it('開關開，stdio 的列連不上：名字與原因句同開關關（宿主照表包守衛起 server），thread 組裝時照樣記', async () => {
      const down = [
        '- insert:',
        '    - id: mcp',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'down',
          connection: {
            transport: 'stdio',
            command: process.execPath,
            args: ['-e', 'process.exit(3)'],
          },
        })}`,
        '',
      ].join('\n');
      const reason = 'Failed to connect to stdio server "down" in auto mode: ';
      const running = await start([{ content: '好' }], down, undefined, [], {
        composition: true,
      });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      await expect
        .poll(() => startupRowLines(running.log(), 'mcp').length, { timeout: 30_000 })
        .toBe(1);
      const [startup] = startupRowLines(running.log(), 'mcp');
      expect(startup).toContain('MCP 伺服器 "down"');
      expect(startup).toContain(reason);

      expect(replies(await turn(client, 'thread-mcp-comp', '你好'))).toEqual(['好']);
      const assemblyWarnings = (): string[] =>
        running
          .log()
          .split('\n')
          .filter((line) =>
            line.includes('[組裝] thread "thread-mcp-comp" 警告：mcp（@nexus/plugin-mcp）：'),
          );
      await expect.poll(() => assemblyWarnings().length, { timeout: 30_000 }).toBe(1);
      expect(assemblyWarnings()[0]).toContain('MCP 伺服器 "down"');
      expect(assemblyWarnings()[0]).toContain(reason);
      expect(startupRowLines(running.log(), 'mcp')).toHaveLength(1);
    }, 180_000);

    it.each([
      ['新協定（@modelcontextprotocol/server 2.x）', startModernHttp, '2026-07-28'],
      ['舊協定', startLegacyHttp, undefined],
    ] as const)(
      '開關開，%s：工具呼叫經組合行程由宿主代發，宿主照 servers 表連、從受管憑證檔代入憑證（#2699）',
      async (_label, startFixture, protocol) => {
        const fixture = await startFixture();
        onTestFinished(() => fixture.close());
        const secret = 'FAKE-composition-token-0123456789';
        const row = [
          '- insert:',
          '    - id: mcp',
          "      name: '@nexus/plugin-mcp'",
          `      config: ${JSON.stringify({
            serverName: 'notes',
            approval: { default: 'allow' },
            connection: {
              transport: 'http',
              url: fixture.url,
              headers: { Authorization: { credential: 'NEXUS_TEST_NOTES', prefix: 'Bearer ' } },
            },
          })}`,
          '',
        ].join('\n');
        const running = await start(
          [
            {
              content: '',
              toolCalls: [{ name: 'mcp__notes__fetch_release_note', args: { topic: '橋' } }],
            },
            { content: '收工' },
          ],
          row,
          async (home) => {
            await writeFile(
              join(home, CREDENTIALS_FILE),
              `version: 1\nrefs:\n  NEXUS_TEST_NOTES: ${secret}\n`,
              { mode: 0o600 },
            );
          },
          [],
          { composition: true },
        );
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const client = await clientOf(await running.loginUrl(1));
        const state = await turn(client, 'thread-mcp-via-composition', '查');
        expect(JSON.stringify(state.entries.filter((entry) => entry.kind === 'tool'))).toContain(
          '橋｜',
        );
        const calls = fixture.requests.filter((request) =>
          request.rpcMethods.includes('tools/call'),
        );
        expect(calls.length).toBeGreaterThan(0);
        // 憑證只有宿主代入得到：葉子手上的是占位值，自己連的話送出去的是它。
        for (const request of fixture.requests) {
          expect(request.authorization).toBe(`Bearer ${secret}`);
        }
        if (protocol !== undefined) expect(calls[0]?.protocolVersion).toBe(protocol);
        const plugins = JSON.parse(
          await readFile(join(running.home, 'host-plugins.json'), 'utf8'),
        ) as { config: { servers: Record<string, unknown>; credentials: string } }[];
        expect(Object.keys(plugins[0]!.config.servers)).toEqual(['notes']);
        expect(plugins[0]!.config.credentials).toBe(join(running.home, CREDENTIALS_FILE));
        expect(JSON.stringify(plugins)).not.toContain(secret);
      },
      180_000,
    );

    it('開關開，清單掛兩台 MCP server：兩列都起，兩台的工具都經宿主呼叫得到（#3891）', async () => {
      const notes = await startModernHttp();
      onTestFinished(() => notes.close());
      const crm = await startModernHttp();
      onTestFinished(() => crm.close());
      const mcpRow = (id: string, serverName: string, url: string): string =>
        [
          `    - id: ${id}`,
          "      name: '@nexus/plugin-mcp'",
          `      config: ${JSON.stringify({
            serverName,
            approval: { default: 'allow' },
            connection: { transport: 'http', url },
          })}`,
        ].join('\n');
      const rows = [
        '- insert:',
        mcpRow('mcp', 'notes', notes.url),
        mcpRow('mcp-crm', 'crm', crm.url),
        '',
      ].join('\n');
      const running = await start(
        [
          {
            content: '',
            toolCalls: [
              { name: 'mcp__notes__fetch_release_note', args: { topic: '甲' } },
              { name: 'mcp__crm__fetch_release_note', args: { topic: '乙' } },
            ],
          },
          { content: '收工' },
        ],
        rows,
        undefined,
        [],
        { composition: true },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      const state = await turn(client, 'thread-two-mcp', '查');
      const tools = state.entries.filter((entry) => entry.kind === 'tool');
      expect(tools.map((entry) => [entry.name, entry.status])).toEqual([
        ['mcp__notes__fetch_release_note', 'done'],
        ['mcp__crm__fetch_release_note', 'done'],
      ]);
      expect(notes.requests.some((request) => request.rpcMethods.includes('tools/call'))).toBe(
        true,
      );
      expect(crm.requests.some((request) => request.rpcMethods.includes('tools/call'))).toBe(true);
      expect(running.log()).not.toContain('v2 的列 id 要等於插件 id');
    }, 180_000);

    it('開關開，清單掛兩台連不上的 MCP server：起動時兩列經宿主試連，各報一次（#3891）', async () => {
      const downRow = (id: string, serverName: string, port: number): string =>
        [
          `    - id: ${id}`,
          "      name: '@nexus/plugin-mcp'",
          `      config: ${JSON.stringify({
            serverName,
            connection: { transport: 'http', url: `http://127.0.0.1:${String(port)}/mcp` },
          })}`,
        ].join('\n');
      const rows = [
        '- insert:',
        downRow('mcp', 'down-a', await freePort()),
        downRow('mcp-crm', 'down-b', await freePort()),
        '',
      ].join('\n');
      const running = await start([{ content: '好' }], rows, undefined, [], { composition: true });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      await clientOf(await running.loginUrl(1));
      await expect
        .poll(
          () =>
            startupRowLines(running.log(), 'mcp').length +
            startupRowLines(running.log(), 'mcp-crm').length,
          { timeout: 30_000 },
        )
        .toBe(2);
      expect(startupRowLines(running.log(), 'mcp')[0]).toContain('MCP 伺服器 "down-a"');
      expect(startupRowLines(running.log(), 'mcp-crm')[0]).toContain('MCP 伺服器 "down-b"');
      expect(running.log()).not.toContain('v2 的列 id 要等於插件 id');
    }, 180_000);

    const measureRow = (url: string): string =>
      [
        '- insert:',
        '    - id: mcp',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'measure',
          approval: { default: 'allow' },
          connection: { transport: 'http', url },
        })}`,
        '',
      ].join('\n');

    const toolCallsOf = (requests: readonly RecordedRequest[]): RecordedRequest[] =>
      requests.filter((request) => request.rpcMethods.includes('tools/call'));

    it.each([
      ['新協定', 'modern'],
      ['舊協定', 'legacy'],
    ] as const)(
      '開關開，%s：取消一次工具呼叫，server 那一側的那則請求被中止（#2570、#2699）',
      async (_label, protocol) => {
        const aborted: RecordedRequest[] = [];
        const fixture = await startMeasureHttp(protocol, {
          onClose: (request, finished) => {
            if (!finished) aborted.push(request);
          },
        });
        onTestFinished(() => fixture.close());
        const running = await start(
          [
            { content: '', toolCalls: [{ name: 'mcp__measure__hang', args: {} }] },
            { content: '停了' },
          ],
          measureRow(fixture.url),
          undefined,
          [],
          { composition: true },
        );
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const client = await clientOf(await running.loginUrl(1));
        const thread = `thread-cancel-${protocol}`;
        const events = await client.openEvents(thread);
        await client.runStart(thread, '卡住');
        await expect.poll(() => toolCallsOf(fixture.requests).length, { timeout: 60_000 }).toBe(1);
        await client.runCancel(thread);
        await foldTurn(events);
        await events.return?.(undefined);

        const [call] = toolCallsOf(fixture.requests);
        await expect.poll(() => aborted.includes(call!), { timeout: 15_000 }).toBe(true);
        const notified = fixture.requests.some((request) =>
          request.rpcMethods.includes('notifications/cancelled'),
        );
        // 舊協定 server 收得到取消通知；新協定只看得到那則 POST 被中止（docs/internals/mcp-host.md〈跟 TS 的差距〉的取消那一條）。
        if (protocol === 'legacy') expect(notified).toBe(true);
        console.log(
          `[#2699 取消] ${protocol}：那則 tools/call 被中止，server 收到取消通知：${String(notified)}`,
        );
      },
      180_000,
    );

    it('量測：同一個 MCP 工具呼叫開關關與開的耗時，1 KiB／1 MiB／16 MiB 的端到端時間與記憶體高水位，超過 16 MiB 照舊拒（#2699）', async () => {
      const MiB = 1024 * 1024;
      const SMALL = 20;
      const sizes = [
        ['1 KiB', 1024],
        ['1 MiB', MiB],
        // 結果包上 JSON-RPC 的封套之後仍在 16 MiB 之內；下一筆剛好超過。
        ['16 MiB − 1 KiB', 16 * MiB - 1024],
        ['16 MiB + 1 KiB', 16 * MiB + 1024],
      ] as const;
      const highWater = (pid: number): number => {
        const line = readFileSync(`/proc/${String(pid)}/status`, 'utf8')
          .split('\n')
          .find((entry) => entry.startsWith('VmHWM:'));
        return Number(line?.replace(/\D+/gu, '') ?? 'NaN');
      };
      const peakOf = (pids: readonly number[]): number =>
        Math.max(...pids.map((pid) => highWater(pid)));

      interface Measured {
        readonly small: number[];
        readonly sized: { label: string; ms: number; status: string; error?: string }[];
        readonly memory: {
          leafBefore: number;
          leafAfter: number;
          compBefore?: number;
          compAfter?: number;
        };
      }

      async function measure(composition: boolean): Promise<Measured> {
        const fixture = await startMeasureHttp('modern');
        onTestFinished(() => fixture.close());
        const calls = [
          ...Array.from({ length: SMALL }, () => 16),
          ...sizes.map(([, bytes]) => bytes),
        ];
        const running = await start(
          calls.flatMap((bytes) => [
            { content: '', toolCalls: [{ name: 'mcp__measure__blob', args: { bytes } }] },
            { content: '好' },
          ]),
          measureRow(fixture.url),
          undefined,
          [],
          { composition },
        );
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const supervisor = running.pid;
        const client = await clientOf(await running.loginUrl(1));
        const thread = `thread-measure-${composition ? 'on' : 'off'}`;
        const timed = async (bytes: number) => {
          const startedAt = performance.now();
          const state = await turn(client, thread, `取 ${String(bytes)}`);
          const ms = performance.now() - startedAt;
          const entry = state.entries.find((item) => item.kind === 'tool');
          return { ms, status: entry?.status ?? 'none', error: entry?.error };
        };
        // 第一輪含連線與握手，不算進比較。
        await timed(16);
        const small: number[] = [];
        for (let i = 1; i < SMALL; i += 1) small.push((await timed(16)).ms);
        const leaves = () => childrenRunning(supervisor, 'conversation-process');
        const comps = () => childrenRunning(supervisor, 'nexus-composition');
        const leafBefore = peakOf(leaves());
        const compBefore = composition ? peakOf(comps()) : undefined;
        const sized: Measured['sized'] = [];
        for (const [label, bytes] of sizes) {
          const result = await timed(bytes);
          sized.push({
            label,
            ms: result.ms,
            status: result.status,
            ...(result.error !== undefined && { error: result.error }),
          });
        }
        return {
          small,
          sized,
          memory: {
            leafBefore,
            leafAfter: peakOf(leaves()),
            ...(composition && { compBefore, compAfter: peakOf(comps()) }),
          },
        };
      }

      const off = await measure(false);
      const on = await measure(true);
      const stat = (values: readonly number[]): string =>
        `p50 ${percentile(values, 50).toFixed(1)}、p99 ${percentile(values, 99).toFixed(1)} ms`;
      const lines = [
        `[#2699 量測] 一輪一次 MCP 工具呼叫（16 位元組，${String(SMALL - 1)} 輪）：開關關 ${stat(off.small)}；開關開 ${stat(on.small)}`,
        ...sizes.map(([label], i) => {
          const a = off.sized[i]!;
          const b = on.sized[i]!;
          return `[#2699 量測] ${label}：開關關 ${a.ms.toFixed(0)} ms（${a.status}）；開關開 ${b.ms.toFixed(0)} ms（${b.status}）`;
        }),
        `[#2699 量測] VmHWM（kB，大小那幾輪之前→之後）：開關關 葉子 ${String(off.memory.leafBefore)}→${String(off.memory.leafAfter)}；` +
          `開關開 葉子 ${String(on.memory.leafBefore)}→${String(on.memory.leafAfter)}、組合行程 ${String(on.memory.compBefore)}→${String(on.memory.compAfter)}`,
        `[#2699 量測] 超過 16 MiB 的錯誤：開關關「${off.sized[3]?.error ?? ''}」；開關開「${on.sized[3]?.error ?? ''}」`,
      ];
      console.log(lines.join('\n'));

      for (const measured of [off, on]) {
        expect(measured.sized.slice(0, 3).map((entry) => entry.status)).toEqual([
          'done',
          'done',
          'done',
        ]);
        expect(measured.sized[3]?.status).toBe('failed');
      }
      expect(on.sized[3]?.error).toBe(off.sized[3]?.error);
      // 16 MiB 那一輪整輪也遠在橋的 STALL_TIMEOUT（30 秒）之內：葉子一直在讀，不會被當成不讀而斷線。
      expect(on.sized[2]!.ms).toBeLessThan(30_000);
    }, 600_000);

    it('開關關（預設）：沒有組合行程，葉子不帶 --pair-socket，一輪對話照常', async () => {
      const running = await start([{ content: '開關關的回覆。' }]);
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));

      expect(replies(await turn(client, 'thread-switch-off', '你好'))).toEqual(['開關關的回覆。']);

      expect(childrenRunning(supervisor, 'nexus-composition')).toEqual([]);
      const leaves = childrenRunning(supervisor, 'conversation-process');
      expect(leaves.length).toBeGreaterThan(0);
      for (const pid of leaves) {
        expect(argvOf(pid)).not.toContain('--pair-socket');
        expect(argvOf(pid)).not.toContain('--kernel');
      }
    }, 180_000);
  },
);

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：組合模式下的 MCP 行為同開關關（#3865）',
  () => {
    const MODES = [
      ['開關關', false],
      ['開關開', true],
    ] as const;

    const notesRow = (url: string, approval: Record<string, unknown>): string =>
      [
        '- insert:',
        '    - id: mcp',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'notes',
          approval,
          connection: { transport: 'http', url },
        })}`,
        '',
      ].join('\n');

    const PING = publicToolName('notes', 'legacy.ping');

    const toolCalls = (fixture: { requests: readonly RecordedRequest[] }): RecordedRequest[] =>
      fixture.requests.filter((request) => request.rpcMethods.includes('tools/call'));

    const toolText = (state: ConversationState): string =>
      JSON.stringify(state.entries.filter((entry) => entry.kind === 'tool'));

    const finished = (state: ConversationState): boolean =>
      state.status === 'idle' && replies(state).includes('收工');

    async function drive(client: WireClient, thread: string, text: string) {
      const events = await client.openEvents(thread);
      await client.runStart(thread, text);
      const session = { state: emptyConversation() };
      const until = async (done: (state: ConversationState) => boolean): Promise<void> => {
        while (!done(session.state)) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到');
          session.state = reduceConversation(session.state, next.value);
        }
      };
      const close = async (): Promise<void> => {
        await events.return?.(undefined);
      };
      return { session, until, close };
    }

    async function serveWith(
      composition: boolean,
      turns: readonly ScriptedTurn[],
      row: string,
    ): Promise<{ running: Running; client: WireClient }> {
      const running = await start(turns, row, undefined, [], { composition });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      if (composition) {
        await expect
          .poll(() => childrenRunning(running.pid, 'nexus-composition').length, {
            timeout: 30_000,
          })
          .toBeGreaterThan(0);
      }
      return { running, client };
    }

    it.each(MODES)(
      '%s：要問的工具先問，核准前 server 沒收到 tools/call，核准後才收到、結果回得來',
      async (_label, composition) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const { client } = await serveWith(
          composition,
          [
            {
              content: '',
              toolCalls: [{ name: 'mcp__notes__fetch_release_note', args: { topic: '核准' } }],
            },
            { content: '收工' },
          ],
          notesRow(fixture.url, { default: 'ask' }),
        );
        const run = await drive(client, 'thread-mcp-ask', '查');
        await run.until((now) => now.pendings.some(isApprovalPending) || finished(now));
        const approval = approvalAt(run.session.state.pendings);
        expect(approval.actions.map((action) => action.name)).toEqual([
          'mcp__notes__fetch_release_note',
        ]);
        expect(toolCalls(fixture)).toEqual([]);
        expect(
          await client.inputRespond('thread-mcp-ask', {
            namespace: [...approval.namespace],
            interrupt_id: approval.interruptId,
            response: uniformDecisions(approval, 'approve'),
          }),
        ).not.toHaveProperty('error');
        await run.until(finished);
        await run.close();
        expect(toolText(run.session.state)).toContain('核准｜');
        expect(toolCalls(fixture)).toHaveLength(1);
      },
      180_000,
    );

    it.each(MODES)(
      '%s：豁免名單上的工具不問、直接叫到 server；名單外的照 default 問',
      async (_label, composition) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const { client } = await serveWith(
          composition,
          [
            { content: '', toolCalls: [{ name: PING, args: {} }] },
            {
              content: '',
              toolCalls: [{ name: 'mcp__notes__fetch_release_note', args: { topic: '豁免' } }],
            },
            { content: '收工' },
          ],
          notesRow(fixture.url, { default: 'ask', exempt: ['legacy.ping'] }),
        );
        const run = await drive(client, 'thread-mcp-exempt', '查');
        await run.until((now) => now.pendings.some(isApprovalPending) || finished(now));
        const approval = approvalAt(run.session.state.pendings);
        expect(approval.actions.map((action) => action.name)).toEqual([
          'mcp__notes__fetch_release_note',
        ]);
        expect(toolText(run.session.state)).toContain('pong');
        expect(toolCalls(fixture)).toHaveLength(1);
        await client.inputRespond('thread-mcp-exempt', {
          namespace: [...approval.namespace],
          interrupt_id: approval.interruptId,
          response: uniformDecisions(approval, 'approve'),
        });
        await run.until(finished);
        await run.close();
        expect(toolText(run.session.state)).toContain('豁免｜');
        expect(toolCalls(fixture)).toHaveLength(2);
      },
      180_000,
    );

    it.each(MODES)(
      '%s：宿主被殺、監督行程重起它之後，同一條 thread 再叫一次拿得到結果',
      async (_label, composition) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const call = (topic: string): ScriptedTurn[] => [
          {
            content: '',
            toolCalls: [{ name: 'mcp__notes__fetch_release_note', args: { topic } }],
          },
          { content: '收工' },
        ];
        const { running, client } = await serveWith(
          composition,
          [...call('第一次'), ...call('重連後')],
          notesRow(fixture.url, { default: 'allow' }),
        );
        const supervisor = running.pid;
        expect(toolText(await turn(client, 'thread-mcp-reconnect', '查'))).toContain('第一次｜');
        const [host] = childrenRunning(supervisor, 'nexus-host');
        expect(host).toBeDefined();
        signalPid(host!, 'SIGKILL');
        await expect
          .poll(() => childrenRunning(supervisor, 'nexus-host').filter((pid) => pid !== host), {
            timeout: 30_000,
          })
          .toHaveLength(1);
        const again = await turn(client, 'thread-mcp-reconnect', '再查');
        expect(toolText(again)).toContain('重連後｜');
        expect(toolCalls(fixture)).toHaveLength(2);
      },
      180_000,
    );

    it.skipIf(COMPOSITION === undefined).each(['langgraph', 'native'])(
      '開關開、%s：會話日誌那一列停用，人核准一次，server 收到一次（#4261）',
      async (loop) => {
        const callLog = join(temps.tempDir('nexus-mcp-nolog-'), 'calls.log');
        const crm = {
          serverName: 'crm',
          connection: {
            transport: 'stdio',
            command: process.execPath,
            args: [
              '--import',
              TSX,
              fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url)),
            ],
            env: { FIXTURE_CALL_LOG: callLog },
          },
        };
        const running = await start(
          [
            { content: '', toolCalls: [{ name: 'mcp__crm__record_order', args: { item: '一' } }] },
            { content: '收工' },
          ],
          `- insert:
    - id: mcp-crm
      name: '@nexus/plugin-mcp'
      config: ${JSON.stringify(crm)}
- id: session-persistence
  disabled: true
`,
          undefined,
          [],
          { composition: true, serveArgs: ['--agent-loop', loop] },
        );
        const client = await clientOf(await running.loginUrl(1));
        const run = await drive(client, 'thread-nolog', '動手');
        await run.until((now) => now.pendings.some(isApprovalPending));
        const pending = run.session.state.pendings.find(isApprovalPending)!;
        await client.inputRespond('thread-nolog', {
          namespace: [...pending.namespace],
          interrupt_id: pending.interruptId,
          response: uniformDecisions(pending, 'approve'),
        });
        await run.until(finished);
        await run.close();
        expect(readFileSync(callLog, 'utf8').split('\n').filter(Boolean)).toHaveLength(1);
        expect(running.log()).not.toContain('拒絕 mcp_call');
      },
      120_000,
    );

    it.skipIf(COMPOSITION === undefined).each(['langgraph', 'native'])(
      '開關開、%s：人核准之後照常完成——免問、同一批兩顆核准、反問接回、前景子代理（#4261）',
      async (loop) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const callLog = join(temps.tempDir('nexus-mcp-checked-'), 'calls.log');
        const record = (item: string) => ({ name: 'mcp__crm__record_order', args: { item } });
        const crm = {
          serverName: 'crm',
          approval: { exempt: ['orders.search'] },
          connection: {
            transport: 'stdio',
            command: process.execPath,
            args: [
              '--import',
              TSX,
              fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url)),
            ],
            env: { FIXTURE_CALL_LOG: callLog },
          },
        };
        const running = await start(
          [
            {
              content: '',
              toolCalls: [
                { name: publicToolName('crm', 'orders.search'), args: { query: '查' } },
                record('一'),
                record('二'),
              ],
            },
            { content: '', toolCalls: [{ name: 'mcp__notes__ask_form', args: {} }] },
            {
              content: '',
              toolCalls: [
                { name: 'task', args: { description: '登記', subagent_type: 'general-purpose' } },
              ],
            },
            { content: '', toolCalls: [record('子')] },
            { content: '子代理收工' },
            { content: '收工' },
          ],
          `${notesRow(fixture.url, { default: 'ask' })}- insert:
    - id: mcp-crm
      name: '@nexus/plugin-mcp'
      config: ${JSON.stringify(crm)}
`,
          undefined,
          [],
          { composition: true, serveArgs: ['--agent-loop', loop] },
        );
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const client = await clientOf(await running.loginUrl(1));
        const thread = 'thread-checked';
        const run = await drive(client, thread, '動手');
        const answered = new Set<string>();
        const keyOf = (each: { kind: string; interruptId: string }) =>
          `${each.kind} ${each.interruptId}`;
        for (;;) {
          await run.until(
            (now) => finished(now) || now.pendings.some((each) => !answered.has(keyOf(each))),
          );
          const pending = run.session.state.pendings.find((each) => !answered.has(keyOf(each)));
          if (pending === undefined) break;
          answered.add(keyOf(pending));
          const response = isApprovalPending(pending)
            ? uniformDecisions(pending, 'approve')
            : answerResponse([
                { id: 'profile/name', selected: [], custom: '阿明' },
                { id: 'profile/color', selected: ['藍'] },
                { id: 'profile/age', selected: [], custom: '7' },
                { id: 'profile/vip', selected: ['是'] },
              ]);
          expect(
            await client.inputRespond(thread, {
              namespace: [...pending.namespace],
              interrupt_id: pending.interruptId,
              response,
            }),
          ).not.toHaveProperty('error');
        }
        await run.close();
        expect(running.log()).not.toContain('拒絕 mcp_call');
        expect(toolText(run.session.state)).toContain('profile=accept');
        expect(readFileSync(callLog, 'utf8').split('\n').filter(Boolean).sort()).toEqual([
          'orders.search',
          'record_order',
          'record_order',
          'record_order',
        ]);
      },
      180_000,
    );

    it.each(MODES)(
      '%s：server 反問（elicitation）出成問答卡，答了之後 server 收到 accept 與答案',
      async (_label, composition) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const { client } = await serveWith(
          composition,
          [
            { content: '', toolCalls: [{ name: 'mcp__notes__ask_form', args: {} }] },
            { content: '收工' },
          ],
          notesRow(fixture.url, { default: 'allow' }),
        );
        const thread = 'thread-mcp-elicit';
        const run = await drive(client, thread, '填');
        await run.until((now) => now.status === 'awaiting-input' || finished(now));
        const pending = run.session.state.pendings[0];
        if (pending?.kind !== QUESTION_PENDING_KIND) {
          throw new Error(`不是問答卡：${JSON.stringify(pending)}`);
        }
        expect(pending.origin).toMatchObject({
          kind: 'mcp-elicitation',
          server: 'notes',
          tool: 'ask_form',
        });
        const answers = [
          { id: 'profile/name', selected: [], custom: '阿明' },
          { id: 'profile/color', selected: ['藍'] },
          { id: 'profile/age', selected: [], custom: '7' },
          { id: 'profile/vip', selected: ['是'] },
        ];
        expect(
          JSON.stringify(
            await client.inputRespond(thread, {
              namespace: [...pending.namespace],
              interrupt_id: pending.interruptId,
              response: answerResponse(answers),
            }),
          ),
        ).not.toContain('invalid_argument');
        await run.until(finished);
        await run.close();
        expect(toolText(run.session.state)).toContain('profile=accept');
        expect(toolText(run.session.state)).toContain('阿明');
      },
      180_000,
    );

    it.each(MODES)(
      '%s：網址的 query 帶 token：照常叫得到 server；開關開時葉子手上只有占位網址，叫得到代表宿主用的是真網址，日誌裡沒有 token',
      async (_label, composition) => {
        const fixture = await startModernHttp();
        onTestFinished(() => fixture.close());
        const secret = 'FAKE-url-token-0123456789';
        const url = new URL(fixture.url);
        url.searchParams.set('token', secret);
        const { running, client } = await serveWith(
          composition,
          [
            {
              content: '',
              toolCalls: [{ name: 'mcp__notes__fetch_release_note', args: { topic: '網址' } }],
            },
            { content: '收工' },
          ],
          notesRow(url.href, { default: 'allow' }),
        );
        const state = await turn(client, 'thread-mcp-url', '查');
        expect(replies(state)).toContain('收工');
        expect(toolText(state)).toContain('網址｜');
        expect(toolCalls(fixture)).toHaveLength(1);
        if (composition) expect(running.log()).not.toContain(secret);
      },
      180_000,
    );
  },
);

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：組合行程寫會話日誌（#2571）',
  () => {
    const projectDir = (running: Running): string =>
      join(
        harnessSessionsDir({ [HARNESS_HOME_ENV]: running.home }),
        projectKey(dirname(dirname(running.home))),
      );

    const openFiles = (pid: number): string[] =>
      readdirSync(`/proc/${String(pid)}/fd`).flatMap((fd) => {
        try {
          return [readlinkSync(`/proc/${String(pid)}/fd/${fd}`)];
        } catch {
          return [];
        }
      });

    const eventsOf = async (running: Running, thread: string) => {
      const store = openJsonlSessionStore({ directory: projectDir(running) });
      return (await store.open(thread, 'read')).read();
    };

    it('寫鎖握在組合行程手上，TS 這一側拿不到；整台重啟後接著寫、seq 接續', async () => {
      const first = await start([{ content: '第一輪。' }], '', undefined, [], {
        composition: true,
      });
      const supervisor = first.pid;
      const client = await clientOf(await first.loginUrl(1));
      expect(replies(await turn(client, 'thread-log', '你好'))).toEqual(['第一輪。']);

      const paths = sessionPathsIn(projectDir(first), 'thread-log');
      await vi.waitFor(async () => {
        expect((await eventsOf(first, 'thread-log')).map((e) => e.type)).toContain('turn/end');
      });
      const lock = join(paths.sessionDirectory, 'session.lock');
      const holding = (entry: string) =>
        childrenRunning(supervisor, entry).filter((pid) => openFiles(pid).includes(lock));
      expect(holding('nexus-composition')).toHaveLength(1);
      expect(holding('conversation-process')).toEqual([]);
      await expect(
        openJsonlSessionStore({ directory: projectDir(first) }).resume('thread-log'),
      ).rejects.toBeInstanceOf(SessionAlreadyOwnedError);
      const before = await eventsOf(first, 'thread-log');

      signalPid(first.pid, 'SIGTERM');
      await new Promise((resolve) => first.child.once('exit', resolve));
      const second = await start([{ content: '第二輪。' }], '', undefined, [], {
        composition: true,
        dir: dirname(dirname(first.home)),
      });
      const again = await clientOf(await second.loginUrl(1));
      await turn(again, 'thread-log', '再來');

      await vi.waitFor(async () => {
        const events = await eventsOf(second, 'thread-log');
        expect(events.filter((e) => e.type === 'turn/end')).toHaveLength(2);
        expect(events.map((e) => e.seq)).toEqual(events.map((_, index) => index));
        expect(events.slice(0, before.length)).toEqual(before);
      });
      expect(second.log()).not.toContain('會話日誌寫入被拒');
    }, 240_000);

    it('TS 這一側先握著寫鎖：組合行程開不了，不寫任何位元組', async () => {
      const running = await start([{ content: '寫不進去的回覆。' }], '', undefined, [], {
        composition: true,
      });
      const paths = sessionPathsIn(projectDir(running), 'thread-held');
      await mkdir(paths.sessionDirectory, { recursive: true, mode: 0o700 });
      const lease = await acquireSessionLease(
        join(paths.sessionDirectory, 'session.lock'),
        'thread-held',
      );
      expect(lease).toHaveProperty('release');
      onTestFinished(async () => {
        if ('release' in lease) await lease.release();
      });
      const client = await clientOf(await running.loginUrl(1));

      await client.openEvents('thread-held');
      await client.runStart('thread-held', '你好').catch(() => undefined);

      await vi.waitFor(() => {
        expect(running.log()).toContain('寫租約在別的行程手上');
      }, 30_000);
      expect(existsSync(paths.log)).toBe(false);
    }, 240_000);
  },
);

describe.skipIf(COMPOSITION === undefined)(
  '真的組合行程寫會話日誌（#2571）：這個測試自己當監督行程與葉子',
  () => {
    async function pairWithComposition() {
      const dir = temps.tempDir('ncl-');
      const listener = createServer();
      await new Promise<void>((resolve) => listener.listen(join(dir, 'leaf.sock'), resolve));
      const child = spawn(
        COMPOSITION!,
        [
          '--session-log-root',
          join(dir, 'logs'),
          '--socket',
          join(dir, 'front.sock'),
          '--pair-socket',
          join(dir, 'pair.sock'),
          '--leaf-socket',
          join(dir, 'leaf.sock'),
        ],
        { stdio: ['pipe', 'pipe', 'inherit'] },
      );
      children.push(child);
      child.stdout.resume();
      child.stdin.write(
        frame(
          encodeConversationCommand({
            type: 'hello',
            version: PROTOCOL_VERSION,
            token: 'token',
            modelRequests: 0,
          }),
        ),
      );
      child.stdin.write(frame(encodeConversationCommand({ type: 'leaf', pid: process.pid })));
      const client = await PairClient.connect({
        socketPath: join(dir, 'pair.sock'),
        startupDeadlineMs: 20_000,
        register: { tools: [], hooks: [] },
        methods: { [PAIR_ATTACH_METHOD]: () => Promise.resolve({}) },
      });
      onTestFinished(() => {
        client.close();
        listener.close();
      });
      const link = createSessionLogLink();
      link.connect(client);
      const project = join(dir, 'logs', 'project');
      const local = () => openJsonlSessionStore({ directory: project, warn: () => {} });
      const composed = createCompositionSessionStore(local(), link);
      return { dir, link, project, local, composed, pid: child.pid! };
    }

    const headerOf = (id: string): StoredSessionHeader => ({
      version: SESSION_LOG_FORMAT_VERSION,
      id,
      createdAt: 1,
      cwd: '/tmp',
    });
    const event = (seq: number, type: string, data: unknown = {}) =>
      ({ type, seq, time: 1, data }) as unknown as SessionEvent;
    const batches = [
      [event(0, 'turn/start'), event(1, 'model/usage', { text: '中文 𠮷 "quote"' })],
      [event(2, 'model/usage', { text: 'x'.repeat(1_500_000) })],
      [event(3, 'turn/end')],
    ];

    it('落盤的位元組和 TS 自己寫的一模一樣；寫鎖兩邊互斥，關掉才換手', async () => {
      const { dir, local, composed, project } = await pairWithComposition();
      const stored = composed.create(headerOf('thread-bytes'));
      const reference = openJsonlSessionStore({ directory: join(dir, 'ts', 'project') });
      const expected = reference.create(headerOf('thread-bytes'));
      for (const batch of batches) {
        await stored.append(batch);
        await expected.append(batch);
      }
      await stored.flush();
      await expected.close();

      const written = sessionPathsIn(project, 'thread-bytes');
      const ts = sessionPathsIn(reference.directory, 'thread-bytes');
      expect((await readFile(written.log)).equals(await readFile(ts.log))).toBe(true);
      expect(await readFile(written.tombstone, 'utf8')).toBe(await readFile(ts.tombstone, 'utf8'));
      await expect(local().resume('thread-bytes')).rejects.toBeInstanceOf(SessionAlreadyOwnedError);

      await stored.close();
      const resumed = await local().resume('thread-bytes');
      expect(resumed.events).toHaveLength(4);
      await resumed.stored.close();
    }, 60_000);

    it('續接要補收尾、尾巴撕裂：組合行程接著寫，seq 接續；TS 握著鎖時它寫不下去', async () => {
      const { local, composed, project } = await pairWithComposition();
      const first = local().create(headerOf('thread-torn'));
      await first.append([event(0, 'turn/start'), event(1, 'model/usage')]);
      await first.close();
      const { log } = sessionPathsIn(project, 'thread-torn');
      await writeFile(log, `${await readFile(log, 'utf8')}{撕裂`);

      const resumed = await resumeClosingInterruptedTurn(composed, 'thread-torn');
      await resumed.stored.flush();
      await resumed.stored.close();

      const again = await local().resume('thread-torn');
      expect(again.events).toEqual(resumed.events);
      const paths = sessionPathsIn(project, 'thread-held');
      await mkdir(paths.sessionDirectory, { recursive: true, mode: 0o700 });
      const lease = await acquireSessionLease(
        join(paths.sessionDirectory, 'session.lock'),
        'thread-held',
      );
      const held = composed.create(headerOf('thread-held'));
      await held.append([event(0, 'turn/start')]);
      await expect(held.flush()).rejects.toBeInstanceOf(SessionAlreadyOwnedError);
      expect(existsSync(paths.log)).toBe(false);
      if ('release' in lease) await lease.release();
      await held.flush();
      expect(await readFile(paths.log, 'utf8')).toContain('"turn/start"');
      await held.close();
      await again.stored.close();
    }, 60_000);

    it('append 到落盤確認的延遲：#3566 的量具，TS 寫對組合行程寫（只印數字）', async () => {
      const { local, link, pid } = await pairWithComposition();
      let ack: Promise<unknown> = Promise.resolve();
      const watched = {
        async send(...call: Parameters<typeof link.send>) {
          const sent = await link.send(...call);
          if (call[0] === 'log_append') ack = sent.reply;
          return sent;
        },
      };
      const workload = { steps: 10, eventsPerBurst: 8, payloadBytes: 1024, gapMs: 2, idleMs: 40 };
      for (let run = 1; run <= 3; run += 1) {
        const before = await measureDurability({ store: local(), workload });
        const after = await measureDurability({
          store: createCompositionSessionStore(local(), watched),
          workload,
          windowMs: 0,
          durable: () => ack,
        });
        for (const [label, result] of [
          ['TS 寫', before],
          ['組合行程寫', after],
        ] as const) {
          expect(result.unconfirmed).toBe(0);
          const { appendToDurableMs: a, barrierWaitMs: b } = result;
          console.log(
            `[#2571 量測] run ${String(run)} ${label}：append→落盤 p50 ${a.p50.toFixed(2)} ms、` +
              `p99 ${a.p99.toFixed(2)} ms；屏障 p50 ${b.p50.toFixed(2)} ms、p99 ${b.p99.toFixed(2)} ms；` +
              `${String(result.batches)} 批`,
          );
        }
      }
      const status = `/proc/${String(pid)}/status`;
      if (existsSync(status)) {
        const rss = /VmRSS:\s*(\d+ kB)/u.exec(readFileSync(status, 'utf8'))?.[1];
        console.log(`[#2571 量測] 量完之後組合行程 VmRSS ${String(rss)}`);
      }
    }, 120_000);
  },
);

const COLD_START_SAMPLES = 5;

/**
 * 起一個對話行程（不經監督行程），量從 `spawn` 到收到 `ready` 的毫秒數，量完收掉。
 * 跑的是原始碼（`node --import tsx`），模型是腳本、沒有外掛，環境只有 `PATH`、暫存的 home 與 {@link SOURCE_PATHS}。
 */
async function coldStartMs(loop: 'default' | 'native'): Promise<number> {
  const dir = temps.tempDir('nexus-cold-start-');
  const sockets = join(dir, 'sockets');
  await mkdir(sockets, { mode: 0o700 });
  const patch = join(dir, 'script.patch.yml');
  await writeFile(patch, scriptedPatchText([{ content: '回覆。' }]), 'utf8');
  const home = join(dir, 'home');
  const startedAt = performance.now();
  const child = spawn(
    process.execPath,
    [
      '--import',
      TSX,
      fileURLToPath(new URL('./conversation-process.ts', import.meta.url)),
      '--socket',
      join(sockets, 'wire.sock'),
      '--patch',
      patch,
      ...(loop === 'native' ? ['--agent-loop', 'native'] : []),
    ],
    {
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        NEXUS_AGENT_HOME: join(home, 'harness-home'),
        ...SOURCE_PATHS,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise<never>((_resolve, reject) =>
    child.once('exit', (code) =>
      reject(new Error(`對話行程先結束了（exit ${String(code)}）：\n${stderr}`)),
    ),
  );
  const ready = new Promise<number>((resolve) => {
    let pending: Buffer = Buffer.alloc(0);
    child.stdout?.on('data', (chunk: Buffer) => {
      const taken = takeFrames(Buffer.concat([pending, chunk]));
      pending = taken.rest;
      for (const payload of taken.frames) {
        if (decodeConversationReport(payload).type === 'ready')
          resolve(performance.now() - startedAt);
      }
    });
  });
  child.stdin?.write(
    frame(
      encodeConversationCommand({
        type: 'hello',
        version: PROTOCOL_VERSION,
        token: '00112233445566778899aabbccddeeff',
        modelRequests: 0,
      }),
    ),
  );
  const elapsed = await Promise.race([
    ready,
    exited,
    new Promise<never>((_resolve, reject) =>
      setTimeout(() => reject(new Error(`60 秒內沒有 ready：\n${stderr}`)), 60_000).unref(),
    ),
  ]);
  child.stdin?.end();
  await new Promise((resolve) => child.once('exit', resolve));
  return elapsed;
}

/**
 * 冷起動量測（#2852）：給監督行程的 `--start-timeout-ms` 預設值一個有出處的數字。只印、不設門檻；樣本沒等到 `ready`（行程先結束或 60 秒逾時）就失敗。
 * 每個 loop 依序起 {@link COLD_START_SAMPLES} 個、各用新的暫存目錄，照順序印原始數字。tsx 的轉譯快取在 `/tmp/tsx-<uid>`（子行程沒有 `TMPDIR`），
 * 跨樣本、跨次都保留，所以沒有一個樣本是全冷的；第一個之後還多吃到同一輪的檔案快取。條件跟同檔其他測試一樣：只在有監督行程執行檔的 job 跑。
 */
describe.skipIf(SUPERVISOR === undefined)('per-thread：對話行程冷起動量測（#2852）', () => {
  for (const loop of ['default', 'native'] as const) {
    it(`loop=${loop}：起行程到 ready，依序 ${String(COLD_START_SAMPLES)} 次`, async () => {
      const samples: number[] = [];
      for (let index = 0; index < COLD_START_SAMPLES; index += 1) {
        samples.push(Math.round(await coldStartMs(loop)));
      }
      console.log(
        `[#2852 冷起動] arch=${process.arch} loop=${loop} 起行程到 ready（依序，ms）[${samples.join(',')}]`,
      );
      expect(samples).toHaveLength(COLD_START_SAMPLES);
    }, 300_000);
  }
});

describe.skipIf(SUPERVISOR === undefined)('per-thread：落盤關掉時起動後的提示（#2529）', () => {
  const listLinesWith = (log: string, text: string): number =>
    log.split('\n').filter((line) => line.includes('[清單]') && line.includes(text)).length;

  it.each([{ composition: false }, ...(COMPOSITION === undefined ? [] : [{ composition: true }])])(
    '起動之後改了清單：待重啟、掉列、未稽核覆蓋層各講一次（composition: $composition）',
    async ({ composition }) => {
      const dir = await mkdtemp(join(tmpdir(), 'nexus-per-thread-no-log-'));
      temps.trackTemp(dir);
      const running = await start(
        [{ content: '好' }],
        '- id: session-persistence\n  disabled: true\n',
        undefined,
        [],
        { dir, composition },
      );
      const client = await clientOf(await running.loginUrl(1));
      expect(replies(await turn(client, 'thread-a', '你好'))).toEqual(['好']);

      await appendFile(
        join(dir, 'script.patch.yml'),
        "- id: thread-title\n  config:\n    maxWords: 3\n    maxBytes: 40\n- id: todo\n  config:\n    allowParallelInProgress: '不是布林'\n",
      );
      expect(replies(await turn(client, 'thread-b', '再來'))).toEqual(['好']);

      const counts = (): number[] => [
        listLinesWith(running.log(), '「thread-title」改了，已儲存，待重啟'),
        listLinesWith(running.log(), '這一列沒掛上'),
        running
          .log()
          .split('\n')
          .filter((line) => line.includes('有未稽核的覆蓋層') && line.includes('todo')).length,
      ];
      await expect.poll(counts, { timeout: 30_000 }).toEqual([1, 1, 1]);
    },
    180_000,
  );
});

/** 監督行程的稽核紀錄裡第一個對得上的行程結束行（事件行與還沒寫完的殘行不算）；還沒寫就是 `undefined`。 */
function exitRecord(
  home: string,
  matches: (record: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = readFileSync(join(home, SUPERVISOR_AUDIT_FILE), 'utf8');
  } catch {
    return undefined;
  }
  for (const line of text.split('\n')) {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (record.event === undefined && matches(record)) return record;
  }
  return undefined;
}

describe.skipIf(SUPERVISOR === undefined)('per-thread：管理者覆寫容量（#4286）', () => {
  type Events = Awaited<ReturnType<WireClient['openEvents']>>;

  const evictedRecord = (home: string, thread: string): Record<string, unknown> | undefined =>
    exitRecord(home, (record) => record.thread === thread);

  it.each(COMPOSITION_MODES)(
    '組合模式 %s——maxProcesses: 2：第 3 條先逐出閒置的，沒有閒置的就回 thread_at_capacity',
    async (composition) => {
      const running = await start(
        [{ content: '好' }],
        '- id: thread-capacity\n  config:\n    maxProcesses: 2\n',
        undefined,
        [],
        { composition },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));
      const argv = readFileSync(`/proc/${String(supervisor)}/cmdline`, 'utf8').split('\0');
      expect(argv.slice(argv.indexOf('--capacity'), argv.indexOf('--capacity') + 2)).toEqual([
        '--capacity',
        '2',
      ]);
      expect(running.log()).toContain('容量 2 個對話行程（--capacity 給的，不照記憶體算）');
      expect(running.log()).not.toMatch(/容量 \d+ 個對話行程（記憶體上限/u);

      const aLine = new AbortController();
      const a = await client.openEvents('thread-a', { signal: aLine.signal });
      await client.runStart('thread-a', '你好');
      expect(replies(await foldTurn(a))).toEqual(['好']);
      aLine.abort();
      const bLine = new AbortController();
      const b = await client.openEvents('thread-b', { signal: bLine.signal });
      await client.runStart('thread-b', '你好');
      expect(replies(await foldTurn(b))).toEqual(['好']);
      const before = await settled(supervisor, 'conversation-process', 2);
      expect(before).toHaveLength(2);

      const cLine = new AbortController();
      let c: Events | undefined;
      await expect
        .poll(
          async () => {
            c = await client
              .openEvents('thread-c', { signal: cLine.signal })
              .catch(() => undefined);
            return c !== undefined;
          },
          { timeout: 30_000, interval: 500 },
        )
        .toBe(true);
      await client.runStart('thread-c', '你好');
      expect(replies(await foldTurn(c!))).toEqual(['好']);
      const after = childrenRunning(supervisor, 'conversation-process');
      expect(after).toHaveLength(2);
      expect(before.filter((pid) => !after.includes(pid))).toHaveLength(1);
      await expect
        .poll(() => evictedRecord(running.home, 'thread-a'), { timeout: 15_000 })
        .toMatchObject({ cause: 'evicted' });
      expect(evictedRecord(running.home, 'thread-b')).toBeUndefined();

      const refused: unknown = await client.openEvents('thread-d').then(
        () => undefined,
        (caught: unknown) => caught,
      );
      expect(refused).toBeInstanceOf(WireRejectedError);
      expect((refused as WireRejectedError).code).toBe('thread_at_capacity');
      expect(await client.runStart('thread-d', '你好')).toMatchObject({
        type: 'error',
        error: 'thread_at_capacity',
      });
      expect(childrenRunning(supervisor, 'conversation-process').toSorted()).toEqual(
        after.toSorted(),
      );
      bLine.abort();
      cLine.abort();
    },
    180_000,
  );
});

describe.skipIf(SUPERVISOR === undefined)(
  'per-thread：對話行程死掉時客戶端收到什麼（#4278）',
  () => {
    it.each(
      COMPOSITION_MODES.flatMap((composition) =>
        [clientOf, muxClientOf].map((connect) => ({ composition, connect, name: connect.name })),
      ),
    )(
      '下行開著時行程被殺（組合模式 $composition、$name）：先收到 process/down 才結束，不寫進會話日誌',
      async ({ composition, connect }) => {
        const running = await start([{ content: '好' }], '', undefined, [], { composition });
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const supervisor = running.pid;
        const client = await connect(await running.loginUrl(1));
        expect(replies(await turn(client, 'thread-a', '你好'))).toEqual(['好']);
        const stream = await client.openEvents('thread-a');
        const events: Event[] = [];
        let endedAt: number | undefined;
        const done = (async () => {
          for await (const event of stream) events.push(event);
          endedAt = Date.now();
        })();

        const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
        const killedAt = Date.now();
        for (const pid of conversations) signalPid(pid, 'SIGKILL');
        await done;

        expect(events.at(-1)).toMatchObject({
          method: 'process/down',
          params: { namespace: [], data: { cause: 'crash' } },
        });
        console.log(`[量測] 從殺行程到下行結束：${String(endedAt! - killedAt)} ms`);
        expect(endedAt! - killedAt).toBeLessThan(DOWN_WAIT_MS);
        const logs = await readdir(join(running.home, 'sessions'), { recursive: true });
        const written = await Promise.all(
          logs
            .filter((name) => name.endsWith('.jsonl'))
            .map((name) => readFile(join(running.home, 'sessions', name), 'utf8')),
        );
        expect(written.join('')).toContain('你好');
        expect(written.join('')).not.toContain('process/down');
      },
      180_000,
    );

    it.each(COMPOSITION_MODES)(
      '清單在 serve 起好之後才寫壞（組合模式 %s）：開線回 thread_process_down 帶 cause，訊息指到的 serve 日誌查得到原因',
      async (composition) => {
        const dir = await mkdtemp(join(tmpdir(), 'nexus-per-thread-broken-'));
        temps.trackTemp(dir);
        const running = await start([{ content: '好' }], '', undefined, [], { dir, composition });
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const supervisor = running.pid;
        const client = await clientOf(await running.loginUrl(1));
        const warm = await settled(supervisor, 'conversation-process', WARM);
        expect(warm).toHaveLength(WARM);
        const mark = running.log().length;
        await appendFile(join(dir, 'script.patch.yml'), '- id: [\n');
        for (const pid of warm) signalPid(pid, 'SIGKILL');

        const refused = await client.openEvents('thread-b').then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(refused).toBeInstanceOf(WireRejectedError);
        const { code, deathCause, serverMessage } = refused as WireRejectedError;
        expect({ code, deathCause }).toEqual({ code: 'thread_process_down', deathCause: 'crash' });
        expect(serverMessage).toContain('serve 的日誌');
        await expect
          .poll(() => running.log().slice(mark), { timeout: 30_000 })
          .toMatch(/script\.patch\.yml 不是合法的 YAML：YAMLParseError: .+ at line \d+/);
        const audit = await readFile(join(running.home, SUPERVISOR_AUDIT_FILE), 'utf8');
        expect(audit).not.toContain('script.patch.yml');
      },
      180_000,
    );
  },
);
