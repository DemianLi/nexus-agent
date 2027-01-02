/**
 * per-thread 的「掛不上的列」、「插件自己停用」、「選配依賴繞成一圈、沒接上」、「內核那邊缺服務」與「每一列這次組裝的結果」回前台：
 * 對話行程不寫變更紀錄，發現了就推給前台，前兩種由前台自己的 `plugin-failure-recorder` 記，接著兩種印進伺服器日誌，最後一種改對照快照。
 *
 * - **對話行程這一側**（{@link PluginFailureOutbox}）：頂替 {@link FailureRecorder}。每一筆帶這個行程的 `boot` 與遞增的 `seq`，
 *   留著，直到前台回條（`POST`）才放掉；前台每次接上（`up` 之後，或斷線重連）把留著的整份重送。
 * - **前台這一側**（{@link FrontPluginFailures}）：跟著監督行程的 `up`／`down` 對每個對話行程接一條 SSE，收到一筆就交給
 *   {@link PluginFailureHandler}，**它回來之後才回條**；handler 拋了不回條、斷線重連，由對話行程重送。
 *   前台照「行程（`boot`）＋序號」去重，重送不會記兩筆。
 * - **等回條**：{@link PluginFailureOutbox.flush} 在前台接著的時候等留著的都有回條，上限 {@link PLUGIN_FAILURE_ACK_WAIT_MS}；
 *   逾時只記一行日誌、不 reject。**前台沒接著就不等**：綁定時那一次組裝（續接已有的 thread）發生在送 `bound` 之前，前台這時還沒有
 *   `up`、不可能回條；那一筆留著，接上之後補送。
 * - **原因原文**可能引到設定值：只走 0700 目錄裡的 socket，不進日誌。
 *
 * @module
 */

import { randomUUID } from 'node:crypto';

import { decodeSseData } from '@nexus/wire';

import type { AssemblyResults, RowResult } from './assembly-results.js';
import { RECONNECT_MS, refusedResponse } from './front-forward.js';
import type { FrontForwarder } from './front-forward.js';
import { FAILURE_RECORD_WAIT_MS } from './plugin-failure-recorder.js';
import type { FailedRow, FailureRecorder, SelfDisabledRow } from './plugin-failure-recorder.js';
import { describeKernelCut } from './plugin-host.js';
import type { KernelCutEvent } from './plugin-host.js';
import type { FailureDiscovery } from './plugin-journal.js';
import type { DeathCause } from './supervisor-protocol.js';
import { describeGap } from './row-gaps.js';
import type { RowGap, RowGaps } from './row-gaps.js';
import type { ThreadPluginReader } from './thread-plugin-list.js';
import { internalThreadPath } from './wire-handler.js';

/** 對話行程等前台回條的上限。 */
export const PLUGIN_FAILURE_ACK_WAIT_MS = FAILURE_RECORD_WAIT_MS;

/** 留著等回條的上限：前台一直不接時不讓記憶體無限長。滿了丟最舊的。 */
export const PLUGIN_FAILURE_MAX_PENDING = 256;

/** 一列的原因原文截到這麼長（UTF-16 單位）。 */
export const PLUGIN_FAILURE_MAX_MESSAGE = 8192;

/** 前台認列時，清單那份重讀結果用多久；不在清單上的 id 多久內不再重讀。擋住被攻破的對話行程用回報逼前台反覆載入模組。 */
const KNOWN_ROWS_TTL_MS = 1000;
const UNKNOWN_ROW_TTL_MS = 5000;
const MAX_UNKNOWN_ROWS = 64;
const MAX_SELF_DISABLED_KEYS = 1024;
const MAX_CYCLE_ROWS = 512;
/** 前台一輩子最多講這麼多條不同的圈：內容是對話行程給的，不讓它灌爆日誌。 */
const MAX_TOLD_CUTS = 256;
const MAX_GAPS = 512;
/** 一個對話行程只收這麼多次組裝結果：每一次前台都可能重讀一次清單。 */
const MAX_RESULTS_PER_PROCESS = 256;

const STAGES = ['module', 'config', 'apply', 'requires'] as const;
const DISCOVERIES = ['startup', 'reread', 'thread-assembly'] as const;

export type PluginFailureFrame =
  | {
      readonly boot: string;
      readonly seq: number;
      readonly kind: 'failed';
      readonly at: FailureDiscovery;
      readonly row: FailedRow;
    }
  | {
      readonly boot: string;
      readonly seq: number;
      readonly kind: 'self-disabled';
      readonly row: SelfDisabledRow;
    }
  | {
      readonly boot: string;
      readonly seq: number;
      readonly kind: 'cut';
      readonly row: Pick<KernelCutEvent, 'id' | 'module'>;
      readonly service: string;
      readonly cycle: readonly string[];
    }
  | {
      readonly boot: string;
      readonly seq: number;
      readonly kind: 'gaps';
      /** 這個行程讀一次清單的整份；空的是每一列都掛上了。 */
      readonly rows: readonly RowGap[];
    }
  | ({
      readonly boot: string;
      readonly seq: number;
      readonly kind: 'results';
    } & AssemblyResults);

function isNonEmptyString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isGap(value: unknown): value is RowGap {
  if (typeof value !== 'object' || value === null) return false;
  const { id, services } = value as Record<string, unknown>;
  return (
    isNonEmptyString(id, 512) &&
    Array.isArray(services) &&
    services.length <= MAX_GAPS &&
    services.every((service) => isNonEmptyString(service, 512))
  );
}

const isTime = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

function isResult(value: unknown): value is RowResult {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  if (!isNonEmptyString(row.id, 512) || !isNonEmptyString(row.digest, 64)) return false;
  if (row.kind === 'mounted') return isTime(row.tree) && isTime(row.thread);
  return (
    row.kind === 'dropped' &&
    (row.step === 'tree' || row.step === 'thread') &&
    (STAGES as readonly unknown[]).includes(row.stage) &&
    isTime(row.at)
  );
}

function isFrame(value: unknown): value is PluginFailureFrame {
  if (typeof value !== 'object' || value === null) return false;
  const frame = value as Record<string, unknown>;
  if (!isNonEmptyString(frame.boot, 64)) return false;
  if (!Number.isSafeInteger(frame.seq) || (frame.seq as number) < 1) return false;
  if (frame.kind === 'gaps') {
    return Array.isArray(frame.rows) && frame.rows.length <= MAX_GAPS && frame.rows.every(isGap);
  }
  if (frame.kind === 'results') {
    return (
      (frame.acceptedSeq === null || isTime(frame.acceptedSeq)) &&
      Array.isArray(frame.rows) &&
      frame.rows.length <= MAX_GAPS &&
      frame.rows.every(isResult)
    );
  }
  const row = frame.row;
  if (typeof row !== 'object' || row === null) return false;
  const fields = row as Record<string, unknown>;
  if (!isNonEmptyString(fields.id, 512) || !isNonEmptyString(fields.module, 512)) return false;
  if (frame.kind === 'self-disabled') return true;
  if (frame.kind === 'cut') {
    return (
      isNonEmptyString(frame.service, 512) &&
      Array.isArray(frame.cycle) &&
      frame.cycle.length <= MAX_CYCLE_ROWS &&
      frame.cycle.every((id) => isNonEmptyString(id, 512))
    );
  }
  if (frame.kind !== 'failed') return false;
  return (
    (DISCOVERIES as readonly unknown[]).includes(frame.at) &&
    (STAGES as readonly unknown[]).includes(fields.stage) &&
    typeof fields.message === 'string' &&
    (fields.newlyDropped === undefined || typeof fields.newlyDropped === 'boolean')
  );
}

const encoder = new TextEncoder();

function encodeFrame(frame: PluginFailureFrame): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(frame)}\n\n`);
}

interface Pending {
  readonly frame: PluginFailureFrame;
  readonly done: Promise<void>;
  readonly resolve: () => void;
}

export interface PluginFailureOutboxOptions {
  /** 等回條多久，省略即 {@link PLUGIN_FAILURE_ACK_WAIT_MS}。 */
  readonly waitMs?: number;
  /** 留著的上限，省略即 {@link PLUGIN_FAILURE_MAX_PENDING}。 */
  readonly maxPending?: number;
  /** 逾時與丟棄的那幾句的出口（warn）；不帶原因原文。 */
  readonly warn: (line: string) => void;
}

export class PluginFailureOutbox implements FailureRecorder {
  readonly boot = randomUUID();
  readonly #waitMs: number;
  readonly #maxPending: number;
  readonly #warn: (line: string) => void;
  readonly #pending = new Map<number, Pending>();
  readonly #timedOut = new Set<number>();
  #seq = 0;
  #subscriber: ReadableStreamDefaultController<Uint8Array> | undefined;
  #overflowNoted = false;
  #sentGaps: string | undefined;

  constructor(options: PluginFailureOutboxOptions) {
    this.#waitMs = options.waitMs ?? PLUGIN_FAILURE_ACK_WAIT_MS;
    this.#maxPending = options.maxPending ?? PLUGIN_FAILURE_MAX_PENDING;
    this.#warn = options.warn;
  }

  note(rows: readonly FailedRow[], at: FailureDiscovery): void {
    for (const row of rows) {
      this.#enqueue((seq) => ({
        boot: this.boot,
        seq,
        kind: 'failed',
        at,
        row: {
          id: row.id,
          module: row.module,
          stage: row.stage,
          message: row.message.slice(0, PLUGIN_FAILURE_MAX_MESSAGE),
          ...(row.newlyDropped !== undefined && { newlyDropped: row.newlyDropped }),
        },
      }));
    }
  }

  noteSelfDisabled(row: SelfDisabledRow): void {
    this.#enqueue((seq) => ({
      boot: this.boot,
      seq,
      kind: 'self-disabled',
      row: { id: row.id, module: row.module },
    }));
  }

  /** 選配依賴因為繞成一圈而沒接上：由前台講，每條對話各有一個行程，只有前台知道講過了沒。 */
  noteCut({ id, module, service, cycle }: KernelCutEvent): void {
    this.#enqueue((seq) => ({
      boot: this.boot,
      seq,
      kind: 'cut',
      row: { id, module },
      service,
      cycle,
    }));
  }

  /** 這個行程讀一次清單，哪幾列在內核那邊缺服務或不收。跟上一次一樣就不送；第一次一定送，前台才知道好了。 */
  noteGaps(rows: readonly RowGap[]): void {
    const sent = rows.slice(0, MAX_GAPS);
    const key = JSON.stringify(sent);
    if (key === this.#sentGaps) return;
    this.#sentGaps = key;
    this.#enqueue((seq) => ({ boot: this.boot, seq, kind: 'gaps', rows: sent }));
  }

  /** 這個行程組裝一條 thread，各列怎樣。 */
  noteResults({ acceptedSeq, rows }: AssemblyResults): void {
    const sent = rows.slice(0, MAX_GAPS);
    this.#enqueue((seq) => ({ boot: this.boot, seq, kind: 'results', acceptedSeq, rows: sent }));
  }

  /** 前台接著時，等現在留著的都有回條（上限 `waitMs`）；沒接著不等。不 reject。 */
  async flush(): Promise<void> {
    if (this.#subscriber === undefined || this.#pending.size === 0) return;
    const waiting = [...this.#pending.entries()];
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<'expired'>((resolve) => {
      timer = setTimeout(() => resolve('expired'), this.#waitMs);
      timer.unref();
    });
    try {
      const outcome = await Promise.race([
        Promise.all(waiting.map(([, entry]) => entry.done)).then(() => 'acked' as const),
        expired,
      ]);
      if (outcome === 'expired') {
        const late = waiting.filter(([seq]) => this.#pending.has(seq) && !this.#timedOut.has(seq));
        for (const [seq] of late) this.#timedOut.add(seq);
        if (late.length > 0) {
          this.#warn(
            `[變更紀錄] 前台 ${String(this.#waitMs)} 毫秒內沒有回條，${String(late.length)} 筆掛不上的紀錄先留著、之後補送`,
          );
        }
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** 前台來接：先把留著的整份重送，之後每一筆即時送。同時只有一條，新的接上就收掉舊的。 */
  stream(): Response {
    const previous = this.#subscriber;
    this.#subscriber = undefined;
    try {
      previous?.close();
    } catch {
      // 已經關了。
    }
    let mine: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        mine = controller;
        this.#subscriber = controller;
        for (const { frame } of this.#pending.values()) controller.enqueue(encodeFrame(frame));
      },
      cancel: () => {
        if (this.#subscriber === mine) this.#subscriber = undefined;
      },
    });
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
    });
  }

  /**
   * 前台的回條。
   *
   * @returns `boot` 對得上這個行程（不論那一筆還在不在）。對不上的是別的行程的回條，不理。
   */
  ack(boot: string, seq: number): boolean {
    if (boot !== this.boot) return false;
    const entry = this.#pending.get(seq);
    if (entry !== undefined) {
      this.#pending.delete(seq);
      this.#timedOut.delete(seq);
      entry.resolve();
    }
    return true;
  }

  /** `POST plugin-failures` 的本文 `{ boot, seq }`；讀不懂回 `false`（路由回 400）。 */
  ackBody(value: unknown): boolean {
    const parsed = parseAck(value);
    if (parsed === undefined) return false;
    this.ack(parsed.boot, parsed.seq);
    return true;
  }

  #enqueue(build: (seq: number) => PluginFailureFrame): void {
    this.#seq += 1;
    const frame = build(this.#seq);
    let resolve!: () => void;
    const done = new Promise<void>((r) => {
      resolve = r;
    });
    this.#pending.set(frame.seq, { frame, done, resolve });
    while (this.#pending.size > this.#maxPending) {
      const [oldest, entry] = this.#pending.entries().next().value as [number, Pending];
      this.#pending.delete(oldest);
      this.#timedOut.delete(oldest);
      entry.resolve();
      if (!this.#overflowNoted) {
        this.#overflowNoted = true;
        this.#warn(
          `[變更紀錄] 前台一直沒接，留著的紀錄超過 ${String(this.#maxPending)} 筆，丟掉最舊的`,
        );
      }
    }
    if (this.#subscriber !== undefined) {
      try {
        this.#subscriber.enqueue(encodeFrame(frame));
      } catch {
        this.#subscriber = undefined;
      }
    }
  }
}

/** 前台收到一筆之後的處理；回來就是做完了（前台才回條）。拋出去就不回條，由對話行程重送。 */
export type PluginFailureHandler = (threadId: string, frame: PluginFailureFrame) => Promise<void>;

export interface FrontPluginFailuresOptions {
  readonly forwarder: FrontForwarder;
  readonly warn?: (message: string) => void;
}

export class FrontPluginFailures {
  readonly #forwarder: FrontForwarder;
  readonly #warn: (message: string) => void;
  readonly #sockets = new Map<string, string>();
  readonly #lines = new Map<string, AbortController>();
  readonly #seen = new Map<string, Set<string>>();
  #handler: PluginFailureHandler | undefined;
  #onDown: ((threadId: string, cause: DeathCause) => void) | undefined;
  #closed = false;

  constructor(options: FrontPluginFailuresOptions) {
    this.#forwarder = options.forwarder;
    this.#warn = options.warn ?? (() => {});
  }

  /** 接上處理的那一支；之前講過的 `up` 這時才開線。 */
  handleWith(handler: PluginFailureHandler): void {
    this.#handler = handler;
    for (const [threadId, socket] of this.#sockets) this.#open(threadId, socket);
  }

  /** 對話行程結束了，通知這一支（不分死因都叫；要不要做事由它判）。 */
  downWith(onDown: (threadId: string, cause: DeathCause) => void): void {
    this.#onDown = onDown;
  }

  up(threadId: string, socket: string): void {
    if (this.#closed || this.#sockets.get(threadId) === socket) return;
    this.#stop(threadId);
    this.#sockets.set(threadId, socket);
    if (this.#handler !== undefined) this.#open(threadId, socket);
  }

  down(threadId: string, cause: DeathCause): void {
    this.#stop(threadId);
    if (!this.#closed) {
      try {
        this.#onDown?.(threadId, cause);
      } catch (error) {
        this.#warn(`[變更紀錄] thread "${threadId}" 結束後的補記失敗：${String(error)}`);
      }
    }
  }

  close(): void {
    this.#closed = true;
    for (const threadId of [...this.#sockets.keys()]) this.#stop(threadId);
  }

  #stop(threadId: string): void {
    this.#sockets.delete(threadId);
    this.#lines.get(threadId)?.abort();
    this.#lines.delete(threadId);
    this.#seen.delete(threadId);
  }

  #open(threadId: string, socket: string): void {
    const abort = new AbortController();
    this.#lines.set(threadId, abort);
    void this.#loop(threadId, socket, abort.signal);
  }

  async #loop(threadId: string, socket: string, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        const response = await this.#forwarder.forward(
          new Request(`http://localhost${internalThreadPath(threadId, 'plugin-failures')}`, {
            signal,
          }),
          socket,
        );
        if (!response.ok || response.body === null) {
          throw await refusedResponse(response);
        }
        for await (const frame of decodeSseData(response.body)) {
          if (!isFrame(frame)) continue;
          await this.#deliver(threadId, socket, frame, signal);
        }
      } catch (error) {
        if (signal.aborted) return;
        this.#warn(
          `[變更紀錄] thread "${threadId}" 的掛不上紀錄那條線斷了，${String(RECONNECT_MS)} 毫秒後重連：${errorText(error)}`,
        );
      }
      if (signal.aborted) return;
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_MS).unref());
    }
  }

  async #deliver(
    threadId: string,
    socket: string,
    frame: PluginFailureFrame,
    signal: AbortSignal,
  ): Promise<void> {
    const handler = this.#handler;
    if (handler === undefined) return;
    let seen = this.#seen.get(threadId);
    if (seen === undefined) {
      seen = new Set();
      this.#seen.set(threadId, seen);
    }
    const key = `${frame.boot}:${String(frame.seq)}`;
    if (!seen.has(key)) {
      await handler(threadId, frame);
      seen.add(key);
    }
    const response = await this.#forwarder.forward(
      new Request(`http://localhost${internalThreadPath(threadId, 'plugin-failures')}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ boot: frame.boot, seq: frame.seq }),
        signal,
      }),
      socket,
    );
    if (!response.ok) throw await refusedResponse(response);
    await response.body?.cancel();
  }
}

/**
 * 前台接對話行程推來的「掛不上的列」與「插件自己停用」，交給前台自己的記錄器記。
 *
 * - **葉子送來的只當線索**：列 id 要在前台自己（重讀一次）的清單上，不在的丟掉、同一個 id 只講一次；記進紀錄的模組名取前台那份，
 *   不取葉子送的。其餘欄位（階段、原因原文、新掉與否）照收，記不記由紀錄判（`failureTriggerOf`），被攻破的葉子最多讓紀錄多幾筆
 *   只記不折的列，改不了清單。
 * - **選配依賴沒接上的只印進日誌**，同一條（服務、圈上的列；沒接上的是圈的第一列）只講一次，不管哪一條對話報的。
 * - **缺服務的列只印進日誌**，哪些講過跟前台自己重讀清單共用一份（`row-gaps.ts`）。
 * - **每一列的組裝結果不進紀錄、不印日誌**，交給清單的讀取器改對照快照（`thread-plugin-list.ts` 的 `noteResults`）。
 * - **`self-disabled` 同一個行程同一列只收一筆**：這一種沒有鎖裡的去重，擋住葉子灌紀錄。
 * - **對話行程結束時前台重讀一次清單補記**：留著的只活在那個行程的記憶體，行程在送出之前就死掉的那一筆送不到，
 *   必掛的列掉了的那一筆就是這樣漏的。`evicted`、`shutdown` 是正常收掉，不重讀。
 */
export function wireFrontPluginFailures(
  link: FrontPluginFailures,
  threadPluginList: Pick<
    ThreadPluginReader,
    'knownRows' | 'read' | 'noteResults' | 'noteLostProcess'
  >,
  recorder: FailureRecorder,
  warn: (line: string) => void,
  gaps: RowGaps,
): void {
  const unknown = new Map<string, number>();
  const selfDisabled = new Set<string>();
  const toldCuts = new Set<string>();
  /** 每條 thread 現在這個行程收過幾次組裝結果。不用 `boot` 分：那是對話行程自己說的。 */
  const resultsFrom = new Map<string, number>();
  let cache: { readonly at: number; readonly rows: ReadonlyMap<string, string> } | undefined;
  async function moduleOf(id: string): Promise<string | undefined> {
    const now = Date.now();
    const hit =
      cache !== undefined && now - cache.at < KNOWN_ROWS_TTL_MS ? cache.rows.get(id) : undefined;
    if (hit !== undefined) return hit;
    const missedAt = unknown.get(id);
    if (missedAt !== undefined && now - missedAt < UNKNOWN_ROW_TTL_MS) return undefined;
    const rows = await threadPluginList.knownRows();
    cache = { at: Date.now(), rows };
    return rows.get(id);
  }
  /** 列 id 在前台的清單上的話，它的模組名；不在的講一次。 */
  async function listedModule(threadId: string, id: string): Promise<string | undefined> {
    const module = await moduleOf(id);
    if (module !== undefined) return module;
    if (!unknown.has(id)) {
      if (unknown.size >= MAX_UNKNOWN_ROWS) unknown.clear();
      warn(`[變更紀錄] thread "${threadId}" 的對話行程回報了不在清單上的列 "${id}"，不記`);
    }
    unknown.set(id, Date.now());
    return undefined;
  }
  link.handleWith(async (threadId, frame) => {
    if (frame.kind === 'results') {
      const received = resultsFrom.get(threadId) ?? 0;
      if (received >= MAX_RESULTS_PER_PROCESS) return;
      resultsFrom.set(threadId, received + 1);
      await threadPluginList.noteResults(frame);
      return;
    }
    if (frame.kind === 'gaps') {
      const listed: RowGap[] = [];
      for (const gap of frame.rows) {
        if ((await listedModule(threadId, gap.id)) !== undefined) listed.push(gap);
      }
      for (const gap of gaps.report(frame.boot, listed)) warn(`[清單] ${describeGap(gap)}`);
      return;
    }
    const module = await listedModule(threadId, frame.row.id);
    if (module === undefined) return;
    if (frame.kind === 'cut') {
      const cut = { id: frame.row.id, service: frame.service, cycle: frame.cycle };
      const key = JSON.stringify([cut.service, cut.cycle]);
      if (toldCuts.has(key) || toldCuts.size >= MAX_TOLD_CUTS) return;
      toldCuts.add(key);
      warn(`[清單] ${describeKernelCut(cut)}`);
      return;
    }
    if (frame.kind === 'failed') {
      recorder.note([{ ...frame.row, module }], frame.at);
    } else {
      const key = `${frame.boot}\0${frame.row.id}`;
      if (selfDisabled.has(key)) return;
      if (selfDisabled.size >= MAX_SELF_DISABLED_KEYS) selfDisabled.clear();
      selfDisabled.add(key);
      recorder.noteSelfDisabled({ id: frame.row.id, module });
    }
    await recorder.flush();
  });
  let rereading = false;
  link.downWith((threadId, cause) => {
    const reported = resultsFrom.delete(threadId);
    if (cause === 'evicted' || cause === 'shutdown') return;
    if (!reported) void threadPluginList.noteLostProcess();
    if (rereading) return;
    rereading = true;
    void threadPluginList
      .read()
      .catch(() => undefined)
      .finally(() => {
        rereading = false;
      });
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseAck(value: unknown): { boot: string; seq: number } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { boot, seq } = value as { boot?: unknown; seq?: unknown };
  if (!isNonEmptyString(boot, 64) || !Number.isSafeInteger(seq) || (seq as number) < 1) {
    return undefined;
  }
  return { boot, seq: seq as number };
}
