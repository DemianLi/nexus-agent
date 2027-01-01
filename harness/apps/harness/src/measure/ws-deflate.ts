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

import { WIRE_MUX_PATH, createMuxFetch, createWireClient, encodeSseFrame } from '@nexus/wire';
import type { Event, MuxServerMessage, MuxSocket, WireClient } from '@nexus/wire';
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

/** 量測起的那一支：編好的行程內測試入口。 */
export const MEASURED_SERVE_ENTRY = join(SRC, '..', 'lib', 'serve-in-process.js');

export function startMeasuredServe(options: MeasuredServeOptions): Promise<ServeHandle> {
  return startMeasuredServeFrom(options, {
    serve: MEASURED_SERVE_ENTRY,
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
  const child = spawnServe([entry.serve, '--port', '0', '--patch', patch], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, NEXUS_AGENT_HOME: join(dir, 'harness-home') },
  });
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

/** server 到瀏覽器方向（不帶 mask）的 WebSocket 標頭。 */
function webSocketHeaderBytes(length: number): number {
  return length < 126 ? 2 : length < 65_536 ? 4 : 10;
}

/** 不壓縮時一串訊息上線的位元組，含 WebSocket 標頭。 */
export function plainWireBytes(raws: readonly string[]): number {
  return raws.reduce((total, raw) => {
    const bytes = Buffer.byteLength(raw);
    return total + bytes + webSocketHeaderBytes(bytes);
  }, 0);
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
  let total = 0;
  for (const raw of raws) {
    const bytes = Buffer.byteLength(raw);
    if (bytes < variant.skipDeflateAndDictionaryBelowBytes) {
      total += bytes + webSocketHeaderBytes(bytes);
      continue;
    }
    const before = produced;
    deflate.write(raw);
    await new Promise<void>((resolve) => deflate.flush(zlibConstants.Z_SYNC_FLUSH, resolve));
    const compressed = produced - before - 4;
    total += compressed + webSocketHeaderBytes(compressed);
  }
  deflate.close();
  return total;
}

/** 一顆下行訊息裡的事件；不是事件（`head`、`end`、心跳註解）回 `undefined`。一段 `data` 要剛好一顆完整的 SSE frame。 */
function eventOf(raw: string): { readonly id: string; readonly event: Event } | undefined {
  const message = JSON.parse(raw) as MuxServerMessage;
  if (message.t !== 'data') return undefined;
  const lines = message.text.split('\n');
  const data = lines.find((line) => line.startsWith('data: '));
  if (data === undefined) return undefined;
  const event = JSON.parse(data.slice('data: '.length)) as Event;
  if (encodeSseFrame(event) !== message.text) {
    throw new Error(`一段 data 不是剛好一顆 frame：${raw}`);
  }
  return { id: message.id, event };
}

/** 事件的 `params.timestamp`；有幾種事件沒帶，當成不催前一窗。 */
function timeOf(event: Event): number {
  return (event.params as { timestamp?: number }).timestamp ?? Number.POSITIVE_INFINITY;
}

/** 字串放進 JSON 字串裡之後佔的位元組（mux 把整顆 SSE frame 當字串裝）。 */
function escapedBytes(text: string): number {
  return Buffer.byteLength(JSON.stringify(text).slice(1, -1));
}

export const TEXT_FIELD = '文字本身';
export const OTHER_FRAMES = '文字增量以外的訊息（整顆）';

export interface Composition {
  /** 欄位名到位元組；加起來等於 {@link plainWireBytes}。 */
  readonly fields: Readonly<Record<string, number>>;
  readonly messages: number;
  /** 正文與推理增量的顆數。 */
  readonly deltas: number;
}

interface TextDelta {
  readonly run_id: string;
  readonly delta: { readonly type: string; readonly text?: string; readonly reasoning?: string };
}

function textDeltaOf(event: Event): TextDelta | undefined {
  const data = event.params.data as { event?: unknown } & TextDelta;
  if (event.method !== 'messages' || data.event !== 'content-block-delta') return undefined;
  return data.delta.type === 'text-delta' || data.delta.type === 'reasoning-delta'
    ? data
    : undefined;
}

/**
 * 文字增量那幾顆逐欄位拆開：鍵、冒號、值記在那個欄位，逗號與外層括號另記。位元組都是上線的樣子（含 mux 的字串跳脫）。
 */
export function composeEnvelope(raws: readonly string[]): Composition {
  const fields: Record<string, number> = {};
  const add = (field: string, bytes: number): void => {
    fields[field] = (fields[field] ?? 0) + bytes;
  };
  let deltas = 0;
  for (const raw of raws) {
    const bytes = Buffer.byteLength(raw);
    const found = eventOf(raw);
    if (found === undefined || textDeltaOf(found.event) === undefined) {
      add(OTHER_FRAMES, bytes + webSocketHeaderBytes(bytes));
      continue;
    }
    deltas += 1;
    add('WebSocket 標頭', webSocketHeaderBytes(bytes));
    const frame = encodeSseFrame(found.event);
    add('mux 外殼（t、串流 id、text 鍵）', bytes - escapedBytes(frame));
    for (const line of frame.slice(0, -2).split('\n')) {
      if (line.startsWith('id: ')) add('SSE `id:` 行', escapedBytes(`${line}\n`));
      else if (line.startsWith('event: ')) add('SSE `event:` 行', escapedBytes(`${line}\n`));
    }
    add('SSE `data: ` 前綴與空行', escapedBytes('data: \n\n'));
    const punct = (text: string): void => add('JSON 逗號與括號', escapedBytes(text));
    const walk = (value: object, path: string): void => {
      punct('{');
      Object.entries(value).forEach(([key, child], index) => {
        if (index > 0) punct(',');
        const name = `${path}${key}`;
        const head = `${JSON.stringify(key)}:`;
        if (name === 'params' || name === 'params.data') {
          add(`\`${name}\` 鍵`, escapedBytes(head));
          walk(child as object, `${name}.`);
        } else if (name === 'params.data.delta') {
          const json = JSON.stringify(child);
          const delta = child as TextDelta['delta'];
          const text = JSON.stringify(delta.text ?? delta.reasoning).slice(1, -1);
          add(TEXT_FIELD, escapedBytes(text));
          add('`params.data.delta` 外殼', escapedBytes(head + json) - escapedBytes(text));
        } else {
          add(`\`${name}\``, escapedBytes(head + JSON.stringify(child)));
        }
      });
      punct('}');
    };
    walk(found.event, '');
  }
  return { fields, messages: raws.length, deltas };
}

export interface Slimming {
  readonly dropIdLine?: boolean;
  readonly dropEventId?: boolean;
  readonly dropEventLine?: boolean;
  /** 增量合併的時間窗；0 是不合併。 */
  readonly windowMs?: number;
}

export interface Slimmed {
  readonly raws: string[];
  /**
   * 每顆原本的增量因合併多等的毫秒，**推算值**：窗從第一顆的 `params.timestamp` 起算，窗到了送出；
   * 窗到之前來了不能併的事件就跟著它提早送出。計時器的誤差不算。
   */
  readonly addedDelaysMs: number[];
}

/** 把錄到的下行照段 2 的做法重編。什麼都不開時，輸出跟輸入逐位元組相同。 */
export function slimFrames(raws: readonly string[], slimming: Slimming): Slimmed {
  const { dropIdLine, dropEventId, dropEventLine, windowMs = 0 } = slimming;
  const out: string[] = [];
  const addedDelaysMs: number[] = [];
  const encode = (id: string, event: Event): string => {
    const { event_id: eventId, ...rest } = event;
    let frame = encodeSseFrame(dropEventId === true ? (rest as Event) : event);
    // `id:` 行照原本的 `event_id` 決定留不留，跟 JSON 裡那一格分開算。
    if (dropEventId === true && eventId !== undefined) frame = `id: ${eventId}\n${frame}`;
    if (dropIdLine === true) frame = frame.replace(/^id: .*\n/u, '');
    if (dropEventLine === true) frame = frame.replace(/^event: .*\n/mu, '');
    return JSON.stringify({ t: 'data', id, text: frame });
  };
  let pending:
    | { key: string; id: string; event: Event; data: TextDelta; text: string; times: number[] }
    | undefined;
  const flush = (next: number): void => {
    if (pending === undefined) return;
    const { id, event, data, text, times } = pending;
    const sentAt = Math.min(times[0]! + windowMs, next);
    for (const time of times) addedDelaysMs.push(sentAt - time);
    const delta =
      data.delta.type === 'text-delta'
        ? { ...data.delta, text }
        : { ...data.delta, reasoning: text };
    out.push(
      encode(id, { ...event, params: { ...event.params, data: { ...data, delta } } } as Event),
    );
    pending = undefined;
  };
  for (const raw of raws) {
    const found = eventOf(raw);
    const data = found === undefined ? undefined : textDeltaOf(found.event);
    if (found === undefined || data === undefined) {
      flush(found === undefined ? Number.POSITIVE_INFINITY : timeOf(found.event));
      out.push(found === undefined ? raw : encode(found.id, found.event));
      continue;
    }
    const { params } = found.event;
    const at = timeOf(found.event);
    const key = JSON.stringify([
      found.id,
      params.namespace,
      (params as { node?: string }).node,
      data.run_id,
      data.delta.type,
    ]);
    const text = (data.delta.text ?? data.delta.reasoning)!;
    if (pending?.key === key && at - pending.times[0]! < windowMs) {
      pending.text += text;
      pending.times.push(at);
      continue;
    }
    flush(at);
    pending = { key, id: found.id, event: found.event, data, text, times: [at] };
  }
  flush(Number.POSITIVE_INFINITY);
  return { raws: out, addedDelaysMs };
}
