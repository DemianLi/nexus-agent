/**
 * `ToolThread` 的 `on`／`join`／`provide`（#2533）：樹上的插件經這三格登記的東西，要落在那一列在清單上的位置，跟相容層那一列
 * 直接對 registry 登記的一樣，而且撤得掉。
 *
 * 走的是 core 真的 `loadPlugins`。排序的測試載三列 A、B、C：A 與 C 是相容層的直接登記，B 在 `apply` 裡 await {@link runThreadSources}。
 *
 * @module
 */

import { loadPlugins, WORKSPACE_CAPABILITY } from '@nexus/core';
import type { Events, PluginEntry, PluginRegistry } from '@nexus/core';
import type { NexusTool, ToolRound, ToolThread, ToolThreadSource } from '@nexus/tools';
import { describe, expect, it } from 'vitest';

import { runThreadSources } from './thread-source.js';

type Exec = Parameters<Events['tools/execute']>[0];
type Outcome = Awaited<ReturnType<Parameters<Events['tools/execute']>[1]>>;

const EXEC = {
  callId: 'call-1',
  name: 'probe',
  args: {},
  agent: { kind: 'root' },
} as unknown as Exec;
const INNER = { kind: 'inner-result' } as unknown as Outcome;

function plugin(
  name: string,
  apply: (registry: PluginRegistry) => void | Promise<void>,
): PluginEntry {
  return { plugin: { name, apply } };
}

function viaThread(name: string, source: ToolThreadSource): PluginEntry {
  return plugin(name, (registry) =>
    runThreadSources(registry, [{ threadSource: source, services: [] }], { id: name, module: {} }),
  );
}

function marking(order: string[], label: string): Events['tools/execute'] {
  return (_exec, next) => {
    order.push(label);
    return next();
  };
}

describe('ToolThread.on／join／provide 落在那一列的位置', () => {
  it("on('tools/execute')：排在前後兩列相容層監聽者之間，交出的是 next() 原樣那一份", async () => {
    const order: string[] = [];
    let seenExec: unknown;
    const { registry } = await loadPlugins([
      plugin('a', (r) => void r.events.on('tools/execute', marking(order, 'a'))),
      viaThread('b', (thread) => {
        thread.on?.('tools/execute', (exec, next) => {
          seenExec = exec;
          order.push('b');
          return next();
        });
      }),
      plugin('c', (r) => void r.events.on('tools/execute', marking(order, 'c'))),
    ]);

    const result = await registry.dispatch.waterfall('tools/execute', EXEC, () =>
      Promise.resolve(INNER),
    );

    expect(order).toEqual(['a', 'b', 'c']);
    expect(result).toBe(INNER);
    expect(seenExec).toBe(EXEC);
    expect(
      registry.events
        .listeners()
        .filter((info) => info.name === 'tools/execute')
        .map((info) => [info.origin?.name, info.prepend]),
    ).toEqual([
      ['a', false],
      ['b', false],
      ['c', false],
    ]);
  });

  it('join：參與者依列序排在前後兩列之間，subject 原樣交給它', async () => {
    const subject = { thread: 'thread-1' };
    let seen: unknown;
    const { registry } = await loadPlugins([
      plugin('a', (r) => void r.sessions.join(() => {})),
      viaThread('b', (thread) => {
        thread.join?.((s) => {
          seen = s;
        });
      }),
      plugin('c', (r) => void r.sessions.join(() => {})),
    ]);

    const installers = registry.sessions.installers();
    expect(installers.map((entry) => entry.origin.name)).toEqual(['a', 'b', 'c']);
    installers[1]?.value(subject as never);
    expect(seen).toBe(subject);
  });

  it("provide('workspace')：能力記在那一列名下", async () => {
    const { registry } = await loadPlugins([
      viaThread('b', (thread) => {
        thread.provide?.(WORKSPACE_CAPABILITY);
      }),
    ]);
    expect(registry.capabilities.has(WORKSPACE_CAPABILITY)).toBe(true);
    expect(
      registry.capabilities.providers(WORKSPACE_CAPABILITY).map((origin) => origin.name),
    ).toEqual(['b']);
  });
});

describe('ToolThread.on／join／provide 的範圍', () => {
  async function rejectionOf(source: ToolThreadSource): Promise<unknown> {
    return loadPlugins([viaThread('b', source)]).then(
      () => undefined,
      (error: unknown) => error,
    );
  }

  it("on 只收 'tools/execute' 與 'agent/pre-step'、provide 只收 'workspace'：別的值拋 TypeError", async () => {
    const offEvent = await rejectionOf((thread) => {
      (thread.on as (event: string, listener: unknown) => unknown)('tools/result', () => {});
    });
    expect(String((offEvent as Error).cause ?? offEvent)).toMatch(/只收 'tools\/execute'/);

    const offCapability = await rejectionOf((thread) => {
      (thread.provide as (capability: string) => unknown)('network');
    });
    expect(String((offCapability as Error).cause ?? offCapability)).toMatch(/只收 'workspace'/);
  });

  it('來源 resolve 之後再呼叫 on、join、provide 都拋', async () => {
    let kept: ToolThread | undefined;
    await loadPlugins([
      viaThread('b', (thread) => {
        kept = thread;
      }),
    ]);
    const thread = kept as ToolThread;
    expect(() => thread.on?.('tools/execute', (_exec, next) => next())).toThrow(/thread\.on\(\)/);
    expect(() => thread.join?.(() => {})).toThrow(/thread\.join\(\)/);
    expect(() => thread.provide?.('workspace')).toThrow(/thread\.provide\(\)/);
  });
});

describe('ToolThread.on／join／provide 撤得掉', () => {
  it('三個 undo 各自撤掉自己那一筆，第二次呼叫是 no-op', async () => {
    const undos: (() => void)[] = [];
    const { registry } = await loadPlugins([
      viaThread('b', (thread) => {
        undos.push(
          thread.on?.('tools/execute', (_exec, next) => next()) as () => void,
          thread.join?.(() => {}) as () => void,
          thread.provide?.('workspace') as () => void,
        );
      }),
    ]);
    expect(registry.dispatch.count('tools/execute')).toBe(1);
    expect(registry.sessions.installers()).toHaveLength(1);
    expect(registry.capabilities.has(WORKSPACE_CAPABILITY)).toBe(true);

    for (const undo of undos) {
      undo();
      undo();
    }

    expect(registry.dispatch.count('tools/execute')).toBe(0);
    expect(registry.sessions.installers()).toHaveLength(0);
    expect(registry.capabilities.has(WORKSPACE_CAPABILITY)).toBe(false);
  });

  it('那一列掉了（逐列掉模式、之後的來源 reject）：三樣跟著撤，別列照樣掛著', async () => {
    const result = await loadPlugins(
      [
        plugin('a', (r) => void r.events.on('tools/execute', (_exec, next) => next())),
        viaThread('b', (thread) => {
          thread.on?.('tools/execute', (_exec, next) => next());
          thread.join?.(() => {});
          thread.provide?.('workspace');
          throw new Error('故意在 threadSource 裡壞掉');
        }),
      ],
      undefined,
      { perEntry: true },
    );
    expect(result.dropped.map((item) => item.origin.name)).toEqual(['b']);
    expect(
      result.registry.events
        .listeners()
        .filter((info) => info.name === 'tools/execute')
        .map((info) => info.origin?.name),
    ).toEqual(['a']);
    expect(result.registry.sessions.installers()).toHaveLength(0);
    expect(result.registry.capabilities.has(WORKSPACE_CAPABILITY)).toBe(false);
  });

  it('thread 收掉（載入結果的 dispose）：監聽者清掉，之後派發不再經過它', async () => {
    let calls = 0;
    const loaded = await loadPlugins([
      viaThread('b', (thread) => {
        thread.on?.('tools/execute', (_exec, next) => {
          calls += 1;
          return next();
        });
      }),
    ]);
    await loaded.dispose();
    expect(loaded.registry.dispatch.count('tools/execute')).toBe(0);
    await loaded.registry.dispatch.waterfall('tools/execute', EXEC, () => Promise.resolve(INNER));
    expect(calls).toBe(0);
  });
});

describe("ToolThread.on('agent/pre-step')（2.11.0）", () => {
  const SIGNAL = new AbortController().signal;
  const PAYLOAD = { threadId: 't-1', step: 3, signal: SIGNAL };
  const CONTINUE = { kind: 'continue' } as const;

  it('拿到 thread、步數、中止訊號；內側定了這一步才叫它，等它做完才往外交', async () => {
    const order: string[] = [];
    let seen: unknown;
    const { registry } = await loadPlugins([
      plugin(
        'a',
        (r) => void r.events.on('agent/pre-step', (_p, next) => (order.push('a'), next())),
      ),
      viaThread('b', (thread) => {
        thread.on?.('agent/pre-step', async (step) => {
          seen = step;
          await new Promise((resolve) => setTimeout(resolve, 5));
          order.push('b');
        });
      }),
      plugin(
        'c',
        (r) => void r.events.on('agent/pre-step', (_p, next) => (order.push('c'), next())),
      ),
    ]);
    const decision = await registry.dispatch.waterfall('agent/pre-step', PAYLOAD, async () => {
      order.push('inner');
      return CONTINUE;
    });
    expect(order).toEqual(['a', 'c', 'inner', 'b']);
    expect(decision).toEqual(CONTINUE);
    expect(seen).toEqual(PAYLOAD);
    expect((seen as { signal: AbortSignal }).signal).toBe(SIGNAL);
  });

  it('回傳值改不了這一步：回什麼都照樣往內交、交出內層的決定', async () => {
    const { registry } = await loadPlugins([
      viaThread('b', (thread) => {
        thread.on?.('agent/pre-step', (() => ({ kind: 'reject', reason: '擋' })) as never);
      }),
    ]);
    let inner = 0;
    const decision = await registry.dispatch.waterfall('agent/pre-step', PAYLOAD, async () => {
      inner += 1;
      return CONTINUE;
    });
    expect(inner).toBe(1);
    expect(decision).toEqual(CONTINUE);
  });

  it('拋錯同 tools/execute：原樣往外拋，這一步拋錯', async () => {
    const boom = new Error('pre-step 壞了');
    const { registry } = await loadPlugins([
      viaThread('b', (thread) => {
        thread.on?.('agent/pre-step', () => {
          throw boom;
        });
      }),
    ]);
    let inner = 0;
    await expect(
      registry.dispatch.waterfall('agent/pre-step', PAYLOAD, async () => {
        inner += 1;
        return CONTINUE;
      }),
    ).rejects.toBe(boom);
    expect(inner).toBe(1);
  });

  it('內側回 reject：不叫它，原樣交出 reject', async () => {
    let calls = 0;
    const { registry } = await loadPlugins([
      viaThread('b', (thread) => {
        thread.on?.('agent/pre-step', () => {
          calls += 1;
        });
      }),
    ]);
    const reject = { kind: 'reject', reason: '擋' } as const;
    const decision = await registry.dispatch.waterfall(
      'agent/pre-step',
      PAYLOAD,
      async () => reject,
    );
    expect(decision).toBe(reject);
    expect(calls).toBe(0);
  });

  it('這一步已經中止：不叫它，交出內側的決定', async () => {
    let calls = 0;
    const { registry } = await loadPlugins([
      viaThread('b', (thread) => {
        thread.on?.('agent/pre-step', () => {
          calls += 1;
        });
      }),
    ]);
    const aborted = new AbortController();
    aborted.abort();
    const decision = await registry.dispatch.waterfall(
      'agent/pre-step',
      { ...PAYLOAD, signal: aborted.signal },
      async () => CONTINUE,
    );
    expect(decision).toEqual(CONTINUE);
    expect(calls).toBe(0);
  });

  it('撤得掉：撤了之後不再被叫', async () => {
    let calls = 0;
    let off: (() => void) | undefined;
    const { registry } = await loadPlugins([
      viaThread('b', (thread) => {
        off = thread.on?.('agent/pre-step', () => {
          calls += 1;
        });
      }),
    ]);
    off?.();
    await registry.dispatch.waterfall('agent/pre-step', PAYLOAD, async () => CONTINUE);
    expect(calls).toBe(0);
  });
});

describe('ToolThread.section 的 text 收到的 context（2.8.0，2.14.0 加 agent）', () => {
  it('函式只拿到 { call, agent }，call 是相容層交給段的那一份身分，認不出呼叫者就沒有 agent；字串原樣登記', async () => {
    const seen: unknown[] = [];
    const { registry } = await loadPlugins([
      viaThread('b', (thread) => {
        thread.section({
          name: 'probe:fn',
          order: 2000,
          text: (context) => {
            seen.push(context);
            return '段';
          },
        });
        thread.section({ name: 'probe:str', order: 2000, text: '原文' });
      }),
    ]);
    const [fn, str] = registry.prompt.sections();
    const call = { configurable: { thread_id: 't-1' } };
    const text = fn?.text;
    if (typeof text !== 'function') throw new Error('probe:fn 應該登記成函式');

    expect(text({ agent: { kind: 'root' }, call, tools: ['probe'] })).toBe('段');
    expect(text({ agent: { kind: 'subagent', id: 'r' }, call, tools: [] })).toBe('段');
    expect(text({ agent: undefined, call, tools: [] })).toBe('段');
    expect(seen).toStrictEqual([{ call, agent: 'root' }, { call, agent: 'subagent' }, { call }]);
    expect((seen[0] as { call: unknown }).call).toBe(call);
    expect(str?.text).toBe('原文');
  });
});

describe('ToolThread.round（2.14.0）', () => {
  const tool = (name: string): NexusTool => ({
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    rawParameters: true,
    execute: () => Promise.resolve({ ok: true, content: name }),
  });
  interface Cell {
    readonly name: string;
    readonly beforeAgent: (state: unknown, runtime: unknown) => Promise<unknown>;
    readonly wrapToolCall: (
      request: object,
      handler: (request: object) => unknown,
    ) => Promise<unknown>;
    readonly wrapModelCall: (
      request: { tools: readonly { name: string }[] },
      handler: (request: { tools: readonly { name: string }[] }) => unknown,
    ) => unknown;
  }
  const cells = (registry: PluginRegistry): { cell: Cell; rootOnly: boolean }[] =>
    registry.middleware.list().map(({ value }) => ({
      cell: value.middleware as unknown as Cell,
      rootOnly: value.build === undefined && value.rootOnly,
    }));
  const listed = ({ wrapModelCall }: Cell): string[] => {
    let names: string[] = [];
    void wrapModelCall({ tools: [{ name: 'own' }] }, ({ tools }) => {
      names = tools.map(({ name }) => name);
    });
    return names;
  };

  it('交回的工具留到下一輪開頭，擁有者是登記的那顆插件；回 undefined 沿用上一份；只給 root', async () => {
    const rounds: (ToolRound | undefined)[] = [
      { tools: [tool('late')], messages: [] },
      undefined,
      { tools: [], messages: [] },
    ];
    const { registry } = await loadPlugins([
      viaThread('b', (thread) => void thread.round!('probe', () => rounds.shift())),
    ]);
    const [{ cell, rootOnly }] = cells(registry) as [ReturnType<typeof cells>[number]];
    expect([cell.name, rootOnly]).toEqual(['probe', true]);
    expect(listed(cell)).toEqual(['own']);
    expect(registry.tools.ownerOf('late')).toBeUndefined();
    await cell.beforeAgent({}, {});
    expect(listed(cell)).toEqual(['own', 'late']);
    expect(registry.tools.ownerOf('late')).toBe('b');
    await cell.beforeAgent({}, {});
    expect(listed(cell)).toEqual(['own', 'late']);
    await cell.beforeAgent({}, {});
    expect(listed(cell)).toEqual(['own']);
  });

  it('沒有補上的：模型請求、工具呼叫原樣往內交，沒有訊息就不動狀態；補上的換上本體', async () => {
    const rounds = [
      { tools: [], messages: [] },
      { tools: [tool('late')], messages: [] },
    ];
    const { registry } = await loadPlugins([
      viaThread('b', (thread) => void thread.round!('probe', () => rounds.shift())),
    ]);
    const [{ cell }] = cells(registry) as [ReturnType<typeof cells>[number]];
    const own = { toolCall: { name: 'own', id: 'c', args: {} }, tool: { name: 'own' } };
    const through = (request: object) => cell.wrapToolCall(request, (inner) => inner);
    expect(await cell.beforeAgent({}, {})).toBeUndefined();
    const request = { tools: [{ name: 'own' }] };
    void cell.wrapModelCall(request, (inner) => void expect(inner).toBe(request));
    await cell.beforeAgent({}, {});
    expect(await through(own)).toBe(own);
    const late = { toolCall: { ...own.toolCall, name: 'late' }, tool: undefined };
    expect(await through(late)).toMatchObject({ tool: { name: 'late' } });
  });

  it('等的期間這一輪中止了：交回的不生效、不附訊息', async () => {
    const stop = new AbortController();
    const { registry } = await loadPlugins([
      viaThread(
        'b',
        (thread) =>
          void thread.round!('probe', ({ signal }) => {
            stop.abort();
            expect(signal.aborted).toBe(true);
            return { tools: [tool('late')], messages: [{ content: '講一聲' }] };
          }),
      ),
    ]);
    const [{ cell }] = cells(registry) as [ReturnType<typeof cells>[number]];
    expect(await cell.beforeAgent({}, { signal: stop.signal })).toBeUndefined();
    expect(listed(cell)).toEqual(['own']);
  });

  it('problemWith：登記過的、別的來源補上的、轉不成工具的都說得出原因；硬交就這一輪失敗', async () => {
    const seen: (string | undefined)[] = [];
    const { registry } = await loadPlugins([
      viaThread('a', (thread) => {
        thread.register(tool('own'));
        thread.round!('one', () => ({ tools: [tool('one')], messages: [] }));
        thread.round!('two', ({ problemWith }) => {
          const bad = { ...tool('bad'), timeoutMs: -1 };
          seen.push(...[tool('own'), tool('one'), bad, tool('two')].map(problemWith));
          return { tools: [tool('one')], messages: [] };
        });
        expect(() => thread.round!('two', () => undefined)).toThrow('已經登記過');
      }),
    ]);
    const [one, two] = cells(registry) as [
      ReturnType<typeof cells>[number],
      ReturnType<typeof cells>[number],
    ];
    await one.cell.beforeAgent({}, {});
    await expect(two.cell.beforeAgent({}, {})).rejects.toThrow('撞名');
    expect(seen.map((each) => each !== undefined)).toEqual([true, true, true, false]);
  });

  it('一份裡交了兩個同名的：這一輪失敗', async () => {
    const { registry } = await loadPlugins([
      viaThread(
        'a',
        (thread) =>
          void thread.round!('one', () => ({ tools: [tool('x'), tool('x')], messages: [] })),
      ),
    ]);
    const [{ cell }] = cells(registry) as [ReturnType<typeof cells>[number]];
    await expect(cell.beforeAgent({}, {})).rejects.toThrow('重複');
  });

  it('擁有者：註冊表裡的先算，補上的只補註冊表沒有的', async () => {
    const { registry } = await loadPlugins([
      plugin('claims', (r) => void r.tools.adding(() => ['own', 'late'])),
      viaThread('owns', (thread) => void thread.register(tool('own'))),
    ]);
    expect(registry.tools.ownerOf('own')).toBe('owns');
    expect(registry.tools.ownerOf('late')).toBe('claims');
    expect(registry.tools.ownerOf('none')).toBeUndefined();
  });

  it('登記了 round 的那一列掛不上：名字放掉，後面的列登記得了同名的', async () => {
    const failing = plugin('a', (registry) =>
      runThreadSources(
        registry,
        [
          { threadSource: (thread) => void thread.round!('one', () => undefined), services: [] },
          { threadSource: () => Promise.reject(new Error('掛不上')), services: [] },
        ],
        { id: 'a', module: {} },
      ).catch(() => undefined),
    );
    const { registry } = await loadPlugins([
      failing,
      viaThread('b', (thread) => void thread.round!('one', () => undefined)),
    ]);
    expect(cells(registry).map(({ cell }) => cell.name)).toEqual(['one']);
  });
});
