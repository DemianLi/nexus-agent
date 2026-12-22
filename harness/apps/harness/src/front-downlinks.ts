/**
 * per-thread 前台轉送中的 thread 下行：對話行程死掉時，先寫一顆 `process/down` 再收線，客戶端才來得及在重連之前停下。
 *
 * - **上游先斷是常態**：行程死的當下 socket 就關了，監督行程收屍之後才送 `down`。所以上游結束（乾淨結束或出錯）而監督行程
 *   還沒說這條行程沒了時，扣住下行等 `down`，最多 {@link DOWN_WAIT_MS}。行程還活著、自己收掉下行的情形等不到，上限就是客戶端
 *   重連多等的時間。
 *
 * @module
 */

import {
  encodeSseFrame,
  PROCESS_DOWN_METHOD,
  type ProcessDownEvent,
  type ThreadDeathCause,
} from '@nexus/wire';

import type { FrontForwarder } from './front-forward.js';
import type { DeathCause } from './supervisor-protocol.js';

export const DOWN_WAIT_MS = 3_000;

export function threadDeathCause(cause: DeathCause): ThreadDeathCause | undefined {
  return cause === 'evicted' || cause === 'shutdown' ? undefined : cause;
}

export interface FrontDownlinksOptions {
  readonly socketOf: (threadId: string) => string | undefined;
  readonly waitMs?: number;
}

interface Downlink {
  down(cause: ThreadDeathCause | undefined): void;
  release(): void;
}

const FRAME_END = Buffer.from('\n\n');
const NEWLINE = 0x0a;

/** `take` 只回到最後一個框尾為止的整顆框，沒寫完的留到下一塊；`rest` 取走那段尾巴。 */
export function frameCutter() {
  let held: Uint8Array[] = [];
  return {
    take(chunk: Uint8Array): Uint8Array | undefined {
      const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      let end = bytes.lastIndexOf(FRAME_END);
      if (end >= 0) end += FRAME_END.length;
      else if (bytes[0] === NEWLINE && held.at(-1)?.at(-1) === NEWLINE) end = 1;
      if (end < 0) {
        held.push(chunk);
        return undefined;
      }
      const whole = Buffer.concat([...held, bytes.subarray(0, end)]);
      held = end === bytes.length ? [] : [bytes.subarray(end)];
      return whole;
    },
    rest(): Uint8Array | undefined {
      const tail = held.length === 0 ? undefined : Buffer.concat(held);
      held = [];
      return tail;
    },
  };
}

export class FrontDownlinks {
  readonly #socketOf: FrontDownlinksOptions['socketOf'];
  readonly #waitMs: number;
  readonly #bySocket = new Map<string, Set<Downlink>>();
  #closed = false;

  constructor(options: FrontDownlinksOptions) {
    this.#socketOf = options.socketOf;
    this.#waitMs = options.waitMs ?? DOWN_WAIT_MS;
  }

  /**
   * 包住對話行程回的下行本文。**要在拿到回應的當下就包**：晚一步，中間到的 `down` 就沒有人收。
   *
   * @param signal - 這一側主動收線（客戶端斷線、嵌入版切掉或不開）：中止就收掉這條線與它的登記，沒人讀也一樣。
   */
  wrap(threadId: string, socket: string, response: Response, signal: AbortSignal): Response {
    const source = response.body;
    if (source === null) return response;
    const reader = source.getReader();
    const frames = frameCutter();
    let finished = false;
    let stopWaiting: (() => void) | undefined;
    let controller!: ReadableStreamDefaultController<Uint8Array>;

    const finish = (): void => {
      finished = true;
      const set = this.#bySocket.get(socket);
      set?.delete(entry);
      if (set?.size === 0) this.#bySocket.delete(socket);
      signal.removeEventListener('abort', drop);
      stopWaiting?.();
    };

    const drop = (): void => {
      finish();
      reader.cancel().catch(() => undefined);
      // 要用 `close`：包在外面的那一層收線時還會 `cancel` 這一條，`error` 過的串流會讓它拒絕。
      controller.close();
    };

    const entry: Downlink = {
      down: (cause) => {
        if (cause === undefined) {
          stopWaiting?.();
          return;
        }
        const event: ProcessDownEvent = {
          type: 'event',
          method: PROCESS_DOWN_METHOD,
          params: { namespace: [], data: { cause } },
        };
        finish();
        // 要用 `close`：`error` 會把佇列裡還沒送出的框一起丟掉。
        controller.enqueue(new TextEncoder().encode(encodeSseFrame(event)));
        controller.close();
        reader.cancel().catch(() => undefined);
      },
      release: () => stopWaiting?.(),
    };

    const awaitDown = (): Promise<void> => {
      if (this.#closed || this.#socketOf(threadId) !== socket) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const done = (): void => {
          stopWaiting = undefined;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(done, this.#waitMs);
        timer.unref();
        stopWaiting = done;
      });
    };

    const body = new ReadableStream<Uint8Array>({
      start: (given) => {
        controller = given;
        let set = this.#bySocket.get(socket);
        if (set === undefined) this.#bySocket.set(socket, (set = new Set()));
        set.add(entry);
      },
      pull: async () => {
        for (;;) {
          let chunk: Uint8Array | undefined;
          let failure: { readonly error: unknown } | undefined;
          try {
            chunk = (await reader.read()).value;
          } catch (error) {
            failure = { error };
          }
          if (finished) return;
          if (chunk !== undefined) {
            const whole = frames.take(chunk);
            if (whole === undefined) continue;
            controller.enqueue(whole);
            return;
          }
          await awaitDown();
          if (finished) return;
          finish();
          if (failure !== undefined) {
            controller.error(failure.error);
            return;
          }
          const tail = frames.rest();
          if (tail !== undefined) controller.enqueue(tail);
          controller.close();
          return;
        }
      },
      cancel: (reason) => {
        finish();
        return reader.cancel(reason);
      },
    });
    if (signal.aborted) drop();
    else signal.addEventListener('abort', drop, { once: true });
    return new Response(body, { status: response.status, headers: response.headers });
  }

  /** 還登記著、等監督行程 `down` 的下行條數。 */
  get size(): number {
    let size = 0;
    for (const set of this.#bySocket.values()) size += set.size;
    return size;
  }

  /** 監督行程說 `socket` 上的行程沒了。**要在收掉往那裡的連線之前叫。** */
  down(socket: string, cause: DeathCause): void {
    const death = threadDeathCause(cause);
    for (const entry of [...(this.#bySocket.get(socket) ?? [])]) entry.down(death);
  }

  close(): void {
    this.#closed = true;
    for (const set of this.#bySocket.values()) {
      for (const entry of set) entry.release();
    }
  }
}

/** 監督行程的 `down` 到了前台：收掉往那個行程的下行與連線。`socket` 是 `undefined` 代表那條 thread 本來就沒有活著的行程。 */
export function closeDownedProcess(
  { downlinks, forwarder }: { downlinks: FrontDownlinks; forwarder: FrontForwarder },
  socket: string | undefined,
  cause: DeathCause,
): void {
  if (socket === undefined) return;
  downlinks.down(socket, cause);
  forwarder.forget(socket);
}
