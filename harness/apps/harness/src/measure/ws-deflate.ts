/**
 * 瀏覽器下行那條 WebSocket（`wire-mux.ts`）的位元組、記憶體與 CPU。
 *
 * **serve 是真的產品行程**（`node lib/serve.js`，經看守程式 `serve-leash.mjs` 起的子行程；先 `pnpm run build:lib`），模型換成腳本提供者（`@nexus/plugin-model-script`），不打模型端點。
 *
 * - **上線位元組**讀客戶端 TCP socket 的 `bytesRead`（含 WebSocket 標頭，不含升級的握手回應）。
 * - **記憶體**讀 serve 行程的 `footprint`（macOS；含壓縮掉的頁）或 RSS（其他平台）。zlib 的緩衝是原生記憶體，heap 讀數看不到。
 * - **CPU** 讀 serve 行程的累計 CPU 時間（含 libuv 執行緒池）。
 *
 * @module
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDeflateRaw, constants as zlibConstants } from 'node:zlib';

import { WIRE_MUX_PATH, createMuxFetch, createWireClient } from '@nexus/wire';
import type { MuxSocket, WireClient } from '@nexus/wire';
import WebSocket from 'ws';

import { loginToServe } from '../fixtures.js';
import { servePid, spawnServe, stopServe } from '../spawn-serve.js';
import { kbField } from './switch-footprint-3980.js';

const run = promisify(execFile);

const SRC = fileURLToPath(new URL('..', import.meta.url));
const LISTENING_URL = /nexus-agent 在 (http:\/\/127\.0\.0\.1:\d+)\//;

export function sampleReply(chars: number): string {
  const unit =
    '依來文所詢，本案適用採購法第二十二條第一項第九款，須先辦理公開評選並簽報機關首長核准；' +
    '評選委員會之組成、評選項目與配分應於招標文件載明。附件請於十個工作日內函復本署憑辦。\n';
  return unit.repeat(Math.ceil(chars / unit.length)).slice(0, chars);
}

export interface ServeHandle {
  /** serve 行程（不是看守程式）：量記憶體與 CPU 用。 */
  readonly child: { readonly pid: number };
  readonly origin: string;
  readonly cookie: string;
  close(): Promise<void>;
}

export interface MeasuredServeOptions {
  readonly compression: boolean;
  readonly replyChars: number;
  readonly tokenDelayMs: number;
  /** 同一條 thread 上能跑幾輪；每輪回覆相同。 */
  readonly turns?: number;
}

export function startMeasuredServe(options: MeasuredServeOptions): Promise<ServeHandle> {
  return startMeasuredServeFrom(options, {
    serve: join(SRC, '..', 'lib', 'serve.js'),
    waitMs: 90_000,
  });
}

/** 同 {@link startMeasuredServe}，起哪支腳本、等網址多久由呼叫方給。 */
export async function startMeasuredServeFrom(
  options: MeasuredServeOptions,
  entry: { readonly serve: string; readonly waitMs: number },
): Promise<ServeHandle> {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-ws-deflate-'));
  const patch = join(dir, 'measure.patch.yml');
  const turn = { content: sampleReply(options.replyChars), tokenDelayMs: options.tokenDelayMs };
  const turns = Array.from({ length: options.turns ?? 1 }, () => turn);
  await writeFile(
    patch,
    `- insert:
    - id: measure-script
      name: '@nexus/plugin-model-script'
      config: ${JSON.stringify({ turns })}
- id: agent-default-model
  config:
    provider: measure-script
- id: downlink
  config:
    heartbeatIntervalMs: 60000
    maxQueuedBytes: 67108864
    webSocketCompression: ${String(options.compression)}
`,
    'utf8',
  );
  const child = spawnServe(
    [entry.serve, '--port', '0', '--process-model', 'single', '--patch', patch],
    {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, NEXUS_AGENT_HOME: join(dir, 'harness-home') },
    },
  );
  const serve = servePid(child);
  const close = async (): Promise<void> => {
    await stopServe(child);
    await rm(dir, { recursive: true, force: true });
  };
  let output = '';
  const listening = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`serve 起不來：\n${output}`)), entry.waitMs);
    const read = (chunk: Buffer): void => {
      output += chunk.toString();
      const found = LISTENING_URL.exec(output);
      if (found?.[1] !== undefined) {
        clearTimeout(timer);
        resolve(found[1]);
      }
    };
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    child.once('exit', (code) =>
      reject(new Error(`serve 先結束了（${String(code)}）：\n${output}`)),
    );
  });
  const url = await listening.catch(async (error: unknown) => {
    await close();
    throw error;
  });
  const cookie = await loginToServe({ url, home: join(dir, 'harness-home') }).catch(
    () => undefined,
  );
  if (cookie === undefined || output.includes('patch：找不到')) {
    await close();
    throw new Error(`serve 沒給 cookie 或 patch 沒套上：\n${output}`);
  }
  return { child: { pid: await serve }, origin: url, cookie, close };
}

export interface ServeUsage {
  readonly memoryBytes: number;
  readonly cpuSeconds: number;
}

/** 累計 CPU 秒。只有 Linux 有。 */
export interface HostCpu {
  readonly serveMainThread: number;
  readonly viewerProcess: number;
  readonly viewerMainThread: number;
  readonly host: number;
}

/** `ps` 的 `time` 是 `[[dd-]hh:]mm:ss.cc`。 */
export function parseCpuTime(text: string): number {
  const [days, clock] = text.includes('-') ? text.split('-') : ['0', text];
  const seconds = (clock ?? '').split(':').reduce((total, part) => total * 60 + Number(part), 0);
  return Number(days) * 86_400 + seconds;
}

export function parseProcStatusRss(status: string): number {
  return kbField(status, 'VmRSS') * 1024;
}

async function processMemory(pid: number): Promise<number> {
  if (process.platform === 'darwin') {
    // macOS 會把閒置的頁壓縮掉，RSS 跟著變小；`footprint` 的數字含壓縮掉的頁。
    const { stdout } = await run('footprint', ['-p', String(pid)]);
    const found = /Footprint: ([\d.]+) (KB|MB|GB)/u.exec(stdout);
    if (found === null) throw new Error(`看不懂 footprint 的輸出：${stdout}`);
    return Number(found[1]) * 1024 ** ({ KB: 1, MB: 2, GB: 3 }[found[2] as 'KB'] ?? 0);
  }
  if (process.platform === 'linux') {
    return parseProcStatusRss(await readFile(`/proc/${pid}/status`, 'utf8'));
  }
  const { stdout } = await run('ps', ['-o', 'rss=', '-p', String(pid)]);
  return Number(stdout.trim()) * 1024;
}

/** `/proc/<pid>/stat` 的 `utime`＋`stime`。第 2 欄是行程名、可能有空白，從最後一個 `)` 之後起算。 */
export function parseProcStatCpu(stat: string, ticksPerSecond: number): number {
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return (Number(fields[11]) + Number(fields[12])) / ticksPerSecond;
}

/** `/proc/stat` 第一行（全部 CPU 合計）的忙碌秒：`idle`、`iowait` 不算；`guest` 已含在 `user` 裡。 */
export function parseProcStatHostBusy(stat: string, ticksPerSecond: number): number {
  // 欄序：cpu user nice system idle iowait irq softirq steal …
  const fields = stat.split('\n')[0]!.trim().split(/\s+/);
  const busy = [1, 2, 3, 6, 7, 8].reduce((sum, index) => sum + Number(fields[index]), 0);
  return busy / ticksPerSecond;
}

async function ticksPerSecond(): Promise<number> {
  const { stdout } = await run('getconf', ['CLK_TCK']);
  return Number(stdout.trim());
}

async function procStatCpu(path: string, ticks: number): Promise<number> {
  return parseProcStatCpu(await readFile(path, 'utf8'), ticks);
}

export async function hostCpu(child: { readonly pid: number }): Promise<HostCpu | undefined> {
  if (process.platform !== 'linux') return undefined;
  const ticks = await ticksPerSecond();
  const serve = child.pid;
  const self = process.pid;
  return {
    serveMainThread: await procStatCpu(`/proc/${serve}/task/${serve}/stat`, ticks),
    viewerProcess: await procStatCpu(`/proc/${self}/stat`, ticks),
    viewerMainThread: await procStatCpu(`/proc/${self}/task/${self}/stat`, ticks),
    host: parseProcStatHostBusy(await readFile('/proc/stat', 'utf8'), ticks),
  };
}

async function processCpuSeconds(pid: number): Promise<number> {
  if (process.platform === 'linux') {
    return procStatCpu(`/proc/${pid}/stat`, await ticksPerSecond());
  }
  const { stdout } = await run('ps', ['-o', 'time=', '-p', String(pid)]);
  return parseCpuTime(stdout.trim());
}

export async function serveUsage(child: { readonly pid: number }): Promise<ServeUsage> {
  const pid = child.pid;
  return { memoryBytes: await processMemory(pid), cpuSeconds: await processCpuSeconds(pid) };
}

export interface Viewer {
  readonly client: WireClient;
  wireBytes(): number;
  readonly messages: { readonly at: number; readonly raw: string }[];
  extensions(): string;
  close(): void;
}

/** 一個分頁：一條 socket。 */
export function openViewer(
  serve: ServeHandle,
  { recordMessages }: { readonly recordMessages: boolean },
): Viewer {
  const messages: { at: number; raw: string }[] = [];
  let socket: WebSocket | undefined;
  let handshake = 0;
  const mux = createMuxFetch({
    url: `${serve.origin.replace('http:', 'ws:')}${WIRE_MUX_PATH}`,
    createSocket: (url) => {
      const opened = new WebSocket(url, {
        headers: { cookie: serve.cookie, origin: serve.origin },
        // `ws` 的 zlib 並行上限是行程全域、第一條決定：量測端一個行程扛上千條的解壓，不放寬就量到自己。
        perMessageDeflate: { concurrencyLimit: 64 },
      });
      socket = opened;
      opened.on('upgrade', (response) => {
        handshake = response.socket.bytesRead;
      });
      opened.on('message', (data) => {
        if (recordMessages) messages.push({ at: performance.now(), raw: String(data) });
      });
      return opened as unknown as MuxSocket;
    },
    fallback: () => Promise.reject(new Error('不該退回 SSE')),
  });
  const authed: typeof globalThis.fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('cookie', serve.cookie);
    headers.set('origin', serve.origin);
    return fetch(input, { ...init, headers });
  };
  return {
    client: createWireClient({ baseUrl: serve.origin, fetch: authed, streamFetch: mux }),
    wireBytes: () =>
      ((socket as unknown as { _socket?: { bytesRead: number } })?._socket?.bytesRead ?? 0) -
      handshake,
    messages,
    extensions: () => socket?.extensions ?? '',
    close: () => socket?.terminate(),
  };
}

/** 讀到 root 這一輪收尾為止；收尾是 `failed`、或下行先斷了就拋。 */
export async function drainTurn(events: AsyncIterator<unknown>): Promise<void> {
  for (;;) {
    const next = await events.next();
    if (next.done === true) throw new Error('下行在 root 收尾之前就斷了');
    const event = next.value as {
      method: string;
      params: { namespace: unknown[]; data: { event?: unknown; graph_name?: unknown } | null };
    };
    if (
      event.method === 'lifecycle' &&
      event.params.namespace.length === 0 &&
      event.params.data?.graph_name === 'root' &&
      (event.params.data.event === 'completed' || event.params.data.event === 'failed')
    ) {
      if (event.params.data.event === 'failed') throw new Error('這一輪失敗了');
      return;
    }
  }
}

export interface ByteBreakdown {
  readonly messages: number;
  readonly muxBytes: number;
  readonly sseBytes: number;
  /** 只算 `content-block-delta` 的文字。 */
  readonly textBytes: number;
  readonly textDeltas: number;
}

export function breakdown(raws: readonly string[]): ByteBreakdown {
  let muxBytes = 0;
  let sse = '';
  for (const raw of raws) {
    muxBytes += Buffer.byteLength(raw);
    const message = JSON.parse(raw) as { t: string; text?: string };
    if (message.t === 'data') sse += message.text ?? '';
  }
  let textBytes = 0;
  let textDeltas = 0;
  for (const line of sse.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const data = (
      JSON.parse(line.slice(6)) as {
        params?: { data?: { event?: string; delta?: { text?: unknown } } };
      }
    ).params?.data;
    if (data?.event === 'content-block-delta' && typeof data.delta?.text === 'string') {
      textBytes += Buffer.byteLength(data.delta.text);
      textDeltas += 1;
    }
  }
  return {
    messages: raws.length,
    muxBytes,
    sseBytes: Buffer.byteLength(sse),
    textBytes,
    textDeltas,
  };
}

export interface DeflateVariant {
  readonly level: number;
  readonly windowBits: number;
  readonly memLevel: number;
  readonly skipDeflateAndDictionaryBelowBytes: number;
}

/** 同一串訊息照 permessage-deflate（保留字典、每顆 `Z_SYNC_FLUSH`、去掉尾端 4 byte）壓出來的位元組，含 WebSocket 標頭。 */
export async function simulateDeflate(
  raws: readonly string[],
  variant: DeflateVariant,
): Promise<number> {
  const deflate = createDeflateRaw({
    level: variant.level,
    windowBits: variant.windowBits,
    memLevel: variant.memLevel,
  });
  let produced = 0;
  deflate.on('data', (chunk: Buffer) => {
    produced += chunk.length;
  });
  const header = (length: number): number => (length < 126 ? 2 : length < 65_536 ? 4 : 10);
  let total = 0;
  for (const raw of raws) {
    const bytes = Buffer.byteLength(raw);
    if (bytes < variant.skipDeflateAndDictionaryBelowBytes) {
      total += bytes + header(bytes);
      continue;
    }
    const before = produced;
    deflate.write(raw);
    await new Promise<void>((resolve) => deflate.flush(zlibConstants.Z_SYNC_FLUSH, resolve));
    const compressed = produced - before - 4;
    total += compressed + header(compressed);
  }
  deflate.close();
  return total;
}
