import { EventBus } from '@nexus/core';
import type { EventName, Events } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { ExpiredHandleError, tolerateExpiry } from './expired-handle.js';

type Next = () => Promise<unknown>;

function bench(name: EventName, listener: (...args: never[]) => unknown, unloaded = true) {
  const controller = new AbortController();
  if (unloaded) controller.abort();
  const reported: ExpiredHandleError[] = [];
  const bus = new EventBus();
  bus.on(
    name,
    tolerateExpiry(name, listener as unknown as Events[EventName], controller.signal, (error) =>
      reported.push(error),
    ),
  );
  const dispatch = bus as unknown as {
    waterfall(name: string, ...args: unknown[]): unknown;
    serial(name: string, ...args: unknown[]): Promise<unknown>;
    emit(name: string, ...args: unknown[]): void;
  };
  return { bus: dispatch, reported, controller, row: controller.signal };
}

const expired = (row: AbortSignal) => new ExpiredHandleError('過期', row);

describe('帶 next() 的事件', () => {
  it.each([
    ['當場拋', false],
    ['非同步拋', true],
  ])('還沒叫 next()（%s）：叫一次', async (_label, later) => {
    let runs = 0;
    const one = bench('tools/execute', () => {
      if (later) return Promise.reject(expired(one.row));
      throw expired(one.row);
    });
    expect(await one.bus.waterfall('tools/execute', {}, async () => ++runs)).toBe(1);
    expect(runs).toBe(1);
    expect(one.reported).toHaveLength(1);
  });

  it.each([
    ['等到結果之後才拋', true],
    ['沒等就拋', false],
  ])('叫過 next()（%s）：回那一次的結果，不重跑', async (_label, wait) => {
    let runs = 0;
    const one = bench('tools/execute', async (_exec: unknown, next: Next) => {
      const running = next();
      if (wait) await running;
      throw expired(one.row);
    });
    expect(await one.bus.waterfall('tools/execute', {}, async () => ++runs)).toBe(1);
    expect(runs).toBe(1);
    expect(one.reported).toHaveLength(1);
  });

  it('錯是從 next() 裡面出來的：原樣拋出、不算監聽過期', async () => {
    const one = bench('tools/execute', async (_exec: unknown, next: Next) => next());
    const inner = expired(one.row);
    await expect(
      one.bus.waterfall('tools/execute', {}, () => Promise.reject(inner)) as Promise<unknown>,
    ).rejects.toBe(inner);
    expect(one.reported).toEqual([]);
  });

  it('next() 當場拋：不重跑，拋的是它的錯', async () => {
    for (const own of [false, true]) {
      let runs = 0;
      const one = bench('tools/execute', (_exec: unknown, next: Next) => {
        try {
          return next();
        } catch (error) {
          throw own ? expired(one.row) : error;
        }
      });
      const inner = expired(one.row);
      const downstream = () => {
        runs += 1;
        throw inner;
      };
      expect(() => one.bus.waterfall('tools/execute', {}, downstream)).toThrow(inner);
      expect(runs).toBe(1);
      expect(one.reported).toHaveLength(own ? 1 : 0);
    }
  });

  it('next() 失敗、監聽接住之後自己才過期：拋 next() 的錯', async () => {
    const inner = new Error('工具壞了');
    const one = bench('tools/execute', async (_exec: unknown, next: Next) => {
      await next().catch(() => undefined);
      throw expired(one.row);
    });
    await expect(
      one.bus.waterfall('tools/execute', {}, () => Promise.reject(inner)) as Promise<unknown>,
    ).rejects.toBe(inner);
    expect(one.reported).toHaveLength(1);
  });

  it.each([
    ['別的錯', () => new Error('壞了'), true],
    ['別列的 handle 過期', () => expired(new AbortController().signal), true],
    ['這一列還掛著', (row: AbortSignal) => expired(row), false],
  ])('%s：原樣拋出，next() 沒人叫', async (_label, make, unloaded) => {
    let runs = 0;
    const one = bench(
      'tools/execute',
      async () => {
        throw error;
      },
      unloaded,
    );
    const error = make(one.row);
    await expect(
      one.bus.waterfall('tools/execute', {}, async () => ++runs) as Promise<unknown>,
    ).rejects.toBe(error);
    expect(runs).toBe(0);
    expect(one.reported).toEqual([]);
  });

  it('叫第二次 next() 照樣被匯流排拒絕', async () => {
    const one = bench('tools/execute', async (_exec: unknown, next: Next) => {
      await next();
      return next();
    });
    await expect(
      one.bus.waterfall('tools/execute', {}, async () => 1) as Promise<unknown>,
    ).rejects.toThrow('第二次 next()');
  });
});

describe('不帶 next() 的事件', () => {
  it('過期當作沒有這一位；別的錯照拋', async () => {
    for (const later of [true, false]) {
      const one = bench('agent/turn-stopping', () => {
        if (later) return Promise.reject(expired(one.row));
        throw expired(one.row);
      });
      expect(await one.bus.serial('agent/turn-stopping', {})).toBeUndefined();
      expect(one.reported).toHaveLength(1);
    }
    const other = bench('agent/turn-stopping', async () => {
      throw new Error('壞了');
    });
    await expect(other.bus.serial('agent/turn-stopping', {})).rejects.toThrow('壞了');
    expect(other.reported).toEqual([]);
  });
});

describe('llm/stream：交回的是串流', () => {
  type Stream = () => AsyncIterable<string>;

  function source(fail?: Error) {
    const seen = { starts: 0, closed: 0 };
    async function* chunks() {
      seen.starts += 1;
      try {
        yield 'a';
        yield 'b';
        if (fail !== undefined) throw fail;
        yield 'c';
      } finally {
        seen.closed += 1;
      }
    }
    return { seen, chunks };
  }

  async function read(stream: unknown, into: string[] = []): Promise<string[]> {
    for await (const chunk of stream as AsyncIterable<string>) into.push(chunk);
    return into;
  }

  it('第一塊之前過期：整段照送', async () => {
    const { seen, chunks } = source();
    const one = bench('llm/stream', async function* (_payload: unknown, next: Stream) {
      if (one.row.aborted) throw expired(one.row);
      yield* next();
    });
    expect(await read(one.bus.waterfall('llm/stream', {}, chunks))).toEqual(['a', 'b', 'c']);
    expect(seen).toEqual({ starts: 1, closed: 1 });
    expect(one.reported).toHaveLength(1);
  });

  it('送到一半過期：從還沒送出去的那一塊接著送，不重叫模型', async () => {
    const { seen, chunks } = source();
    const one = bench('llm/stream', async function* (_payload: unknown, next: Stream) {
      for await (const chunk of next()) {
        if (chunk === 'b') throw expired(one.row);
        yield chunk;
      }
    });
    expect(await read(one.bus.waterfall('llm/stream', {}, chunks))).toEqual(['a', 'b', 'c']);
    expect(seen).toEqual({ starts: 1, closed: 1 });
    expect(one.reported).toHaveLength(1);
  });

  it('監聽改寫過送出的塊：照塊數接，不重送也不漏', async () => {
    const { chunks } = source();
    const one = bench('llm/stream', async function* (_payload: unknown, next: Stream) {
      for await (const chunk of next()) {
        if (chunk === 'b') throw expired(one.row);
        yield chunk.toUpperCase();
      }
    });
    expect(await read(one.bus.waterfall('llm/stream', {}, chunks))).toEqual(['A', 'b', 'c']);
  });

  it('叫過 next() 當場拋：照送那一段', async () => {
    const { seen, chunks } = source();
    const one = bench('llm/stream', (_payload: unknown, next: Stream) => {
      next();
      throw expired(one.row);
    });
    expect(await read(one.bus.waterfall('llm/stream', {}, chunks))).toEqual(['a', 'b', 'c']);
    expect(seen).toEqual({ starts: 1, closed: 1 });
  });

  it('模型那一段自己壞了：拋模型的錯，已經送出的留著', async () => {
    const broken = new Error('模型斷了');
    const { chunks } = source(broken);
    const one = bench('llm/stream', async function* (_payload: unknown, next: Stream) {
      try {
        yield* next();
      } catch {
        throw expired(one.row);
      }
    });
    const got: string[] = [];
    await expect(read(one.bus.waterfall('llm/stream', {}, chunks), got)).rejects.toBe(broken);
    expect(got).toEqual(['a', 'b']);
  });

  it.each([
    ['還掛著', false],
    ['已經卸載', true],
  ])('讀的那一側提早停（列%s）：來源關掉一次', async (_label, unloaded) => {
    const { seen, chunks } = source();
    const one = bench('llm/stream', (_payload: unknown, next: Stream) => next(), unloaded);
    for await (const chunk of one.bus.waterfall(
      'llm/stream',
      {},
      chunks,
    ) as AsyncIterable<string>) {
      expect(chunk).toBe('a');
      break;
    }
    expect(seen).toEqual({ starts: 1, closed: 1 });
  });

  it('列還掛著、監聽自己提早收：來源當場關', async () => {
    const { seen, chunks } = source();
    const one = bench(
      'llm/stream',
      async function* (_payload: unknown, next: Stream) {
        for await (const chunk of next()) {
          yield chunk;
          break;
        }
        yield `closed:${String(seen.closed)}`;
      },
      false,
    );
    expect(await read(one.bus.waterfall('llm/stream', {}, chunks))).toEqual(['a', 'closed:1']);
  });
});
