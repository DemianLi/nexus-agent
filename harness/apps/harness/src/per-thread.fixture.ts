/**
 * per-thread 整支跑起來（[#2341](https://github.com/DemianLi/nexus-agent/issues/2341)）：`lib/serve.js --process-model per-thread` 換成真的監督行程，
 * 它起前台與每條 thread 的對話行程，wire 從前台的 port 打。模型換成腳本（`scripted-serve.ts` 那份 patch），讀不到 `.env`。
 *
 * 只在 Linux 跑，`NEXUS_SUPERVISOR_BIN` 指到 `nexus-supervisor`；沒設就跳過。
 *
 * 引用這個檔的 `per-thread.integration.*test.ts` 共用這裡的起動、登入、等待與收尾；`per-thread.integration.mcp-runtime-config.test.ts` 沒有引用，用自己的一份。
 */

import type { ChildProcess } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMuxFetch, createWireClient, WIRE_MUX_PATH } from '@nexus/wire';
import type { AiEntry, ConversationState, MuxSocket, WireClient } from '@nexus/wire';
import { afterEach, onTestFailed } from 'vitest';
import WebSocket from 'ws';

import { fetchWithCookie, foldTurn, loginToServe, SERVE_TEST_PASSWORD } from './fixtures.js';
import { liveModelPatch } from './log-derived-history.fixture.js';
import { CREDENTIALS_FILE } from './credentials.js';
import { freePort } from './free-port.fixture.js';
import { credentialValuesIn, renderFailureReport } from './per-thread-failure-report.fixture.js';
import { PLUGIN_SNAPSHOT_FILE_NAME } from './plugin-snapshot.js';
import { SUPERVISOR_AUDIT_FILE } from './process-launcher.js';
import type { ScriptedTurn } from './scripted-model.js';
import { servePid, spawnServe } from './spawn-serve.js';
import { scriptedPatchText } from './scripted-serve.js';
import { useTempDirs } from './temp-dirs.testkit.js';

export const SUPERVISOR = process.env.NEXUS_SUPERVISOR_BIN;

/** `nexus-composition` 的執行檔：一對（#2769）的整合測試要它；沒設就跳過。 */
export const COMPOSITION = process.env.NEXUS_COMPOSITION_BIN;

export const COMPOSITION_MODES = COMPOSITION === undefined ? [false] : [false, true];

/** 編好的 serve（`per-thread-lib.global-setup.ts` 編）：監督行程起的前台與對話行程也是同目錄的 `lib/*.js`。 */
const SERVE = fileURLToPath(new URL('../lib/serve.js', import.meta.url));
/** `single: true` 起的：行程內單一 server 的測試入口。 */
const SERVE_IN_PROCESS = fileURLToPath(new URL('../lib/serve-in-process.js', import.meta.url));

export const TSX = import.meta.resolve('tsx');

export const SOURCE_PATHS =
  process.env.TSX_TSCONFIG_PATH === undefined
    ? {}
    : { TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH };

const LISTENING_URL = /nexus-agent 在 (http:\/\/127\.0\.0\.1:\d+)\//g;

export interface Running {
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

/** {@link usePerThread} 的 `start` 收的其餘選項。 */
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
  /** 接在 `node` 後面、入口檔前面的旗標；前台與對話行程也帶著（啟動器往下傳 `execArgv`）。 */
  readonly nodeArgs?: readonly string[];
  /** 接在啟動器的旗標**之後**交給監督行程：同名旗標後面的算，蓋得掉啟動器給的（例如 `--idle-ms`）。 */
  readonly supervisorOverrides?: readonly string[];
}

/** 監督行程（就是我們起的那個 pid，`execve` 換了程式不換 pid）底下，命令列含 `entry` 的子行程。 */
export function childrenRunning(parent: number, entry: string): number[] {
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
export async function liveThreadsOf(home: string): Promise<string[]> {
  const rows = (
    JSON.parse(await readFile(join(home, PLUGIN_SNAPSHOT_FILE_NAME), 'utf8')) as {
      rows: { live?: { threads: string[] }[] }[];
    }
  ).rows;
  return [...new Set(rows.flatMap((row) => row.live ?? []).flatMap(({ threads }) => threads))];
}

/** 監督行程預設補一個還沒綁 thread 的預熱行程（`--warm 1`）。 */
export const WARM = 1;

/** 等到命令列含 `entry` 的子行程恰好 `count` 個（預熱池是背景補的），回它們。 */
export async function settled(parent: number, entry: string, count: number): Promise<number[]> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const found = childrenRunning(parent, entry);
    if (found.length === count || Date.now() > deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export const replies = (state: ConversationState): string[] =>
  state.entries
    .filter((entry): entry is AiEntry => entry.kind === 'ai' && !entry.streaming)
    .map((entry) => entry.text);

export async function turn(
  client: WireClient,
  thread: string,
  text: string,
): Promise<ConversationState> {
  const events = await client.openEvents(thread);
  await client.runStart(thread, text);
  const state = await foldTurn(events);
  await events.return?.(undefined);
  return state;
}

export function percentile(values: readonly number[], p: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * p) / 100))] ?? Number.NaN;
}

/** 監督行程的稽核紀錄裡第一個對得上的行程結束行（事件行與還沒寫完的殘行不算）；還沒寫就是 `undefined`。 */
export function exitRecord(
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

/** 檔的內容；讀不到就是 `undefined`。 */
function textOrNone(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** 一條測試起過的每一台與它們的 home，失敗時印的就是這些。 */
class StartedServes {
  readonly #logs: (() => string)[] = [];
  /** home 對稽核檔：重啟整台沿用同一個 home，稽核檔是同一份。 */
  readonly #audits = new Map<string, string | undefined>();
  readonly #secrets = new Set([SERVE_TEST_PASSWORD]);
  #credentialsUnreadable = false;

  add(home: string, log: () => string): void {
    this.#logs.push(log);
    this.#audits.set(home, undefined);
  }

  addSecret(value: string): void {
    this.#secrets.add(value);
  }

  /** 停行程之前叫：收尾卡到逾時照樣會印日誌，憑證檔的值那時也要遮得掉。 */
  readCredentials(): void {
    for (const home of this.#audits.keys()) {
      const values = credentialValuesIn(textOrNone(join(home, CREDENTIALS_FILE)) ?? '');
      if (values === undefined) this.#credentialsUnreadable = true;
      else for (const value of values) this.#secrets.add(value);
    }
  }

  /** 停完行程、暫存目錄刪掉之前叫：`onTestFailed` 在 `afterEach` 之後才跑，那時檔已經不在。 */
  readAudits(): void {
    for (const home of this.#audits.keys()) {
      this.#audits.set(home, textOrNone(join(home, SUPERVISOR_AUDIT_FILE)));
    }
  }

  render(): string {
    return renderFailureReport({
      logs: this.#logs.map((log) => log()),
      audits: [...this.#audits.values()],
      secrets: this.#credentialsUnreadable ? undefined : this.#secrets,
    });
  }
}

/**
 * 每個測試檔在頂層呼叫一次，登記那一檔自己的收尾：一條測試結束就先停掉它起的行程，再刪它的暫存目錄。
 * 測試失敗時印它起過的每一台 serve 的日誌尾段與監督行程的稽核檔（{@link renderFailureReport}），測試檔不必自己印。
 */
export function usePerThread() {
  const temps = useTempDirs();
  /** 各台 serve 的 origin 對它的 harness home：登入要把帳號寫進那台的 home。 */
  const homesByOrigin = new Map<string, string>();
  const children: ChildProcess[] = [];
  /** 這條測試起過的；還沒起就是 `undefined`。 */
  let started: StartedServes | undefined;

  /** 第一次起的時候才登記：沒起過 serve 的測試沒有東西可印。 */
  function startedServes(): StartedServes {
    if (started !== undefined) return started;
    const serves = new StartedServes();
    onTestFailed(() => {
      console.log(serves.render());
    });
    return (started = serves);
  }

  afterEach(async () => {
    const serves = started;
    started = undefined;
    serves?.readCredentials();
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('exit', resolve));
      }
    }
    serves?.readAudits();
  });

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
    if (
      supervisorArgs.length > 0 ||
      overrides.length > 0 ||
      options.beforeSupervisor !== undefined
    ) {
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
        ...(options.nodeArgs ?? []),
        options.single === true ? SERVE_IN_PROCESS : SERVE,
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
    startedServes().add(harnessHome, () => log);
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
            reject(new Error(`60 秒內沒看到第 ${String(n)} 個網址`));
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
            reject(new Error(`監督行程結束了（exit ${String(code)}）`));
          });
          check();
        }),
    };
  }

  /** 每次重新登入：前台重啟之後登入的狀態都沒了。 */
  async function loginTo(url: string): Promise<string> {
    const { origin } = new URL(url);
    const home = homesByOrigin.get(origin);
    if (home === undefined) throw new Error(`不認得這台 serve：${origin}`);
    const cookie = await loginToServe({ url: origin, home }, { fresh: true });
    startedServes().addSecret(cookie.slice(cookie.indexOf('=') + 1));
    return cookie;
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

  return { temps, children, start, loginTo, clientOf, muxClientOf };
}
