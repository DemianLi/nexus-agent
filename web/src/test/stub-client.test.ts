import { describe, expect, it, vi } from 'vitest';

import { stubClient } from './stub-client';

describe('stubClient', () => {
  it('給了的方法原樣交回', async () => {
    const slashList = vi.fn(async () => ({ kind: 'ok' as const, commands: [] }));
    const client = stubClient({ slashList });
    expect(await client.slashList('t')).toEqual({ kind: 'ok', commands: [] });
    expect(client.slashList).toBe(slashList);
  });

  it('沒給的方法一呼叫就拋錯，訊息指名是哪一支', () => {
    const client = stubClient({});
    expect(() => client.threadPin('t')).toThrow('假 client 沒給 threadPin');
  });

  it('被 await、被印出來不算呼叫：then 與 symbol 鍵是 undefined', async () => {
    const client = stubClient({});
    expect(Reflect.get(client, 'then')).toBeUndefined();
    expect(Reflect.get(client, Symbol.iterator)).toBeUndefined();
    await expect(Promise.resolve(client)).resolves.toBe(client);
  });

  it('方法名要是 WireClient 上有的，拼錯就編不過', () => {
    // @ts-expect-error -- `threadPinn` 不是 WireClient 的方法
    stubClient({ threadPinn: async () => undefined });
  });
});
