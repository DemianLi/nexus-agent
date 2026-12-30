import { HOOKS, defineHooks } from '@nexus/sdk';
import type { HookName, Manifest } from '@nexus/sdk';
import { describe, expect, it } from 'vitest';

import { recordHooks } from './kernel-conformance-hooks.js';
import type { HookFixtures } from './kernel-conformance-hooks.js';

type Fn = (...args: unknown[]) => unknown;

interface Tools {
  onResult(listener: Fn): unknown;
  gate(listener: Fn): unknown;
  gateRules(rules: unknown): unknown;
  threadSource(source: (thread: Thread) => unknown): unknown;
}

interface Thread {
  readonly services: { get(name: string): unknown };
  gate(listener: Fn): unknown;
  gateRules(rules: unknown): unknown;
  admit(admission: { admits: Fn }): unknown;
  section(section: { text: unknown }): unknown;
  on(event: string, listener: Fn): unknown;
  join(participant: Fn): unknown;
  onDispose(dispose: () => unknown): unknown;
}

interface Handles {
  readonly agentLoop: { preStep(name: string, listener: Fn): unknown };
  readonly events: { on(name: string, listener: Fn): unknown };
  readonly tools: Tools;
}

const noop = (): void => undefined;

function setup() {
  const originals: string[] = [];
  const record =
    (name: string): Fn =>
    () => {
      originals.push(name);
    };
  const recorder = recordHooks({
    agentLoop: () => ({ preStep: record('preStep') }) as never,
    events: () => ({ on: record('on') }) as never,
    tools: () =>
      ({
        onResult: record('onResult'),
        gate: record('gate'),
        gateRules: record('gateRules'),
        threadSource: record('threadSource'),
      }) as never,
  });
  const handles = Object.fromEntries(
    Object.entries(recorder.handles).map(([token, factory]) => [token, factory({} as never)]),
  ) as unknown as Handles;
  return { recorder, handles, originals };
}

const declaring = (...names: HookName[]): Manifest =>
  ({ hooks: defineHooks(...names) }) as unknown as Manifest;
const nothing = {} as Manifest;

async function problems(
  plug: (handles: Handles) => void,
  manifest: Manifest,
  fixtures: HookFixtures = {},
): Promise<string[]> {
  const { recorder, handles } = setup();
  plug(handles);
  return recorder.verify(manifest, fixtures);
}

const signal = new AbortController().signal;
const call = { name: 'probe', callId: 'c1', args: {} };
const next = () => undefined;
const callNext = (_exec: unknown, nextOutcome: unknown): unknown =>
  (nextOutcome as () => unknown)();
const outcomeNext = async () => ({});
const gateArgs = [{ name: 'probe', args: {} }, next];
const stepArgs = [[], { configurable: {} }];
const payload = { step: 0, signal };
const injected = [{ content: '注入' }];
const rules = { rules: [{ match: { kind: 'any' }, decision: 'pass' }] };

const preStep =
  (listener: Fn) =>
  (handles: Handles): void => {
    handles.agentLoop.preStep('probe', listener);
  };
const thread =
  (use: (thread: Thread) => void) =>
  (handles: Handles): void => {
    handles.tools.threadSource(use);
  };

const everySurface = (handles: Handles): void => {
  handles.agentLoop.preStep('probe', () => injected);
  handles.events.on('agent/turn-stopping', noop);
  handles.tools.onResult(noop);
  handles.tools.gate(() => ({ kind: 'allow' }));
  handles.tools.gateRules(rules);
  handles.tools.threadSource((one) => {
    one.gate(() => ({ kind: 'allow' }));
    one.gateRules(rules);
    one.admit({ admits: () => true });
    one.section({ text: () => '段落' });
    one.on('agent/pre-step', noop);
    one.on('tools/execute', callNext);
  });
};

describe('recordHooks：每一個接法都攔得到', () => {
  it('沒宣告的每一個接法都指名', async () => {
    expect(await problems(everySurface, nothing)).toEqual([
      '接了 manifest.hooks 沒宣告的 agentLoop/preStep',
      '接了 manifest.hooks 沒宣告的 agent/turn-stopping',
      '接了 manifest.hooks 沒宣告的 tools:onResult',
      '接了 manifest.hooks 沒宣告的 tools:gate',
      '接了 manifest.hooks 沒宣告的 tools:gateRules',
      '接了 manifest.hooks 沒宣告的 thread:gate',
      '接了 manifest.hooks 沒宣告的 tools:gateRules',
      '接了 manifest.hooks 沒宣告的 thread:admit',
      '接了 manifest.hooks 沒宣告的 thread:section',
      '接了 manifest.hooks 沒宣告的 thread:agent/pre-step',
      '接了 manifest.hooks 沒宣告的 thread:tools/execute',
    ]);
  });

  it('每一個接法都宣告、有樣本時全過', async () => {
    const manifest = declaring(
      'agentLoop/preStep',
      'agent/turn-stopping',
      'tools:onResult',
      'tools:gate',
      'tools:gateRules',
      'thread:gate',
      'thread:admit',
      'thread:section',
      'thread:agent/pre-step',
      'thread:tools/execute',
    );
    const samples = {
      'agentLoop/preStep': [stepArgs],
      'agent/turn-stopping': [[payload]],
      'tools:onResult': [[call, { isError: false }]],
      'tools:gate': [gateArgs],
      'thread:gate': [gateArgs],
      'thread:admit': [['probe']],
      'thread:section': [[{ call: {} }]],
      'thread:agent/pre-step': [[payload]],
      'thread:tools/execute': [[call, outcomeNext]],
    };
    expect(await problems(everySurface, manifest, { samples })).toEqual([]);
  });

  it('thread:tools/execute：交回別的物件不合，交回 next() 的那一個才合', async () => {
    const manifest = declaring('thread:tools/execute');
    const samples = { 'thread:tools/execute': [[call, outcomeNext]] };
    const swapped = thread((one) => one.on('tools/execute', () => ({})));
    const passed = thread((one) => one.on('tools/execute', callNext));
    expect(await problems(swapped, manifest, { samples })).toEqual([
      'thread:tools/execute 交回的不是 next() 交出去的那一個',
    ]);
    expect(await problems(passed, manifest, { samples })).toEqual([]);
  });

  it('thread:tools/execute：每個樣本各驗各的，第二個樣本交回第一次的結果不合', async () => {
    const manifest = declaring('thread:tools/execute');
    const samples = {
      'thread:tools/execute': [
        [call, outcomeNext],
        [call, outcomeNext],
      ],
    };
    let first: unknown;
    const replay = thread((one) =>
      one.on('tools/execute', async (_exec: unknown, nextOutcome: unknown) => {
        first ??= await (nextOutcome as () => Promise<unknown>)();
        return first;
      }),
    );
    expect(await problems(replay, manifest, { samples })).toEqual([
      'thread:tools/execute 交回的不是 next() 交出去的那一個',
    ]);
  });

  it('攔下之後 handle 原本的方法照叫', () => {
    const { handles, originals } = setup();
    handles.agentLoop.preStep('probe', noop);
    handles.events.on('x', noop);
    handles.tools.gate(noop);
    expect(originals).toEqual(['preStep', 'on', 'gate']);
  });

  it('handle 沒有的方法不補上', () => {
    const recorder = recordHooks({ tools: () => ({ gate: noop }) as never });
    const tools = recorder.handles['tools']!({} as never) as object;
    expect(Object.keys(tools)).toEqual(['gate']);
  });

  it('不是這幾個 token 的 handle 工廠原樣交出', () => {
    const factory = () => ({ register: noop }) as never;
    expect(recordHooks({ commands: factory }).handles['commands']).toBe(factory);
  });

  it('字串的提示詞段登記時就驗：空字串沒量到值，有字就過', async () => {
    const manifest = declaring('thread:section');
    const section = (text: string) => thread((one) => one.section({ text }));
    expect(await problems(section(''), manifest)).toEqual([
      '宣告了 thread:section 卻沒量到值：要有樣本讓回呼交出值',
    ]);
    expect(await problems(section('段落'), manifest)).toEqual([]);
  });

  it('thread.services 拿 fixtures 給的服務，沒給是 undefined', async () => {
    const got: unknown[] = [];
    const use = thread((one) => got.push(one.services.get('fs')));
    await problems(use, nothing, { threadServices: { fs: 'FS' } });
    await problems(use, nothing);
    expect(got).toEqual(['FS', undefined]);
  });

  it('thread.join 的參與者：給了 threadSubject 才叫', async () => {
    const got: unknown[] = [];
    const use = thread((one) => one.join((subject) => got.push(subject)));
    await problems(use, nothing);
    expect(got).toEqual([]);
    await problems(use, nothing, { threadSubject: 'S' });
    expect(got).toEqual(['S']);
  });

  it('來源交的 onDispose 驗完後倒序執行', async () => {
    const order: string[] = [];
    const use = thread((one) => {
      one.onDispose(() => order.push('先'));
      one.onDispose(() => order.push('後'));
    });
    await problems(use, nothing);
    expect(order).toEqual(['後', '先']);
  });
});

describe('hooks-schema 的判斷', () => {
  const manifest = declaring('agentLoop/preStep');
  const samples = { 'agentLoop/preStep': [stepArgs] };

  it('宣告的 schema 不是 HOOKS 那一份', async () => {
    const copy = {
      hooks: { 'agentLoop/preStep': { ...HOOKS['agentLoop/preStep'] } },
    } as unknown as Manifest;
    expect(
      await problems(
        preStep(() => injected),
        copy,
        { samples },
      ),
    ).toEqual(['manifest.hooks 的 agentLoop/preStep 不是 @nexus/sdk 的 HOOKS 那一份']);
  });

  it('訂閱的事件沒在 hooks 宣告', async () => {
    const subscribed = { subscribes: ['tools/result'] } as unknown as Manifest;
    expect(await problems(noop, subscribed)).toEqual([
      '訂閱的事件 tools/result 沒在 manifest.hooks 宣告',
    ]);
  });

  it('訂閱的事件有宣告、有接、有樣本就過', async () => {
    const subscribed = {
      ...declaring('tools/result'),
      subscribes: ['tools/result'],
    } as Manifest;
    expect(
      await problems((handles) => handles.events.on('tools/result', noop), subscribed, {
        samples: { 'tools/result': [[call, { isError: false }]] },
      }),
    ).toEqual([]);
  });

  it('逐條 thread 的來源拋 Error 或別的值', async () => {
    const throwing = (error: unknown) =>
      thread(() => {
        throw error;
      });
    expect(await problems(throwing(new Error('壞了')), nothing)).toEqual([
      '逐條 thread 的來源拋錯：壞了',
    ]);
    expect(await problems(throwing('字串'), nothing)).toEqual(['逐條 thread 的來源拋錯：字串']);
  });

  it('交出的值不合輸出 schema 只報這一條', async () => {
    const found = await problems(
      preStep(() => [{ content: 42 }]),
      manifest,
      { samples },
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^agentLoop\/preStep 交出的值不合輸出 schema：/);
  });

  it('登記時就交的值不合輸出 schema', async () => {
    const bad = { rules: [{ match: { kind: 'any' }, decision: 'block' }] };
    const found = await problems(
      (handles) => handles.tools.gateRules(bad),
      declaring('tools:gateRules'),
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^tools:gateRules 交出的值不合輸出 schema：/);
    // 逐條 thread 的那一格也收函式：驗它交出的那一份。
    const live = (set: unknown) =>
      problems(
        thread((one) => void one.gateRules(() => set)),
        declaring('tools:gateRules'),
      );
    expect(await live(bad)).toEqual(found);
    expect(await live(rules)).toEqual([]);
  });

  it('非同步回呼的值等 await 之後才驗', async () => {
    expect(
      await problems(
        preStep(async () => injected),
        manifest,
        { samples },
      ),
    ).toEqual([]);
  });

  it('樣本不合輸入 schema 只報這一條，而且不叫回呼', async () => {
    let called = 0;
    const found = await problems(
      preStep(() => (called += 1)),
      manifest,
      { samples: { 'agentLoop/preStep': [['不是清單', {}]] } },
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/^agentLoop\/preStep 的樣本不合輸入 schema：/);
    expect(called).toBe(0);
  });

  it('回呼拋錯只報這一條', async () => {
    const throwing = preStep(() => {
      throw new Error('炸了');
    });
    expect(await problems(throwing, manifest, { samples })).toEqual([
      'agentLoop/preStep 的回呼拋錯：炸了',
    ]);
  });

  it('宣告了卻沒接', async () => {
    expect(await problems(noop, manifest, { samples })).toEqual([
      '宣告了 agentLoop/preStep 卻沒有接',
    ]);
  });

  it('宣告了、接了，沒給樣本就是沒量到值', async () => {
    expect(
      await problems(
        preStep(() => injected),
        manifest,
      ),
    ).toEqual(['宣告了 agentLoop/preStep 卻沒量到值：要有樣本讓回呼交出值']);
  });

  it('回呼只回 undefined 或空陣列是沒量到值', async () => {
    const unmeasured = ['宣告了 agentLoop/preStep 卻沒量到值：要有樣本讓回呼交出值'];
    expect(
      await problems(
        preStep(() => undefined),
        manifest,
        { samples },
      ),
    ).toEqual(unmeasured);
    expect(
      await problems(
        preStep(() => []),
        manifest,
        { samples },
      ),
    ).toEqual(unmeasured);
  });

  it('不交值的接法回 undefined 就算量到', async () => {
    expect(
      await problems((handles) => handles.tools.onResult(noop), declaring('tools:onResult'), {
        samples: { 'tools:onResult': [[call, { isError: false }]] },
      }),
    ).toEqual([]);
  });
});
