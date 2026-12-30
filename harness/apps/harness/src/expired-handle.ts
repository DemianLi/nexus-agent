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

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as { then?: unknown } | null | undefined)?.then === 'function';

type Listener = (...args: unknown[]) => unknown;

/** `next()` 的結果：還沒叫是 `undefined`。 */
type Downstream = { readonly value: unknown } | { readonly error: unknown } | undefined;

/**
 * 包一位監聽者：它因為**自己那一列**的 handle 過期而拋錯時，叫 `onExpired`，事件照沒有這一位的樣子走完。
 *
 * 帶 `next()` 的事件，`next()` 不重跑：還沒叫過才叫一次，叫過就用那一次的結果，那一次失敗了就拋它的錯。錯是從 `next()` 裡面
 * 出來的（例如舊工具自己的 handle 過期），原樣拋出，也不叫 `onExpired`。其他錯與還掛著的列的錯都原樣拋出。
 *
 * 交回串流的事件（`llm/stream`）：交回之前過期照上面處理；串流原樣交出去、不包，之後才過期的錯照原樣拋出。出廠的授權名單上
 * 沒有插件訂這個事件。
 */
export function tolerateExpiry(
  name: EventName,
  listener: Events[EventName],
  row: AbortSignal,
  onExpired: (error: ExpiredHandleError) => void,
): Events[EventName] {
  const run = listener as unknown as Listener;
  const intercepts = WATERFALL_EVENTS.has(name);
  const isOwn = (error: unknown): error is ExpiredHandleError =>
    row.aborted && error instanceof ExpiredHandleError && error.row === row;

  const guarded: Listener = (...args) => {
    const next = intercepts ? (args.at(-1) as () => unknown) : () => undefined;
    let downstream: Downstream;
    const tracked = (): unknown => {
      // 第二次匯流排會拒絕，記著的仍是第一次的結果。
      if (downstream !== undefined) return next();
      try {
        const value = next();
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
      if (isThenable(value)) {
        return Promise.resolve(value).then(
          (settled) => {
            onExpired(error);
            return settled;
          },
          (inner: unknown) => failInner(inner, error),
        );
      }
      onExpired(error);
      return value;
    };
    try {
      const returned = run(...(intercepts ? [...args.slice(0, -1), tracked] : args));
      return isThenable(returned) ? Promise.resolve(returned).catch(recover) : returned;
    } catch (error) {
      return recover(error);
    }
  };
  return guarded as unknown as Events[EventName];
}
