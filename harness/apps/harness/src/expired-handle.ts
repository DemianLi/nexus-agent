import type { EventName, Events } from '@nexus/core';

import { WATERFALL_EVENTS } from './event-intercept-grants.js';

/** 一列收掉之後，它手上的 handle 還被叫。 */
export class ExpiredHandleError extends Error {
  override readonly name = 'ExpiredHandleError';

  /** @param row - 拿著這個 handle 的那一列的 `signal`，用來認是誰的 handle。 */
  constructor(
    message: string,
    readonly row: AbortSignal,
  ) {
    super(message);
  }
}

/** 監聽者後面那一段（`next()`）交回的串流。監聽者半路拋錯時，從它還沒送出去的那一塊接著送。 */
class DownstreamStream implements AsyncIterable<unknown> {
  readonly #source: AsyncIterator<unknown>;
  readonly #row: AbortSignal;
  /** 監聽者拿走、還沒送出去的。 */
  readonly #pending: unknown[] = [];
  #done = false;
  failure: { readonly error: unknown } | undefined;

  constructor(source: AsyncIterable<unknown>, row: AbortSignal) {
    this.#source = source[Symbol.asyncIterator]();
    this.#row = row;
  }

  [Symbol.asyncIterator](): AsyncIterator<unknown> {
    return {
      next: () => this.#pull(),
      // 監聽者的 `for await` 拋錯時會先關掉來源。列已經卸載的先不關，後面可能還要接著送；由用的那一側收尾時關。
      return: async () => {
        if (!this.#row.aborted) await this.close();
        return { done: true, value: undefined };
      },
    };
  }

  sent(chunk: unknown): void {
    const at = this.#pending.indexOf(chunk);
    this.#pending.splice(0, at < 0 ? 1 : at + 1);
  }

  async *rest(): AsyncGenerator<unknown> {
    try {
      while (this.#pending.length > 0) yield this.#pending.shift();
      while (!(await this.#pull()).done) yield this.#pending.shift();
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.#done) return;
    this.#done = true;
    await this.#source.return?.();
  }

  async #pull(): Promise<IteratorResult<unknown>> {
    if (this.#done) return { done: true, value: undefined };
    try {
      const pulled = await this.#source.next();
      if (pulled.done === true) this.#done = true;
      else this.#pending.push(pulled.value);
      return pulled;
    } catch (error) {
      this.#done = true;
      this.failure = { error };
      throw error;
    }
  }
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as { then?: unknown } | null | undefined)?.then === 'function';

const isStream = (value: unknown): value is AsyncIterable<unknown> =>
  typeof value === 'object' && value !== null && Symbol.asyncIterator in value;

type Listener = (...args: unknown[]) => unknown;

/** `next()` 的結果：還沒叫是 `undefined`。 */
type Downstream = { readonly value: unknown } | { readonly error: unknown } | undefined;

/**
 * 包一位監聽者：它因為**自己那一列**的 handle 過期而拋錯時，叫 `onExpired`，事件照沒有這一位的樣子走完。
 *
 * 帶 `next()` 的事件，`next()` 不重跑：還沒叫過才叫一次，叫過就用那一次的結果，那一次失敗了就拋它的錯。錯是從 `next()` 裡面
 * 出來的（例如舊工具自己的 handle 過期），原樣拋出，也不叫 `onExpired`。其他錯與還掛著的列的錯都原樣拋出。
 */
export function tolerateExpiry(
  name: EventName,
  listener: Events[EventName],
  row: AbortSignal,
  onExpired: (error: ExpiredHandleError) => void,
): Events[EventName] {
  const run = listener as unknown as Listener;
  const isOwn = (error: unknown): error is ExpiredHandleError =>
    row.aborted && error instanceof ExpiredHandleError && error.row === row;

  const observer: Listener = (...args) => {
    const recover = (error: unknown): undefined => {
      if (!isOwn(error)) throw error;
      onExpired(error);
    };
    try {
      const returned = run(...args);
      return isThenable(returned) ? Promise.resolve(returned).catch(recover) : returned;
    } catch (error) {
      return recover(error);
    }
  };

  const interceptor: Listener = (...args) => {
    const next = args.at(-1) as () => unknown;
    let downstream: Downstream;
    const tracked = (): unknown => {
      // 第二次照樣往下叫：匯流排自己會拒絕。
      if (downstream !== undefined) return next();
      try {
        const returned = next();
        const value = isStream(returned) ? new DownstreamStream(returned, row) : returned;
        downstream = { value };
        return value;
      } catch (error) {
        downstream = { error };
        throw error;
      }
    };
    /** 監聽者拋了 `error`，而 `next()` 失敗在 `inner`。 */
    const failInner = (inner: unknown, error: ExpiredHandleError): never => {
      if (inner !== error) onExpired(error);
      throw inner;
    };
    const recover = (error: unknown): unknown => {
      if (!isOwn(error)) throw error;
      if (downstream === undefined) {
        onExpired(error);
        return next();
      }
      if ('error' in downstream) return failInner(downstream.error, error);
      const { value } = downstream;
      if (value instanceof DownstreamStream) {
        if (value.failure !== undefined) return failInner(value.failure.error, error);
        onExpired(error);
        return value.rest();
      }
      return Promise.resolve(value).then(
        (settled) => {
          onExpired(error);
          return settled;
        },
        (inner: unknown) => failInner(inner, error),
      );
    };
    async function* stream(returned: AsyncIterable<unknown>): AsyncGenerator<unknown> {
      const source = (): DownstreamStream | undefined =>
        downstream !== undefined &&
        'value' in downstream &&
        downstream.value instanceof DownstreamStream
          ? downstream.value
          : undefined;
      try {
        try {
          for await (const chunk of returned) {
            source()?.sent(chunk);
            yield chunk;
          }
        } catch (error) {
          yield* recover(error) as AsyncIterable<unknown>;
        }
      } finally {
        await source()?.close();
      }
    }
    try {
      const returned = run(...args.slice(0, -1), tracked);
      if (isStream(returned)) return stream(returned);
      return isThenable(returned) ? Promise.resolve(returned).catch(recover) : returned;
    } catch (error) {
      return recover(error);
    }
  };

  return (WATERFALL_EVENTS.has(name) ? interceptor : observer) as unknown as Events[EventName];
}
