/**
 * per-thread 前台轉送中的 thread 下行：對話行程死掉時，先寫一顆 `process/down` 再收線，客戶端才來得及在重連之前停下。
 *
 * - **上游先斷是常態**：行程死的當下 socket 就關了，監督行程收屍之後才送 `down`。所以上游結束（乾淨結束或出錯）而監督行程
 *   還沒說這條行程沒了時，扣住下行等 `down`，最多 {@link DOWN_WAIT_MS}。行程還活著、自己收掉下行的情形等不到，上限就是客戶端
 *   重連多等的時間。
 * - **只往下交整顆框**：行程可能死在一顆框寫到一半，殘段跟 `process/down` 黏在一起會是解不開的框。
 * - **不等客戶端**：框排進佇列就放掉上游。客戶端不讀的線由 `wire-server.ts` 的心跳淘汰收。
 *
 * @module
 */

import {
  encodeSseFrame,
  PROCESS_DOWN_METHOD,
  type ProcessDownEvent,
  type ThreadDeathCause,
} from '@nexus/wire';

import type { DeathCause } from './supervisor-protocol.js';

/** 上游結束之後等監督行程 `down` 的上限。 */
export const DOWN_WAIT_MS = 3_000;

/** 要讓客戶端知道的死因；`evicted`、`shutdown` 是預期中的收線，回 `undefined`。 */
export function threadDeathCause(cause: DeathCause): ThreadDeathCause | undefined {
  return cause === 'evicted' || cause === 'shutdown' ? undefined : cause;
}

export interface FrontDownlinksOptions {
  /** 監督行程說這條 thread 現在在哪個 socket 上（`SupervisorClient.socketOf`）。 */
  readonly socketOf: (threadId: string) => string | undefined;
  readonly waitMs?: number;
}

interface Downlink {
  down(cause: ThreadDeathCause | undefined): void;
  release(): void;
}

const FRAME_END = Buffer.from('\n\n');
const NEWLINE = 0x0a;

/** 把位元組流切在最後一個框尾：回整顆框，沒寫完的尾巴留到下一塊。 */
function frameCutter() {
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
   * @param signal - 這一側主動收線（客戶端斷線、嵌入版切掉）：中止後不再等 `down`。
   */
  wrap(threadId: string, socket: string, response: Response, signal: AbortSignal): Response {
    const source = response.body;
    if (source === null) return response;
    const reader = source.getReader();
    const frames = frameCutter();
    let finished = false;
    let downSeen = false;
    let stopWaiting: (() => void) | undefined;
    let controller!: ReadableStreamDefaultController<Uint8Array>;

    const finish = (): void => {
      finished = true;
      const set = this.#bySocket.get(socket);
      set?.delete(entry);
      if (set?.size === 0) this.#bySocket.delete(socket);
      stopWaiting?.();
    };

    const entry: Downlink = {
      down: (cause) => {
        downSeen = true;
        if (finished || cause === undefined) {
          stopWaiting?.();
          return;
        }
        const event: ProcessDownEvent = {
          type: 'event',
          method: PROCESS_DOWN_METHOD,
          params: { namespace: [], timestamp: Date.now(), data: { cause } },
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
      if (downSeen || this.#closed || signal.aborted || this.#socketOf(threadId) !== socket) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const done = (): void => {
          stopWaiting = undefined;
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, this.#waitMs);
        timer.unref();
        signal.addEventListener('abort', done, { once: true });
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
    return new Response(body, { status: response.status, headers: response.headers });
  }

  /** 監督行程說 `socket` 上的行程沒了。**要在收掉往那裡的連線之前叫。** */
  down(socket: string, cause: DeathCause): void {
    const death = threadDeathCause(cause);
    for (const entry of [...(this.#bySocket.get(socket) ?? [])]) entry.down(death);
  }

  /** 前台停機：扣住的下行立刻放，之後的也不扣。 */
  close(): void {
    this.#closed = true;
    for (const set of this.#bySocket.values()) {
      for (const entry of set) entry.release();
    }
  }
}
