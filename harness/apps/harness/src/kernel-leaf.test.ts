import type { Json } from '@nexus/host-bridge';
import { describe, expect, it } from 'vitest';

import { KernelLeaf } from './kernel-leaf.js';
import type { AnyLeafPlugin, HandleFactory, LeafReportBody } from './kernel-leaf.js';

interface Probe {
  readonly leaf: KernelLeaf;
  readonly reports: LeafReportBody[];
  /** 等到收了 `n` 則回報。 */
  reported(n: number): Promise<readonly LeafReportBody[]>;
}

function probe(
  plugins: Record<string, AnyLeafPlugin>,
  handles: Record<string, HandleFactory> = {},
): Probe {
  const reports: LeafReportBody[] = [];
  const waiting: (() => void)[] = [];
  const leaf = new KernelLeaf({
    plugins,
    handles: { log: () => ({ info: () => undefined }), ...handles },
    report: async (body) => {
      reports.push(body);
      for (const wake of waiting.splice(0)) wake();
    },
    log: () => undefined,
  });
  return {
    leaf,
    reports,
    async reported(n) {
      while (reports.length < n) await new Promise<void>((resolve) => waiting.push(resolve));
      return reports;
    },
  };
}

const identity = { parse: (raw: unknown) => raw };

function applyPayload(extra: Record<string, Json> = {}): Json {
  return { row: 0, era: 3, seq: 7, plugin: 'p', config: { a: 1 }, handles: ['things'], ...extra };
}

describe('葉子薄層：照指令掛上與收掉', () => {
  it('begin 把世代與憑證原樣帶回，並記下世代', () => {
    const { leaf } = probe({});
    expect(leaf.begin({ era: 4, credential: 'abc' })).toEqual({ era: 4, credential: 'abc' });
    expect(leaf.era).toBe(4);
  });

  it('begin 的 payload 不對就拋', () => {
    const { leaf } = probe({});
    expect(() => leaf.begin({ era: -1, credential: 'x' })).toThrow('era');
    expect(() => leaf.begin({ era: 1 })).toThrow('credential');
    expect(() => leaf.begin([])).toThrow('物件');
  });

  it('apply：先回 null（收到了），做完才報 applied，世代與序號照搬；插件拿到 handle、驗過的設定與 signal', async () => {
    const seen: { handles: unknown; config: unknown; aborted: boolean }[] = [];
    const things = { id: 'things-handle' };
    const { leaf, reported } = probe(
      {
        p: {
          config: identity,
          apply: (handles: never, config: never, signal: AbortSignal) => {
            seen.push({ handles, config, aborted: signal.aborted });
          },
        },
      },
      { things: () => things },
    );
    expect(leaf.apply(applyPayload())).toBeNull();
    expect(await reported(1)).toEqual([{ row: 0, era: 3, seq: 7, outcome: 'applied' }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.config).toEqual({ a: 1 });
    expect(seen[0]?.aborted).toBe(false);
    expect((seen[0]?.handles as Record<string, unknown>).things).toBe(things);
    expect(leaf.mounted()).toEqual(['p']);
  });

  it('apply 拋：報 failed 帶那個錯，已登記的東西收回，不重試', async () => {
    const released: string[] = [];
    let calls = 0;
    const { leaf, reported } = probe(
      {
        p: {
          config: identity,
          apply: (handles: { things: { take(): void } }) => {
            calls += 1;
            handles.things.take();
            throw new Error('掛不上');
          },
        },
      },
      {
        things: (scope) => ({
          take: () => scope.defer(() => void released.push('收回')),
        }),
      },
    );
    leaf.apply(applyPayload());
    expect(await reported(1)).toEqual([
      { row: 0, era: 3, seq: 7, outcome: 'failed', message: '掛不上' },
    ]);
    expect(released).toEqual(['收回']);
    expect(calls).toBe(1);
    expect(leaf.mounted()).toEqual([]);
  });

  it('指名的插件或 handle 這個葉子沒有：報 failed，不掛', async () => {
    const { leaf, reported } = probe({ p: { config: identity, apply: () => undefined } });
    leaf.apply(applyPayload({ plugin: '沒有的' }));
    leaf.apply(applyPayload({ row: 1, seq: 8, handles: ['沒有的 handle'] }));
    const reports = await reported(2);
    expect(reports.map((report) => report.outcome)).toEqual(['failed', 'failed']);
    expect(reports[0]?.message).toContain('沒有的');
    expect(reports[1]?.message).toContain('沒有的 handle');
  });

  it('設定驗不過：報 failed，插件的 apply 不跑', async () => {
    let ran = false;
    const { leaf, reported } = probe({
      p: {
        config: {
          parse: () => {
            throw new Error('設定壞了');
          },
        },
        apply: () => {
          ran = true;
        },
      },
    });
    leaf.apply(applyPayload({ handles: [] }));
    expect((await reported(1))[0]).toMatchObject({ outcome: 'failed', message: '設定壞了' });
    expect(ran).toBe(false);
  });

  it('dispose：先 abort signal、再逆序串行收回，最後報 disposed；收完 handle 再登記回 Expired', async () => {
    const order: string[] = [];
    let signal: AbortSignal | undefined;
    let defer: ((dispose: () => void) => void) | undefined;
    const { leaf, reported } = probe(
      {
        p: {
          config: identity,
          apply: (
            handles: { things: { take(name: string): void } },
            _config: never,
            s: AbortSignal,
          ) => {
            signal = s;
            handles.things.take('一');
            handles.things.take('二');
            handles.things.take('三');
          },
        },
      },
      {
        things: (scope) => {
          defer = scope.defer;
          return {
            take: (name: string) =>
              scope.defer(() => {
                order.push(`${name}（signal ${String(scope.signal.aborted)}）`);
              }),
          };
        },
      },
    );
    leaf.apply(applyPayload());
    await reported(1);
    expect(signal?.aborted).toBe(false);
    expect(leaf.dispose({ row: 0, era: 3, seq: 8 })).toBeNull();
    expect((await reported(2))[1]).toEqual({ row: 0, era: 3, seq: 8, outcome: 'disposed' });
    expect(signal?.aborted).toBe(true);
    expect(order).toEqual(['三（signal true）', '二（signal true）', '一（signal true）']);
    expect(() => defer?.(() => undefined)).toThrow('Expired');
    expect(leaf.mounted()).toEqual([]);
  });

  it('一個 disposer 拋了不擋後面的；報 failed，訊息串起所有的錯', async () => {
    const ran: string[] = [];
    const { leaf, reported } = probe(
      {
        p: {
          config: identity,
          apply: (handles: { things: { take(name: string, fails: boolean): void } }) => {
            handles.things.take('一', false);
            handles.things.take('二', true);
            handles.things.take('三', true);
          },
        },
      },
      {
        things: (scope) => ({
          take: (name: string, fails: boolean) =>
            scope.defer(() => {
              ran.push(name);
              if (fails) throw new Error(`${name} 收不掉`);
            }),
        }),
      },
    );
    leaf.apply(applyPayload());
    await reported(1);
    leaf.dispose({ row: 0, era: 3, seq: 8 });
    const last = (await reported(2))[1];
    expect(ran).toEqual(['三', '二', '一']);
    expect(last).toMatchObject({ outcome: 'failed' });
    expect(last?.message).toBe('三 收不掉；二 收不掉');
  });

  it('同一列的 dispose 等在途的 apply 做完才開始', async () => {
    const order: string[] = [];
    let finish: () => void = () => undefined;
    const { leaf, reported } = probe(
      {
        p: {
          config: identity,
          apply: async (handles: { things: { take(): void } }) => {
            await new Promise<void>((resolve) => {
              finish = resolve;
            });
            handles.things.take();
            order.push('apply 完');
          },
        },
      },
      { things: (scope) => ({ take: () => scope.defer(() => void order.push('收')) }) },
    );
    leaf.apply(applyPayload());
    leaf.dispose({ row: 0, era: 3, seq: 8 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual([]);
    finish();
    const reports = await reported(2);
    expect(order).toEqual(['apply 完', '收']);
    expect(reports.map((report) => report.outcome)).toEqual(['applied', 'disposed']);
  });

  it('沒掛過的列收到 dispose 也報 disposed（內核等的是這則回報）', async () => {
    const { leaf, reported } = probe({});
    leaf.dispose({ row: 5, era: 1, seq: 2 });
    expect(await reported(1)).toEqual([{ row: 5, era: 1, seq: 2, outcome: 'disposed' }]);
  });

  it('payload 欄位不對就拋，不報', () => {
    const { leaf, reports } = probe({});
    expect(() => leaf.apply({ row: 0, era: 1, seq: 1, plugin: '', handles: [] })).toThrow('plugin');
    expect(() => leaf.apply({ row: 0, era: 1, seq: 1, plugin: 'p', handles: 'x' })).toThrow(
      'handles',
    );
    expect(() => leaf.dispose({ row: 'a', era: 1, seq: 1 })).toThrow('row');
    expect(reports).toEqual([]);
  });
});
