/**
 * 起一台出貨的 serve 給測試打：編好的 `lib/serve.js`，監督行程、前台、組合行程與對話行程都是真的。
 *
 * 跟 `serve-under-test.fixture.ts` 的 `startServeUnderTest` 不同，這裡不看 `NEXUS_E2E_PROCESS_MODEL`：起來的不是 per-thread 加組合行程就拋，
 * 不會退回行程內。用它的測試檔命名成 `per-thread.integration.<原名>.test.ts`，CI 的 `sandbox-spawner` job 照檔名挑檔，
 * `per-thread-lib.global-setup.ts` 也照它決定要不要先編 `lib/`。沒設 `NEXUS_SUPERVISOR_BIN` 的地方由 {@link describeShipped} 整組跳過。
 *
 * import 這個檔就把這一檔的預設時限換成 {@link SHIPPED_TEST_TIMEOUT_MS}。
 */

import { mkdirSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, onTestFailed, vi } from 'vitest';

import { checkFrame } from './channel-frame-check.fixture.js';
import { SERVE_TEST_PASSWORD } from './fixtures.js';
import { renderFailureReport } from './per-thread-failure-report.fixture.js';
import { SUPERVISOR } from './per-thread.fixture.js';
import { PLUGIN_SNAPSHOT_FILE_NAME } from './plugin-snapshot.js';
import type { PluginSnapshot } from './plugin-snapshot.js';
import type { RunServeOptions } from './serve-run.js';
import { startPerThreadFrom } from './serve-under-test.fixture.js';
import type { PerThreadServe } from './serve-under-test.fixture.js';

/** 起一台平常幾秒；一條測試常起兩台、開好幾條對話，慢的 runner 上要更久。 */
export const SHIPPED_TEST_TIMEOUT_MS = 300_000;

vi.setConfig({ testTimeout: SHIPPED_TEST_TIMEOUT_MS, hookTimeout: SHIPPED_TEST_TIMEOUT_MS });

/** CI 照這個樣子挑檔；別的檔名或子目錄沒有 job 帶著監督行程跑，只會整組跳過。 */
const CI_RUNS = /\/src\/per-thread\.integration\.[^/]+\.test\.ts$/u;

/** 起得了監督行程的地方才跑，其他地方跳過。檔名不是 CI 會挑的就拋。 */
export function describeShipped(name: string, body: () => void): void {
  const file = String(expect.getState().testPath);
  if (!CI_RUNS.test(file)) {
    throw new Error(
      `${file}：要放在 src/ 底下、叫 per-thread.integration.<原名>.test.ts，CI 才會跑`,
    );
  }
  describe.skipIf(SUPERVISOR === undefined)(name, body);
}

const SHIPPED_ENTRY = {
  serve: fileURLToPath(new URL('../lib/serve.js', import.meta.url)),
  waitMs: 120_000,
  nodeArgs: [] as readonly string[],
  modelEnv: { NEXUS_E2E_COMPOSITION: '1' } as Readonly<Record<string, string>>,
};

/** 對話行程試組完才聽的 socket：它出現，那個行程就讀完清單了。序號照起動的先後。 */
const LEAF_SOCKET = /^c(\d+)\.l\.sock$/u;

export interface ShippedServe extends PerThreadServe {
  /**
   * 等到預熱的對話行程讀完清單。監督行程在一條新對話綁上之後才補下一個，這之前改設定，它讀到改之前還是之後的就看時機。
   *
   * @param opened - 這台起來之後開過幾條新對話；開了但建不起來的也算，同一條再說一句不算。
   */
  warmed(opened: number): Promise<void>;
}

/**
 * 同 `runServe`，起的是出貨的那一套。回來時預熱的對話行程已經讀完清單，之後改的設定它看不到。
 *
 * 收得下 `argv`、`cwd`、`env`、`log`；給了行程內的鉤子就拋。它送來的下行框（SSE 與歷史）都照 `@nexus/wire` 的宣告驗，
 * 收不下的讓那條測試紅。走 WebSocket 的下行不經過這裡，驗不到。
 *
 * @param entry - 只給這支工具自己的測試：換成起錯的樣子。
 * @returns 跑著的 serve；只印東西就走的旗標回 `undefined`。
 */
export async function startShippedServe(
  options: RunServeOptions,
  entry: Partial<typeof SHIPPED_ENTRY> = {},
): Promise<ShippedServe | undefined> {
  const used = { ...SHIPPED_ENTRY, ...entry };
  const lines: string[] = [];
  printOnFailure(lines);
  const server = await startPerThreadFrom(
    {
      ...options,
      log: (line) => {
        lines.push(line);
        options.log?.(line);
      },
    },
    used,
  );
  if (server === undefined) return undefined;
  try {
    await shippedProcesses(server, used.waitMs);
  } catch (error) {
    await server.close();
    throw error;
  }
  watchFrames(server.url);
  const warmed = (opened: number): Promise<void> => warmedAfter(server, opened, used.waitMs);
  return { ...server, warmed };
}

/** 那條測試失敗時印這一台的日誌。在 `beforeAll` 裡起的不屬於哪一條測試，vitest 不收，就不印。 */
function printOnFailure(lines: readonly string[]): void {
  const print = (): void => {
    const logs = [lines.join('\n')];
    console.error(
      renderFailureReport({ logs, audits: [], secrets: new Set([SERVE_TEST_PASSWORD]) }),
    );
  };
  try {
    onTestFailed(print);
  } catch {
    return;
  }
}

/** 等到出貨的行程都在、預熱的那一個讀完清單；少了監督行程或組合行程就拋。看的是 `/proc` 裡真的在跑的。 */
async function shippedProcesses(server: PerThreadServe, waitMs: number): Promise<void> {
  const exe = basename(readlinkSync(`/proc/${String(server.pid)}/exe`));
  if (exe !== 'nexus-supervisor') {
    throw new Error(`起來的不是出貨的行程模式：serve 是 ${exe}，不是 nexus-supervisor`);
  }
  // 起組合行程的旗標；有它而起不來，下面等不到對話行程的 socket。
  const flags = readFileSync(`/proc/${String(server.pid)}/cmdline`, 'utf8').split('\0');
  if (!flags.includes('--composition')) {
    throw new Error('起來的不是出貨的行程模式：監督行程沒有帶 nexus-composition');
  }
  await warmedAfter(server, 0, waitMs);
}

/** 每條新對話用掉一個預熱的行程，所以開過 `opened` 條之後等的是序號更大的那一個。 */
async function warmedAfter(server: PerThreadServe, opened: number, waitMs: number): Promise<void> {
  await vi.waitFor(
    () => {
      const ready = readdirSync(join(server.home, 'run')).some(
        (name) => Number(LEAF_SOCKET.exec(name)?.[1]) > opened,
      );
      if (!ready) throw new Error(`開過 ${String(opened)} 條對話之後，預熱的行程還沒讀完清單`);
    },
    { timeout: waitMs, interval: 50 },
  );
}

/**
 * 起動時掉了的那一列，前台與預熱的對話行程各印一次、字一樣，所以等到兩行才算前台也講了。還沒開對話之前用：開了就多出行程。
 *
 * @param row - 認那一行用的，不帶 `g`。
 */
export async function bothWarned(
  lines: readonly string[],
  row: RegExp,
  waitMs = 30_000,
): Promise<void> {
  await vi.waitFor(
    () => {
      const printed = lines.filter((line) => row.test(line)).length;
      if (printed < 2) throw new Error(`${String(row)} 印了 ${String(printed)} 次，要兩次`);
    },
    { timeout: waitMs, interval: 50 },
  );
}

/** 日誌一行一行送來，多行的訊息接在底下縮排：從 `first` 那一行起，連同底下縮排的一起交出來。 */
export function wholeMessage(lines: readonly string[], first: number): string {
  const rest = lines.slice(first + 1);
  const next = rest.findIndex((line) => /^\S/u.test(line));
  return [lines[first], ...(next < 0 ? rest : rest.slice(0, next))].join('\n');
}

/** 前台寫完這條對話綁上之後的那一份對照快照：對話答完時它不一定寫好了。沒開會話落盤的快照不列對話，用不了這個。 */
export async function snapshotAfter(home: string, thread: string): Promise<PluginSnapshot> {
  return await vi.waitFor(
    () => {
      const text = readFileSync(join(home, PLUGIN_SNAPSHOT_FILE_NAME), 'utf8');
      const snapshot = JSON.parse(text) as PluginSnapshot;
      const bound = snapshot.rows.some((row) =>
        row.live?.some(({ threads }) => threads.includes(thread)),
      );
      if (!bound) throw new Error(`對照快照還沒列出 ${thread}`);
      return snapshot;
    },
    { timeout: 30_000, interval: 50 },
  );
}

/**
 * 假插件把 `apply` 跑了幾次寫進檔案。對話行程寫不到 home 那一層（docs/reference/process-model.md〈對話行程能寫哪裡〉），
 * 所以放在它寫得到的 `cache/`。每一行是跑的那個行程的 pid，同一個 pid 的連在一起數。
 */
export function applyCounter(home: string): {
  /** 插件 `apply` 裡的第一句；模組要自己 `import { appendFileSync } from 'node:fs'`。 */
  readonly statement: string;
  /** 每個行程各跑了幾次，照第一次跑的先後。一次都還沒跑就拋。 */
  byProcess(): number[];
} {
  const cache = join(home, 'cache');
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const path = join(cache, 'applied.txt');
  return {
    statement: `appendFileSync(${JSON.stringify(path)}, process.pid + '\\n');`,
    byProcess() {
      const pids = readFileSync(path, 'utf8').trimEnd().split('\n');
      return [...new Set(pids)].map((pid) => pids.filter((other) => other === pid).length);
    },
  };
}

const watched = new Set<string>();
let checked = 0;

/** 到現在為止驗過幾顆；給這支工具自己的測試看檢查真的有跑到。 */
export const framesChecked = (): number => checked;

function check(where: string, frame: unknown): void {
  checked += 1;
  checkFrame(where, frame);
}

const plainFetch = globalThis.fetch;

/** 這個 origin 之後經全域 `fetch` 送來的每一顆下行框都驗。 */
export function watchFrames(url: string): void {
  watched.add(new URL(url).origin);
  globalThis.fetch = watchedFetch;
}

const watchedFetch: typeof globalThis.fetch = async (input, init) => {
  const response = await plainFetch(input, init);
  const url = new URL(response.url);
  if (!watched.has(url.origin)) return response;
  const type = String(response.headers.get('content-type'));
  if (type.startsWith('text/event-stream')) {
    return new Response(response.body!.pipeThrough(checkedSse(url.pathname)), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  if (type.startsWith('application/json')) {
    const body = (await response.clone().json()) as { result?: { events?: unknown } } | null;
    const events = body?.result?.events;
    if (Array.isArray(events)) for (const event of events) check(url.pathname, event);
  }
  return response;
};

/** 原樣放行，順手驗每一段 `data:`；一段到齊才驗，驗完才交給下游。 */
function checkedSse(where: string): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  let buffer = '';
  return new TransformStream({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const frames = buffer.split('\n\n');
      buffer = frames.pop()!;
      for (const frame of frames) {
        const data = frame.split('\n').find((line) => line.startsWith('data:'));
        if (data !== undefined) check(where, JSON.parse(data.slice('data:'.length)));
      }
      controller.enqueue(chunk);
    },
  });
}
