/**
 * 前台這一側的監督行程控制面（設計 https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/supervisor-1947-design-2026-11-03.md §五）：
 * 前台的 stdin 收 {@link FrontEvent}、stdout 送 {@link FrontRequest}，格式見 `supervisor-protocol.ts`。
 *
 * - **`ensure` 的回答是 `up`、`down` 或 `capacity`**，以 thread 為單位：同一條 thread 同時有幾個人在等，一則回答全部了結。
 *   `down(evicted)` 不了結：監督行程在等 `drain` 回答時又被 `ensure` 到、結果回了 `drained`，會先送 `down(evicted)`，
 *   接著重算名額再回 `up` 或 `capacity`（`harness/native/sandbox-spawner/README.md` 的逐出那一條）。
 *   舊行程的非逐出 `down` 在等待中的 `ensure` 送出之後才到時，也不算回答：前台重送一次（見 `#apply`）。
 * - **活著的行程表只由 `up`／`down` 維護**。前台重啟之後監督行程先把每條活著的送一次 `up`，表就這樣重建，不用另外問。
 * - 控制通道斷了（監督行程走了），在等的全部丟錯，之後的 `ensure`、`approve`、`answer` 也直接丟。
 * - **第一框是 `hello`**：建構時就先送自己的；監督行程送來的第一框也要是版本相等的 `hello`，帶著連宿主用的 token
 *   （{@link SupervisorClient.hostToken}）。不是就當控制通道壞了。
 * - 收到 `stop-admission`（監督行程要停機）就呼叫 `onStopAdmission`，回來之後回 `admission-stopped`。
 *
 * @module
 */

import { randomInt } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';

import {
  decodeFrontEvent,
  encodeFrontRequest,
  frame,
  MAX_FRAME,
  PROTOCOL_VERSION,
  takeFrames,
  type Answer,
  type DeathCause,
  type FrontEvent,
  type OpenMode,
  type Receipt,
  type RecorderReceipt,
  type UnknownOutcomeResult,
} from './supervisor-protocol.js';

/** `ensure` 的結果。 */
export type EnsureOutcome =
  | { readonly type: 'up'; readonly socket: string }
  | { readonly type: 'down'; readonly cause: DeathCause }
  | { readonly type: 'capacity'; readonly current: number; readonly limit: number };

/** 監督行程最近一次送來的 `stats`。 */
export type SupervisorStats = Extract<FrontEvent, { type: 'stats' }>;

export interface SupervisorClientOptions {
  /** 監督行程 → 前台（前台的 stdin）。 */
  readonly input: Readable;
  /** 前台 → 監督行程（前台真正的 stdout）。 */
  readonly output: Writable;
  /** 一條 thread 的行程起來了（或前台重起之後監督行程補講一次）。同一條同一個 socket 會講很多次：每個成功的 `ensure` 都會再回一顆 `up`。 */
  readonly onUp?: (threadId: string, socket: string) => void;
  /** 一條 thread 的行程結束了；`socket` 是它原本聽的那個（表上沒有就是 `undefined`），前台用它收掉往那裡的連線。 */
  readonly onDown?: (threadId: string, cause: DeathCause, socket: string | undefined) => void;
  /** 監督行程要停機：停收新的請求。回來（回 Promise 的話等它落定，成敗都算）之後就回 `admission-stopped`；沒給就收到時直接回。 */
  readonly onStopAdmission?: () => void | Promise<void>;
  readonly warn?: (message: string) => void;
}

interface Waiter {
  readonly resolve: (outcome: EnsureOutcome) => void;
  readonly reject: (error: Error) => void;
}

interface Pending {
  /** 已經送出的打開方式裡最強的一個：`run` 送過就不再送 `read-only`。 */
  sent: OpenMode;
  readonly sharedRoot: boolean;
  readonly waiters: Set<Waiter>;
}

interface Approval {
  readonly threadId: string;
  /** 是答這一則的回條就了結它、回 `true`；對不上回 `false`，繼續等。 */
  readonly accept: (receipt: RecorderReceipt) => boolean;
  readonly reject: (error: Error) => void;
}

interface DownWaiter {
  readonly threadId: string;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

/** 控制通道斷了之後，`ensure`、`approve`、`answer` 與 `nextDown` 丟這個。 */
export class SupervisorGoneError extends Error {
  constructor() {
    super('監督行程的控制通道斷了');
    this.name = 'SupervisorGoneError';
  }
}

/**
 * 前台這一側的控制面。建構時就開始讀 `input`；控制通道斷了（EOF、錯誤、框壞了）之後整個實例作廢：在等的全部以
 * {@link SupervisorGoneError} 拒絕，行程表清空。
 */
export class SupervisorClient {
  readonly #output: Writable;
  readonly #onUp: SupervisorClientOptions['onUp'];
  readonly #onDown: SupervisorClientOptions['onDown'];
  readonly #onStopAdmission: SupervisorClientOptions['onStopAdmission'];
  readonly #warn: (message: string) => void;
  readonly #live = new Map<string, string>();
  readonly #pending = new Map<string, Pending>();
  readonly #approvals = new Map<number, Approval>();
  readonly #downWaiters = new Set<DownWaiter>();
  #nextApproval = 0;
  #buffer: Buffer = Buffer.alloc(0);
  #gone = false;
  #stats: SupervisorStats | undefined;
  #hostToken: string | undefined;

  constructor(options: SupervisorClientOptions) {
    this.#output = options.output;
    this.#onUp = options.onUp;
    this.#onDown = options.onDown;
    this.#onStopAdmission = options.onStopAdmission;
    this.#warn = options.warn ?? (() => {});
    this.#send({ type: 'hello', version: PROTOCOL_VERSION });
    options.input.on('data', (chunk: Buffer) => this.#receive(chunk));
    options.input.once('end', () => this.#close());
    options.input.once('error', () => this.#close());
  }

  /** serve 起好、在聽了。 */
  ready(): void {
    this.#send({ type: 'ready' });
  }

  /** 這條 thread 的對話行程現在在哪個 socket 上；沒有就是 `undefined`。 */
  socketOf(threadId: string): string | undefined {
    return this.#live.get(threadId);
  }

  /** 控制通道斷了：行程表已經清空，{@link socketOf} 的 `undefined` 不代表沒有行程。 */
  get gone(): boolean {
    return this.#gone;
  }

  /** 這條 thread 有 `ensure` 還沒回答：行程可能已經在載入、還沒 `up`，{@link socketOf} 看不到它。 */
  starting(threadId: string): boolean {
    return this.#pending.has(threadId);
  }

  /** 活著的對話行程綁的 thread。 */
  liveThreads(): readonly string[] {
    return [...this.#live.keys()];
  }

  /** 監督行程的 `hello` 帶來的、連宿主用的 token；還沒收到是 `undefined`。 */
  get hostToken(): string | undefined {
    return this.#hostToken;
  }

  /** 監督行程最近一次送來的 `stats`；還沒收到過是 `undefined`（監督行程每 `--stats-ms` 送一次，前台（重）起時也送）。 */
  get stats(): SupervisorStats | undefined {
    return this.#stats;
  }

  /**
   * 要一條 thread 的對話行程。**每次都問**，即使表上已經有：監督行程算閒置看的是最後一次被 `ensure` 與對話行程回報 `idle` 兩者較晚的，
   * 只讀開啟的也靠 `ensure(run)` 轉成一般的。
   *
   * @param signal - 請求斷了就不等；送出去的 `ensure` 收不回，回答來了照樣更新行程表。
   * @param sharedRoot - 這條 thread 的可寫根就是 `--workspace`（舊 thread），行程要多給那一處的寫權。
   * @throws {@link SupervisorGoneError} 控制通道已斷或在等的時候斷了；`signal` 中止時以 `signal.reason` 拒絕。
   */
  ensure(
    threadId: string,
    open: OpenMode,
    signal?: AbortSignal,
    sharedRoot = false,
  ): Promise<EnsureOutcome> {
    if (this.#gone) return Promise.reject(new SupervisorGoneError());
    if (signal?.aborted) return Promise.reject(signal.reason as Error);
    return new Promise<EnsureOutcome>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: (outcome) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(outcome);
        },
        reject: (error) => {
          signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      };
      const onAbort = (): void => {
        this.#pending.get(threadId)?.waiters.delete(waiter);
        reject(signal?.reason as Error);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const pending = this.#pending.get(threadId);
      if (pending === undefined) {
        this.#pending.set(threadId, { sent: open, sharedRoot, waiters: new Set([waiter]) });
        this.#send({ type: 'ensure', threadId, open, sharedRoot });
        return;
      }
      pending.waiters.add(waiter);
      if (open === 'run' && pending.sent === 'read-only') {
        pending.sent = 'run';
        this.#send({ type: 'ensure', threadId, open, sharedRoot: pending.sharedRoot });
      }
    });
  }

  /**
   * 告訴監督行程人核准了這條 thread 的一顆中斷，等到回條。
   *
   * @throws {@link SupervisorGoneError} 控制通道已斷或在等的時候斷了；沒記到、那條 thread 先 `down` 或編出來超過一框丟 `Error`；`signal` 中止時以 `signal.reason` 拒絕。
   */
  async approve(threadId: string, interruptId: string, signal?: AbortSignal): Promise<void> {
    const approval = { kind: 'approval' } as const;
    await this.#ask(threadId, interruptId, approval, signal, ({ kind }) =>
      kind === 'approval' ? true : undefined,
    );
  }

  /**
   * 把人對「結果不明」那一題的回答交給組合行程，等它說收得怎樣。丟錯同 {@link SupervisorClient.approve}。
   */
  answer(
    threadId: string,
    interruptId: string,
    answer: Extract<Answer, { kind: 'unknown-outcome' }>,
    signal?: AbortSignal,
  ): Promise<UnknownOutcomeResult> {
    return this.#ask(threadId, interruptId, answer, signal, (receipt) =>
      receipt.kind === 'unknown-outcome' && receipt.question === answer.question
        ? receipt.result
        : undefined,
    );
  }

  /** @param read - 從回條取結果；種類或問題對不上這一則就回 `undefined`。 */
  #ask<T>(
    threadId: string,
    interruptId: string,
    answer: Answer,
    signal: AbortSignal | undefined,
    read: (receipt: RecorderReceipt) => T | undefined,
  ): Promise<T> {
    if (this.#gone) return Promise.reject(new SupervisorGoneError());
    if (signal?.aborted) return Promise.reject(signal.reason as Error);
    // 「結果不明」的編號不從 1 數起：前台重起之後，上一個前台送出的那一則的回條會轉給這一個，同一題又同號的話，
    // 別人的 `recorded` 會被當成這一份的。還在等的號不重用，不然先送的那一則沒有人了結。
    let request: number;
    do {
      request =
        answer.kind === 'approval'
          ? (this.#nextApproval = (this.#nextApproval + 1) >>> 0)
          : randomInt(2 ** 32);
    } while (this.#approvals.has(request));
    return new Promise<T>((resolve, reject) => {
      const settle = (done: () => void): void => {
        this.#approvals.delete(request);
        signal?.removeEventListener('abort', onAbort);
        done();
      };
      const onAbort = (): void => settle(() => reject(signal?.reason as Error));
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#approvals.set(request, {
        threadId,
        accept: (receipt) => {
          const result = read(receipt);
          if (result === undefined) return false;
          settle(() => resolve(result));
          return true;
        },
        reject: (error) => settle(() => reject(error)),
      });
      if (!this.#send({ type: 'approve', request, threadId, interruptId, answer })) {
        settle(() => reject(new Error('這顆核准編出來超過一框')));
      }
    });
  }

  /**
   * 等這條 thread 下一次 `down`（不分死因）。要在送請求之前叫：`down` 與新行程的 `up` 可能在同一批到，事後看行程表看不出換過。
   *
   * @throws {@link SupervisorGoneError} 控制通道已斷或在等的時候斷了；`signal` 中止時以 `signal.reason` 拒絕。
   */
  nextDown(threadId: string, signal: AbortSignal): Promise<void> {
    if (this.#gone) return Promise.reject(new SupervisorGoneError());
    if (signal.aborted) return Promise.reject(signal.reason as Error);
    return new Promise<void>((resolve, reject) => {
      const settle = (done: () => void): void => {
        this.#downWaiters.delete(waiter);
        signal.removeEventListener('abort', onAbort);
        done();
      };
      const onAbort = (): void => settle(() => reject(signal.reason as Error));
      const waiter: DownWaiter = {
        threadId,
        resolve: () => settle(resolve),
        reject: (error) => settle(() => reject(error)),
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.#downWaiters.add(waiter);
    });
  }

  /** 前台用完了這條 thread。監督行程只收只讀開啟的；轉成一般的不理，照 `--idle-ms` 收（`harness/native/sandbox-spawner/README.md` 的逐出那一條）。 */
  release(threadId: string): void {
    if (!this.#gone) this.#send({ type: 'release', threadId });
  }

  /** 監督行程收到超過 `MAX_FRAME` 的框會殺掉前台，所以超過的不送、回 `false`。 */
  #send(request: Parameters<typeof encodeFrontRequest>[0]): boolean {
    const payload = encodeFrontRequest(request);
    if (payload.length > MAX_FRAME) {
      this.#warn(
        `[supervisor] ${request.type} 編出來 ${String(payload.length)} 位元組，超過一框，不送`,
      );
      return false;
    }
    this.#output.write(frame(payload));
    return true;
  }

  #receive(chunk: Buffer): void {
    let frames: Buffer[];
    try {
      const taken = takeFrames(Buffer.concat([this.#buffer, chunk]));
      frames = taken.frames;
      this.#buffer = Buffer.from(taken.rest);
    } catch (error) {
      this.#warn(`[supervisor] 控制通道的框壞了：${String(error)}`);
      this.#close();
      return;
    }
    for (const payload of frames) {
      if (this.#gone) return;
      let event: FrontEvent;
      try {
        event = decodeFrontEvent(payload);
      } catch (error) {
        if (this.#hostToken === undefined) {
          this.#warn(`[supervisor] 第一框解不開：${String(error)}`);
          this.#close();
          return;
        }
        this.#warn(`[supervisor] 解不開的事件，略過：${String(error)}`);
        continue;
      }
      if (this.#hostToken === undefined) {
        if (event.type !== 'hello' || event.version !== PROTOCOL_VERSION) {
          const got = event.type === 'hello' ? `版本 ${String(event.version)}` : event.type;
          this.#warn(`[supervisor] 第一框不是版本 ${String(PROTOCOL_VERSION)} 的 hello（${got}）`);
          this.#close();
          return;
        }
        this.#hostToken = event.token;
        continue;
      }
      this.#apply(event);
    }
  }

  #apply(event: FrontEvent): void {
    switch (event.type) {
      case 'up':
        this.#live.set(event.threadId, event.socket);
        this.#onUp?.(event.threadId, event.socket);
        this.#settle(event.threadId, { type: 'up', socket: event.socket });
        return;
      case 'down': {
        const socket = this.#live.get(event.threadId);
        this.#live.delete(event.threadId);
        this.#onDown?.(event.threadId, event.cause, socket);
        for (const approval of [...this.#approvals.values()]) {
          if (approval.threadId !== event.threadId) continue;
          approval.reject(new Error(`thread "${event.threadId}" 的行程結束了（${event.cause}）`));
        }
        for (const waiter of [...this.#downWaiters]) {
          if (waiter.threadId === event.threadId) waiter.resolve();
        }
        if (event.cause === 'evicted') return;
        const pending = this.#pending.get(event.threadId);
        if (pending !== undefined && socket !== undefined && event.cause !== 'shutdown') {
          // 等著的 `ensure` 送出去之後才到的 `down`，表上還有這條，所以是舊行程的死訊，或就是這則 `ensure` 的回答（監督行程對被當場殺、
          // 還沒收屍的行程不理 `ensure`，收完回的 `down` 就是回答），前台分不出來：重送一次，兩種情況之後都有回答。只會重送一次：
          // 等待活著的期間表上這條只會被 `down` 刪、不會被換（`up` 一定了結等待，`down` 一定先刪表），重送之後的 `down` 表上已經沒有。
          // 監督行程對逐出中與連帶收掉（`peer`）的排隊重起，其餘死因不理（`harness/native/sandbox-spawner/src/supervisor/mod.rs` 的 `ensure`，
          // 葉子那一支與組合行程那一支各一處，那邊一改這裡要跟著看）；連帶收掉的葉子收屍時不送 `down`。重送的 `ensure` 之後那個行程、
          // 排隊位置或名額的結果就是回答。`shutdown` 一律回 `down`，所以不重送。
          this.#send({
            type: 'ensure',
            threadId: event.threadId,
            open: pending.sent,
            sharedRoot: pending.sharedRoot,
          });
          return;
        }
        this.#settle(event.threadId, { type: 'down', cause: event.cause });
        return;
      }
      case 'capacity':
        this.#settle(event.threadId, {
          type: 'capacity',
          current: event.current,
          limit: event.limit,
        });
        return;
      case 'stats':
        this.#stats = event;
        return;
      case 'approved':
        this.#received(event.request, event.receipt);
        return;
      case 'hello':
        this.#warn('[supervisor] 又收到一次 hello，略過');
        return;
      case 'stop-admission':
        void this.#stopAdmission();
        return;
    }
  }

  #received(request: number, receipt: Receipt): void {
    const approval = this.#approvals.get(request);
    if (approval === undefined) return;
    if (receipt.kind === 'none') {
      approval.reject(new Error('沒有可記這顆核准的組合行程'));
    } else if (!approval.accept(receipt)) {
      this.#warn(`[supervisor] 第 ${String(request)} 號的回條對不上在等的那一則，略過`);
    }
  }

  async #stopAdmission(): Promise<void> {
    try {
      await this.#onStopAdmission?.();
    } catch (error: unknown) {
      this.#warn(`[supervisor] 停准入失敗：${String(error)}`);
    }
    this.#send({ type: 'admission-stopped' });
  }

  #settle(threadId: string, outcome: EnsureOutcome): void {
    const pending = this.#pending.get(threadId);
    if (pending === undefined) return;
    this.#pending.delete(threadId);
    for (const waiter of pending.waiters) waiter.resolve(outcome);
  }

  #close(): void {
    if (this.#gone) return;
    this.#gone = true;
    const error = new SupervisorGoneError();
    for (const pending of this.#pending.values()) {
      for (const waiter of pending.waiters) waiter.reject(error);
    }
    for (const approval of [...this.#approvals.values()]) approval.reject(error);
    for (const waiter of [...this.#downWaiters]) waiter.reject(error);
    this.#pending.clear();
    this.#live.clear();
  }
}
