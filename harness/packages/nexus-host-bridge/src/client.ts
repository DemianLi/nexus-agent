/**
 * 對話行程到宿主的一條連線：連上 socket 先送 `hello`（帶監督行程給的 token），
 * 宿主回版本相同的 `hello` 就算 ready。
 *
 * - 宿主不在、以 `retry_later` 拒絕（例如監督行程那一筆身分還沒寫到宿主）、回的版本不同、斷線、送來解不開的框、`hello` 之前送來別種框，或 ready 之後又送來 `hello`／`rejected`，都關掉這條、隔一段時間重連：第一次等 `backoffMs`，
 *   之後每次加倍到 `backoffMaxMs`；ready 過一次就回到 `backoffMs`。宿主重起之後，監督行程把身分表整張重送，同一個 token 照樣有效。
 * - 例外是帶 `quarantined` 的 `rejected`，ready 之前或之後收到都算：這個行程不會再被收。記一行，連線進 `closed`、不再連：`waitReady` 當場回 `false`、呼叫以 `host_absent` 結算，當時在跑的呼叫以 `host_lost` 結算。
 * - 連上 socket 之後 {@link HELLO_WAIT_MS} 內宿主沒回 `hello`，關掉重連；到點時回覆已經在緩衝區裡的照收。
 * - 一段連不上的期間只記第一次失敗與重新連上，不每次重試都記。
 * - socket 與計時器都 `unref`：這條連線不撐住行程，serve 收尾時不用等它。
 * - {@link HostClient.waitReady} 是有上限的等待：ready 了回 `true`，到時限或 `close` 了回 `false`。
 * - ready 之後可以 {@link HostClient.call}。每個呼叫剛好結算一次：宿主回的 `result`；呼叫端取消（`cancelled`）或 `onChunk` 丟錯
 *   （以那個錯結算），這兩種在呼叫已經送出時另送 `cancel`；或連線斷了、`close` 了（`host_lost`）。綁定跟著連線走：斷線之後宿主那邊已經放掉這條連線的一切，重連後要再登記的，掛 {@link HostClient.onReady}。
 * - 宿主送來不認得的 `id`、`seq` 跳號、`side` 是 `'h'` 的 `chunk`／`result`，都當成這條連線壞了：關掉重連。
 * - 閒著（ready、沒有呼叫在跑）時沒有任何計時器。
 *
 * @module
 */

import { createConnection, type Socket } from 'node:net';

import { HostCallError } from './errors.js';
import {
  FrameReader,
  MAX_ID,
  PROTOCOL_VERSION,
  decodeHostMessage,
  encodeClientMessage,
  frame,
  type HostMessage,
  type Json,
} from './protocol.js';

/** `connecting` 包括正在連與等下一次重連（斷線之後也回到這裡）；`closed` 由 {@link HostClient.close}，或宿主回 `quarantined` 進入。 */
export type HostConnectionState = 'connecting' | 'ready' | 'closed';

export interface HostClientOptions {
  readonly socketPath: string;
  readonly token: string;
  readonly log: (line: string) => void;
  /** 第一次重連前等多久（毫秒），預設 {@link DEFAULT_BACKOFF_MS}。 */
  readonly backoffMs?: number;
  /** 重連等待的上限（毫秒），預設 {@link DEFAULT_BACKOFF_MAX_MS}。 */
  readonly backoffMaxMs?: number;
}

export interface HostCallOptions {
  /** 中止就以 `cancelled` 結算：送出之前就中止的不送出；送出之後中止的另送 `cancel`，叫宿主那邊停下。 */
  readonly signal?: AbortSignal;
  /**
   * 串流的方法每推一塊叫一次，照 `seq` 的順序，都在結果之前。丟出的錯會取消這個呼叫，呼叫以那個錯結算。
   * 單次的方法不推塊。
   */
  readonly onChunk?: (payload: Json) => void;
  /**
   * 呼叫編號配好、框送出之前叫一次（同一條連線上，編號在呼叫結算前不會再配給別的呼叫）。串流方法的後續呼叫要指到前一個呼叫（例如 `mcp/client` 的
   * `call` 指向 `open`）時，靠它拿到編號。丟出的錯讓這個呼叫以那個錯結算，框不送出。
   */
  readonly onId?: (id: number) => void;
  /** 這次呼叫是哪一顆工具呼叫。宿主連線不送它：只有組合模式的 MCP 出口讀（`composition-mcp-bridge.ts`），放進 `mcp_call`。 */
  readonly callId?: string;
  /** 誰在呼叫（`ToolExec` 的 `callId`、`threadId`、`agent` 三格）。同 `callId`，宿主連線不送它：組合模式的 MCP 出口靠它找出記著這次呼叫的那份日誌。 */
  readonly caller?: unknown;
}

/** 宿主主動推的事件。 */
export interface HostEvent {
  readonly service: string;
  readonly topic: string;
  readonly payload: Json;
}

interface InFlight {
  readonly socket: Socket;
  readonly onChunk: ((payload: Json) => void) | undefined;
  seq: number;
  /** 已經結算給呼叫端了（取消或 onChunk 丟錯）：還在等宿主回的 `result`，收到就丟掉。 */
  settled: boolean;
  settle(outcome: { readonly ok: Json } | { readonly error: Error }): void;
  /** 以 `error` 結算，還在宿主那邊跑的話送 `cancel`。 */
  cancel(error: Error): void;
}

export const DEFAULT_BACKOFF_MS = 200;
export const DEFAULT_BACKOFF_MAX_MS = 5_000;
/** 連上 socket 之後等宿主回 `hello` 最久多久（毫秒），跟組合行程的 `HELLO_WAIT` 相同。 */
export const HELLO_WAIT_MS = 5_000;

/** 對話行程到宿主的一條連線。建構當下就開始連；斷了自己重連，直到 {@link HostClient.close} 或被隔離。 */
export class HostClient {
  readonly #options: HostClientOptions;
  readonly #backoffMs: number;
  readonly #backoffMaxMs: number;
  #state: HostConnectionState = 'connecting';
  #socket: Socket | undefined;
  #retry: NodeJS.Timeout | undefined;
  #delay: number;
  #failing = false;
  readonly #waiters = new Set<(ready: boolean) => void>();
  readonly #calls = new Map<number, InFlight>();
  readonly #readyListeners = new Set<() => void>();
  readonly #eventListeners = new Set<(event: HostEvent) => void>();
  #nextId = 0;

  constructor(options: HostClientOptions) {
    this.#options = options;
    this.#backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.#backoffMaxMs = options.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
    this.#delay = this.#backoffMs;
    this.#connect();
  }

  get state(): HostConnectionState {
    return this.#state;
  }

  waitReady(timeoutMs: number): Promise<boolean> {
    if (this.#state !== 'connecting') return Promise.resolve(this.#state === 'ready');
    return new Promise((resolve) => {
      const done = (ready: boolean) => {
        clearTimeout(timer);
        this.#waiters.delete(done);
        resolve(ready);
      };
      const timer = setTimeout(() => {
        done(false);
      }, timeoutMs);
      timer.unref();
      this.#waiters.add(done);
    });
  }

  /**
   * 呼叫宿主上的服務。
   *
   * @returns 宿主回的 `ok`。
   * @throws {@link HostCallError}：宿主回的錯誤碼；還沒 ready 是 `host_unavailable`、已經 `close` 是 `host_absent`（都沒送出去）；
   *   送出去之後斷線是 `host_lost`；取消是 `cancelled`。呼叫編不成宿主收得下的框（`payload` 不合宿主的 JSON、字串有落單的代理對、
   *   整框超過 {@link MAX_FRAME}）時丟 `HostProtocolError`，沒送出去；`onChunk` 丟的錯原樣結算。
   */
  call(
    service: string,
    method: string,
    payload: Json,
    options: HostCallOptions = {},
  ): Promise<Json> {
    const socket = this.#socket;
    if (this.#state !== 'ready' || socket === undefined) {
      return Promise.reject(
        this.#state === 'closed'
          ? new HostCallError('host_absent', '宿主連線已經關了')
          : new HostCallError('host_unavailable', '宿主還沒連上'),
      );
    }
    if (options.signal?.aborted === true) {
      return Promise.reject(new HostCallError('cancelled', '送出之前就取消了'));
    }
    const id = this.#takeId();
    let bytes: Buffer;
    try {
      bytes = frame(encodeClientMessage({ type: 'call', side: 'c', id, service, method, payload }));
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    return new Promise<Json>((resolve, reject) => {
      const { signal } = options;
      const onAbort = () => {
        call.cancel(new HostCallError('cancelled', '呼叫端取消了'));
      };
      const call: InFlight = {
        socket,
        onChunk: options.onChunk,
        seq: 0,
        settled: false,
        settle: (outcome) => {
          if (call.settled) return;
          call.settled = true;
          signal?.removeEventListener('abort', onAbort);
          if ('ok' in outcome) resolve(outcome.ok);
          else reject(outcome.error);
        },
        cancel: (error) => {
          if (call.settled) return;
          call.settle({ error });
          if (this.#calls.get(id) === call && !socket.destroyed) {
            socket.write(frame(encodeClientMessage({ type: 'cancel', side: 'c', id })));
          }
        },
      };
      options.onId?.(id);
      this.#calls.set(id, call);
      signal?.addEventListener('abort', onAbort, { once: true });
      socket.write(bytes);
    });
  }

  /** 每次 ready（包括重連之後）叫一次；回傳的函式取消登記。丟出的錯記一行 log，不影響連線。 */
  onReady(listener: () => void): () => void {
    this.#readyListeners.add(listener);
    return () => this.#readyListeners.delete(listener);
  }

  /** 宿主每推一個事件叫一次；回傳的函式取消登記。丟出的錯記一行 log，不影響連線。 */
  onEvent(listener: (event: HostEvent) => void): () => void {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  /** 停掉重連、關掉 socket，在等的 {@link HostClient.waitReady} 回 `false`、在跑的呼叫以 `host_lost` 結算；叫幾次都一樣，不記 log，之後不再連。 */
  close(): void {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    clearTimeout(this.#retry);
    this.#socket?.destroy();
    this.#settle(false);
  }

  #takeId(): number {
    while (this.#calls.has(this.#nextId))
      this.#nextId = this.#nextId === MAX_ID ? 0 : this.#nextId + 1;
    const id = this.#nextId;
    this.#nextId = id === MAX_ID ? 0 : id + 1;
    return id;
  }

  /** 一框 `chunk`／`result`：對不上在跑的呼叫就回錯的原因，由呼叫端當成這條連線壞了。 */
  #onCallFrame(
    socket: Socket,
    message: Extract<HostMessage, { type: 'chunk' | 'result' }>,
  ): string | undefined {
    const call = this.#calls.get(message.id);
    if (message.side !== 'c' || call === undefined || call.socket !== socket) {
      return `收到不認得的呼叫 ${message.side}:${String(message.id)} 的 ${message.type}`;
    }
    if (message.type === 'chunk') {
      if (message.seq !== call.seq) {
        return `呼叫 ${String(message.id)} 的塊應該是第 ${String(call.seq)} 塊，收到第 ${String(message.seq)} 塊`;
      }
      call.seq += 1;
      if (!call.settled && call.onChunk !== undefined) {
        try {
          call.onChunk(message.payload);
        } catch (error: unknown) {
          call.cancel(error instanceof Error ? error : new Error(String(error)));
        }
      }
      return undefined;
    }
    this.#calls.delete(message.id);
    call.settle(
      'ok' in message
        ? { ok: message.ok }
        : { error: new HostCallError(message.error.code, message.error.message) },
    );
    return undefined;
  }

  #dropCalls(socket: Socket): void {
    for (const [id, call] of this.#calls) {
      if (call.socket !== socket) continue;
      this.#calls.delete(id);
      call.settle({ error: new HostCallError('host_lost', '呼叫送出之後宿主連線斷了，結果不明') });
    }
  }

  #notify<T>(listeners: ReadonlySet<(value: T) => void>, value: T, what: string): void {
    for (const listener of [...listeners]) {
      try {
        listener(value);
      } catch (error: unknown) {
        this.#options.log(
          `[宿主] ${what}的處理丟了錯：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  #settle(ready: boolean): void {
    for (const waiter of [...this.#waiters]) waiter(ready);
  }

  #connect(): void {
    const reader = new FrameReader();
    const socket = createConnection(this.#options.socketPath);
    this.#socket = socket;
    socket.unref();
    let reason = '連線關了';
    let helloTimer: NodeJS.Timeout | undefined;
    const fail = (why: string) => {
      reason = why;
      socket.destroy();
    };
    socket.on('connect', () => {
      helloTimer = setTimeout(() => {
        // 事件迴圈剛被擋住時計時器比 I/O 先跑：讓緩衝區裡的回覆先讀完（`setImmediate` 排在 I/O 之後）再判。
        setImmediate(() => {
          if (this.#state === 'connecting' && !socket.destroyed) fail('宿主沒在時限內回 hello');
        });
      }, HELLO_WAIT_MS);
      helloTimer.unref();
      socket.write(
        frame(
          encodeClientMessage({
            type: 'hello',
            version: PROTOCOL_VERSION,
            token: this.#options.token,
          }),
        ),
      );
    });
    socket.on('data', (chunk: Buffer) => {
      try {
        for (const payload of reader.push(chunk)) {
          // 前一框已經讓這條關掉（`fail`，或 listener／`onChunk` 裡呼叫了 `close`）時，同一塊裡後面的框不再處理；
          // 否則後面的 hello 會讓關掉的連線、甚至已經 close 的 client 進 `#ready()`。
          if (socket.destroyed) return;
          const message = decodeHostMessage(payload);
          if (message.type === 'rejected' && message.code === 'quarantined') {
            this.#quarantined(message.reason);
          } else if (this.#state === 'ready') {
            if (message.type === 'hello' || message.type === 'rejected') {
              fail(`ready 之後收到 ${message.type}`);
            } else if (message.type === 'event') {
              this.#notify(this.#eventListeners, message, '事件');
            } else {
              const wrong = this.#onCallFrame(socket, message);
              if (wrong !== undefined) fail(wrong);
            }
          } else if (message.type !== 'hello' && message.type !== 'rejected') {
            fail(`hello 之前收到 ${message.type}`);
          } else if (message.type === 'rejected') {
            fail(`宿主拒絕：${message.reason}`);
          } else if (message.version !== PROTOCOL_VERSION) {
            fail(`宿主的版本是 ${String(message.version)}，這邊是 ${String(PROTOCOL_VERSION)}`);
          } else {
            clearTimeout(helloTimer);
            this.#ready();
          }
        }
      } catch (error: unknown) {
        fail(error instanceof Error ? error.message : String(error));
      }
    });
    socket.on('error', (error) => {
      reason = error.message;
    });
    socket.on('close', () => {
      clearTimeout(helloTimer);
      this.#closed(socket, reason);
    });
  }

  /** 宿主說這個行程被隔離了：不再連。在跑的呼叫由 socket 的 `close` 結算。 */
  #quarantined(reason: string): void {
    this.#options.log(`[宿主] 這個行程被隔離，不再連宿主（${reason}）`);
    this.close();
  }

  #ready(): void {
    this.#state = 'ready';
    this.#delay = this.#backoffMs;
    this.#failing = false;
    this.#options.log('[宿主] 連上了');
    this.#settle(true);
    this.#notify(this.#readyListeners, undefined, 'ready ');
  }

  #closed(socket: Socket, reason: string): void {
    this.#dropCalls(socket);
    if (this.#state === 'closed' || socket !== this.#socket) return;
    if (this.#state === 'ready') {
      this.#options.log(`[宿主] 斷線（${reason}），重連中`);
      this.#failing = true;
    } else if (!this.#failing) {
      this.#options.log(`[宿主] 連不上（${reason}），重連中`);
      this.#failing = true;
    }
    this.#state = 'connecting';
    const delay = this.#delay;
    this.#delay = Math.min(this.#delay * 2, this.#backoffMaxMs);
    this.#retry = setTimeout(() => {
      this.#connect();
    }, delay);
    this.#retry.unref();
  }
}
