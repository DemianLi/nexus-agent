/**
 * 組合模式的會話日誌：讀、續接、遷移照舊在這個行程（{@link JsonlSessionStore}），寫入交給組合行程
 * （`host/src/composition/log_port.rs` 的 `log_open`／`log_append`／`log_flush`／`log_close`）。落盤的位元組相同。
 *
 * - 第一次 `append` 或 `flush` 才交接（{@link handOverSessionWriter}）：撕裂的尾巴照舊由這一側截，之後寫租約由組合行程握著。
 * - `append` 在行送上橋就完成，不等落盤；`flush` 與 `close` 完成代表落盤了。
 *   工具動手前由 `session-checkpoint-policy` 那一列（`@nexus/core/session-checkpoint-policy` 的 `createSessionCheckpointListener`）叫 `flush` 並等它。
 *   停用那一列，免核准的呼叫就沒有人等，`tool/call` 還沒落盤工具就可能動手（MCP 工具除外：開了核准檢查的組合行程等落盤才轉給宿主）；要核准的只剩接回前那一次，寫不出去或等到期限也照樣往下跑。
 * - 組合行程寫失敗時行留在它那裡：下一次 `append` 先 `log_flush` 重試，重試不成就拒收新的一批。
 * - 橋斷了就寫不進去，`flush`／`close` 拒絕；送出去還沒回的那些由組合行程寫完。
 *
 * @module
 */

import {
  SessionAlreadyExistsError,
  SessionAlreadyOwnedError,
  SessionHandleClosedError,
  type ResumedStoredSession,
  type SessionEvent,
  type StoredSession,
  type StoredSessionHeader,
} from '@nexus/core';
import { PairSendError, type Json } from '@nexus/host-bridge';

import {
  encodeAppendBatch,
  handOverSessionWriter,
  type JsonlSessionStore,
  type SessionHandOver,
} from './jsonl-session-store.js';

/**
 * 一個 `log_append` 最多帶幾個 UTF-16 單位。帶的是 JSON 行，沒有孤立代理對、換行以外沒有控制字元，
 * 再編進框裡每單位最多 3 位元組，一塊最多 768 KiB，裝得進兩側的框上限（1 MiB）。
 */
export const LOG_CHUNK_UNITS = 256 * 1024;
/** 這個行程同時在飛的日誌呼叫上限，留一半的 `PAIR_MAX_CALLS` 給別的呼叫。 */
export const LOG_CALLS_IN_FLIGHT = 32;

/** 橋上日誌寫入用到的那一段，`PairClient` 就合這個形狀。 */
export interface SessionLogClient {
  readonly paused: boolean;
  readonly closed: Promise<unknown>;
  writable(): Promise<void>;
  call(method: string, payload: Json): Promise<Json>;
}

export interface SessionLogLink {
  /** 排上橋就完成，呼叫照送出的順序到組合行程；`reply` 是它的回覆。沒送出去就拒絕。 */
  send(method: string, payload: Json): Promise<{ readonly reply: Promise<Json> }>;
}

/** 橋在 store 之後才連上：`connect` 之前的 `send` 等著。 */
export function createSessionLogLink(maxInFlight = LOG_CALLS_IN_FLIGHT): SessionLogLink & {
  connect(client: SessionLogClient): void;
} {
  let connect: (client: SessionLogClient) => void = () => undefined;
  let lost = false;
  const connected = new Promise<SessionLogClient>((resolve) => {
    connect = resolve;
  });
  const inFlight = new Set<Promise<void>>();
  return {
    connect(client) {
      const gone = () => {
        lost = true;
      };
      void client.closed.then(gone, gone);
      connect(client);
    },
    async send(method, payload) {
      const client = await connected;
      let reply: Promise<Json>;
      for (;;) {
        while (!lost && (client.paused || inFlight.size >= maxInFlight)) {
          await (client.paused ? client.writable() : Promise.race(inFlight));
        }
        reply = client.call(method, payload);
        const refused = await refusalOf(reply);
        if (refused === undefined) break;
        if (refused.reason !== 'busy' && refused.reason !== 'paused') throw refused;
        // 橋的名額被別的呼叫佔滿（`busy`）或剛暫停（`paused`）：等自己的回一個，沒有就讓一圈。
        await (inFlight.size > 0
          ? Promise.race(inFlight)
          : new Promise((resolve) => setImmediate(resolve)));
      }
      const settled: Promise<void> = reply
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => inFlight.delete(settled));
      inFlight.add(settled);
      return { reply };
    },
  };
}

/**
 * `call` 沒送出去時回那個錯。`PairClient` 這種情形回的是已經拒絕的 promise，所以它的回呼排在下面那個 microtask 前面。
 */
function refusalOf(reply: Promise<Json>): Promise<PairSendError | undefined> {
  return new Promise((resolve) => {
    reply.catch((error: unknown) => {
      if (error instanceof PairSendError) resolve(error);
    });
    queueMicrotask(() => {
      resolve(undefined);
    });
  });
}

/** 在碼點邊界上把 `text` 切成每塊最多 `units` 個 UTF-16 單位。 */
export function splitAtCodePoints(text: string, units: number): readonly string[] {
  const pieces: string[] = [];
  let from = 0;
  while (text.length - from > units) {
    let to = from + units;
    const last = text.charCodeAt(to - 1);
    if (last >= 0xd800 && last <= 0xdbff) to -= 1;
    pieces.push(text.slice(from, to));
    from = to;
  }
  pieces.push(text.slice(from));
  return pieces;
}

function fieldOf(reply: Json, key: string): number | undefined {
  if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) return undefined;
  const value = (reply as { readonly [name: string]: Json })[key];
  return typeof value === 'number' ? value : undefined;
}

/** 撞名與租約被佔在寫入時才知道；型別照 TS 後端。 */
function typed(id: string, error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  if (error.message.startsWith('already_exists:')) {
    return new SessionAlreadyExistsError(id, { cause: error });
  }
  return error.message.startsWith('locked:') ? new SessionAlreadyOwnedError(id) : error;
}

/** 見 {@link SessionLogHandles.of}。 */
export type SessionLogHandle = number | null | undefined;

/** 會話 id 到組合行程那邊的寫入把手。`mcp_call` 靠它說是哪一份日誌。 */
export interface SessionLogHandles {
  /**
   * 先把這份日誌已經記下的都排上橋，再回它的把手；不等落盤。之後送出去的呼叫，到組合行程時那些行已經在它手上。
   *
   * @returns 有一行交不過去就是 `null`；沒有這份日誌、或它還沒寫過東西是 `undefined`。
   */
  of(sessionId: string): Promise<SessionLogHandle>;
  add(sessionId: string, handle: () => Promise<SessionLogHandle>): () => void;
}

export function createSessionLogHandles(): SessionLogHandles {
  const open = new Map<string, () => Promise<SessionLogHandle>>();
  return {
    of: async (sessionId) => open.get(sessionId)?.(),
    add(sessionId, handle) {
      open.set(sessionId, handle);
      return () => {
        if (open.get(sessionId) === handle) open.delete(sessionId);
      };
    },
  };
}

class CompositionStoredSession implements StoredSession {
  readonly #id: string;
  readonly #inner: StoredSession;
  readonly #link: SessionLogLink;
  #nextSeq: number;
  #handOver: SessionHandOver | undefined;
  #log: number | undefined;
  /** 上一次落盤失敗了，行還在組合行程手上。 */
  #failed = false;
  #tail: Promise<void> = Promise.resolve();
  #closing: Promise<void> | undefined;
  readonly #handles: SessionLogHandles | undefined;
  #forget: (() => void) | undefined;

  constructor(
    id: string,
    inner: StoredSession,
    link: SessionLogLink,
    nextSeq: number,
    handles?: SessionLogHandles,
  ) {
    this.#id = id;
    this.#inner = inner;
    this.#link = link;
    this.#nextSeq = nextSeq;
    this.#handles = handles;
  }

  attached(deliver: () => Promise<void>): void {
    this.#forget = this.#handles?.add(this.#id, async () => {
      try {
        await deliver();
      } catch {
        // 協調器保留那幾行、記警告。組合行程手上可能有同一個 `callId` 的舊紀錄，給了把手就會拿它當這一次的。
        return null;
      }
      return this.#log;
    });
  }

  async append(events: readonly SessionEvent[]): Promise<void> {
    this.#assertOpen();
    if (events.length === 0) return;
    return this.#enqueue(async () => {
      const text = encodeAppendBatch(this.#id, events, this.#nextSeq);
      const log = await this.#open();
      if (this.#failed) await this.#flushRemote(log);
      const pieces = splitAtCodePoints(text, LOG_CHUNK_UNITS);
      for (const [index, lines] of pieces.entries()) {
        const more = index < pieces.length - 1;
        const { reply } = await this.#link.send('log_append', {
          log,
          lines,
          ...(more && { more }),
        });
        if (!more) this.#watch(reply);
      }
      this.#nextSeq += events.length;
    });
  }

  async flush(): Promise<void> {
    this.#assertOpen();
    return this.#enqueue(async () => this.#flushRemote(await this.#open()));
  }

  close(): Promise<void> {
    return (this.#closing ??= this.#enqueue(() => this.#shutdown()));
  }

  async #open(): Promise<number> {
    if (this.#log !== undefined) return this.#log;
    this.#handOver ??= await handOverSessionWriter(this.#inner);
    const { reply } = await this.#link.send('log_open', { ...this.#handOver.open });
    const log = fieldOf(await reply, 'log');
    if (log === undefined) throw new Error(`會話 "${this.#id}" 的 log_open 沒有回寫入把手`);
    this.#log = log;
    return log;
  }

  #watch(reply: Promise<Json>): void {
    reply.then(
      (answer) => {
        this.#settled(answer);
      },
      () => {
        this.#failed = true;
        this.#handOver?.written();
      },
    );
  }

  #settled(answer: Json): void {
    const bytes = fieldOf(answer, 'bytes');
    if (bytes !== undefined) this.#handOver?.grewTo(bytes);
    this.#handOver?.written();
  }

  async #flushRemote(log: number): Promise<void> {
    const { reply } = await this.#link.send('log_flush', { log });
    let answer: Json;
    try {
      answer = await reply;
    } catch (error: unknown) {
      this.#failed = true;
      this.#handOver?.written();
      throw typed(this.#id, error);
    }
    this.#failed = false;
    this.#settled(answer);
  }

  async #shutdown(): Promise<void> {
    this.#forget?.();
    const failures: unknown[] = [];
    const log = this.#log;
    if (log !== undefined) {
      try {
        const { reply } = await this.#link.send('log_close', { log });
        await reply;
      } catch (error: unknown) {
        failures.push(error);
      }
      this.#handOver?.written();
    }
    try {
      await this.#inner.close();
    } catch (error: unknown) {
      failures.push(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, `會話 "${this.#id}" 收尾有 ${failures.length} 步失敗`);
    }
  }

  #assertOpen(): void {
    if (this.#closing !== undefined) throw new SessionHandleClosedError(this.#id);
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task);
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

/** `inner` 的寫入改走 `link`。 */
export function createCompositionSessionStore(
  inner: JsonlSessionStore,
  link: SessionLogLink,
  handles?: SessionLogHandles,
): JsonlSessionStore {
  return {
    directory: inner.directory,
    create: (header: StoredSessionHeader) =>
      new CompositionStoredSession(header.id, inner.create(header), link, 0, handles),
    async resume(id: string): Promise<ResumedStoredSession> {
      const resumed = await inner.resume(id);
      return {
        ...resumed,
        stored: new CompositionStoredSession(
          id,
          resumed.stored,
          link,
          resumed.events.length,
          handles,
        ),
      };
    },
    list: (options) => inner.list(options),
    open: (id, access) => inner.open(id, access),
  };
}
