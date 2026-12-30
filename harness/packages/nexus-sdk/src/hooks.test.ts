import { describe, expect, it } from 'vitest';

import { v2WidgetManifest } from './fixtures/v2-widget-plugin.js';
import { widgetManifest } from './fixtures/registry.js';
import { HOOKS, HOOK_RESTRICTS, NO_VALUE, defineHooks, restrictsTools } from './hooks.js';
import type { HookName } from './hooks.js';
import { ManifestError, validateManifest } from './manifest.js';

const signal = new AbortController().signal;
const fn = () => undefined;
const call = { name: 'probe', callId: 'c1', args: {}, extra: 1 };
const payload = { step: 0, signal, extra: 1 };
const gateExec = { name: 'probe', args: { a: 1 }, extra: 1 };
const match = { kind: 'any' };

interface Cases {
  readonly accept: readonly unknown[];
  readonly reject: readonly unknown[];
}

const toolCallRejects = [
  [{ callId: 'c1' }, fn],
  [{ name: 'probe' }, fn],
  [{ ...call, thread: 1 }, fn],
];
const toolNext: Cases = {
  accept: [
    [call, fn],
    [{ ...call, thread: 't' }, fn],
  ],
  reject: [...toolCallRejects, [call, 'next']],
};
const toolNotice: Cases = {
  accept: [[call, { isError: false, extra: 1 }]],
  reject: [
    [{ name: 'probe' }, { isError: false }],
    [call, { isError: 'no' }],
  ],
};
const step: Cases = {
  accept: [[payload], [{ ...payload, threadId: 't' }]],
  reject: [
    [{ signal }],
    [{ step: -1, signal }],
    [{ step: 1.5, signal }],
    [{ step: 0 }],
    [{ step: 0, signal: {} }],
    [{ ...payload, threadId: 1 }],
  ],
};
const noValue: Cases = { accept: [undefined], reject: [null, '', 0] };
const gateInput: Cases = {
  accept: [
    [gateExec, fn],
    [{ ...gateExec, callId: 'c1' }, fn],
  ],
  reject: [
    [{ args: {} }, fn],
    [{ name: 'probe', args: 'x' }, fn],
    [{ ...gateExec, callId: 1 }, fn],
    [gateExec, 'next'],
  ],
};
const gateOutput: Cases = {
  accept: [
    { kind: 'allow' },
    { kind: 'deny', reason: 'r' },
    { kind: 'ask' },
    { kind: 'ask', reason: 'r' },
  ],
  reject: [
    { kind: 'pass' },
    { kind: 'allow', extra: 1 },
    { kind: 'deny' },
    { kind: 'deny', reason: 'r', extra: 1 },
    { kind: 'ask', reason: 1 },
    { kind: 'ask', extra: 1 },
  ],
};

const CASES: Record<HookName, { readonly input: Cases; readonly output: Cases }> = {
  'agentLoop/preStep': {
    input: {
      accept: [
        [[{}], { configurable: {} }],
        [[], { configurable: 1, signal, contextWindow: 8, extra: 1 }],
      ],
      reject: [
        ['x', {}],
        [[null], {}],
        [[[]], {}],
        [['x'], {}],
        [[], 'x'],
        [[], { signal: {} }],
        [[], { contextWindow: 0 }],
        [[], { contextWindow: 1.5 }],
      ],
    },
    output: {
      accept: [
        undefined,
        [],
        [{ content: 'a' }],
        [{ content: 'a', additionalKwargs: { k: 1 }, source: { kind: 'plugin', plugin: 'p' } }],
        [{ content: 'a', source: { kind: 'plugin', plugin: 'p', form: 'instructions' } }],
        [{ content: 'a', source: { kind: 'skill-invocation', name: 's', form: 'instructions' } }],
      ],
      reject: [
        'a',
        [{ content: 42 }],
        [{ content: 'a', extra: 1 }],
        [{ content: 'a', additionalKwargs: 'x' }],
        [{ content: 'a', source: { kind: 'other' } }],
        [{ content: 'a', source: { kind: 'plugin' } }],
        [{ content: 'a', source: { kind: 'plugin', plugin: 'p', form: 'x' } }],
        [{ content: 'a', source: { kind: 'plugin', plugin: 'p', extra: 1 } }],
        [{ content: 'a', source: { kind: 'skill-invocation', name: '', form: 'instructions' } }],
        [{ content: 'a', source: { kind: 'skill-invocation', name: 's' } }],
        [
          {
            content: 'a',
            source: { kind: 'skill-invocation', name: 's', form: 'instructions', extra: 1 },
          },
        ],
      ],
    },
  },
  'thread:agent/pre-step': { input: step, output: noValue },
  'thread:tools/execute': {
    input: toolNext,
    // 不透明值：schema 不驗形狀，只驗「交回的是 next() 的那一個」由一致性套件做。
    output: { accept: [{}, undefined], reject: [] },
  },
  'thread:section': {
    input: { accept: [[{ call: {}, extra: 1 }]], reject: [['x'], []] },
    output: { accept: ['', 'a'], reject: [1, undefined] },
  },
  'thread:round': {
    input: {
      accept: [[{ signal: new AbortController().signal, problemWith: () => undefined }]],
      reject: [[{ problemWith: () => undefined }], [{ signal: new AbortController().signal }], []],
    },
    output: {
      accept: [
        undefined,
        { tools: [], messages: [] },
        { tools: [{}], messages: [{ content: 'a', additionalKwargs: { k: 1 } }] },
      ],
      reject: [
        { tools: [] },
        { tools: [], messages: ['a'] },
        { tools: [], messages: [], extra: 1 },
      ],
    },
  },
  'thread:admit': {
    input: { accept: [['probe']], reject: [[1], []] },
    output: { accept: [true, false], reject: ['yes', undefined] },
  },
  'tools:onResult': { input: toolNotice, output: noValue },
  'tools:gate': { input: gateInput, output: gateOutput },
  'thread:gate': { input: gateInput, output: gateOutput },
  'tools:gateRules': {
    input: { accept: [[]], reject: [[1]] },
    output: {
      accept: [
        { rules: [] },
        { rules: [], tightenOnly: true },
        { rules: [{ match: { kind: 'names', names: ['a'] }, decision: 'pass' }] },
        { rules: [{ match: { kind: 'prefix', prefix: 'a' }, decision: 'ask', reason: ['r'] }] },
        {
          rules: [
            {
              match: { kind: 'owner', owner: 'a' },
              decision: 'deny',
              reason: [{ slot: 'name' }, { slot: 'after-prefix' }],
            },
          ],
        },
        { rules: [{ match, decision: 'pass' }] },
      ],
      reject: [
        {},
        { rules: [], extra: 1 },
        { rules: [], tightenOnly: 'yes' },
        { rules: [{ match: { kind: 'regex' }, decision: 'pass' }] },
        { rules: [{ match: { kind: 'names', names: [1] }, decision: 'pass' }] },
        { rules: [{ match: { kind: 'names', names: [], extra: 1 }, decision: 'pass' }] },
        { rules: [{ match: { kind: 'prefix', prefix: 1 }, decision: 'pass' }] },
        { rules: [{ match: { kind: 'prefix', prefix: 'a', extra: 1 }, decision: 'pass' }] },
        { rules: [{ match: { kind: 'owner' }, decision: 'pass' }] },
        { rules: [{ match: { kind: 'owner', owner: 'a', extra: 1 }, decision: 'pass' }] },
        { rules: [{ match: { kind: 'any', extra: 1 }, decision: 'pass' }] },
        { rules: [{ match, decision: 'pass', reason: [] }] },
        { rules: [{ match, decision: 'ask' }] },
        { rules: [{ match, decision: 'block', reason: [] }] },
        { rules: [{ match, decision: 'deny', reason: [1] }] },
        { rules: [{ match, decision: 'deny', reason: [{ slot: 'x' }] }] },
        { rules: [{ match, decision: 'deny', reason: [{ slot: 'name', extra: 1 }] }] },
        { rules: [{ match, decision: 'deny', reason: [], extra: 1 }] },
      ],
    },
  },
  'tools/pre-execute': {
    input: toolNext,
    output: {
      accept: [{ kind: 'allow' }, { kind: 'deny', reason: 'r' }, denyWithError()],
      reject: [
        { kind: 'ask' },
        { kind: 'allow', extra: 1 },
        { kind: 'deny' },
        { kind: 'deny', reason: 'r', error: 'x' },
        { kind: 'deny', reason: 'r', extra: 1 },
      ],
    },
  },
  'tools/execute': {
    input: toolNext,
    output: {
      accept: [
        { kind: 'message', isError: false, extra: 1 },
        { kind: 'command', isError: true },
      ],
      reject: [{ kind: 'other', isError: false }, { kind: 'message' }],
    },
  },
  'tools/result': { input: toolNotice, output: noValue },
  'agent/turn-stopping': { input: step, output: noValue },
};

function denyWithError() {
  return { kind: 'deny', reason: 'r', error: { code: 'x' } };
}

function check(name: HookName): void {
  for (const side of ['input', 'output'] as const) {
    const { accept, reject } = CASES[name][side];
    for (const value of accept) {
      expect(HOOKS[name][side].safeParse(value).success, `${side} 收 ${String(value)}`).toBe(true);
    }
    reject.forEach((value, index) => {
      expect(HOOKS[name][side].safeParse(value).success, `${side} 擋第 ${index} 例`).toBe(false);
    });
  }
}

describe('HOOKS：每一份 schema 收合的、擋不合的', () => {
  it('每個鍵都有合例與不合例', () => {
    expect(Object.keys(CASES).sort()).toEqual(Object.keys(HOOKS).sort());
  });
  it('HOOKS agentLoop/preStep', () => check('agentLoop/preStep'));
  it('HOOKS thread:agent/pre-step', () => check('thread:agent/pre-step'));
  it('HOOKS thread:tools/execute', () => check('thread:tools/execute'));
  it('HOOKS thread:section', () => check('thread:section'));
  it('HOOKS thread:round', () => check('thread:round'));
  it('HOOKS thread:admit', () => check('thread:admit'));
  it('HOOKS tools:onResult', () => check('tools:onResult'));
  it('HOOKS tools:gate', () => check('tools:gate'));
  it('HOOKS thread:gate', () => check('thread:gate'));
  it('HOOKS tools:gateRules', () => check('tools:gateRules'));
  it('HOOKS tools/pre-execute', () => check('tools/pre-execute'));
  it('HOOKS tools/execute', () => check('tools/execute'));
  it('HOOKS tools/result', () => check('tools/result'));
  it('HOOKS agent/turn-stopping', () => check('agent/turn-stopping'));

  it('NO_VALUE 只收 undefined', () => {
    expect(NO_VALUE.safeParse(undefined).success).toBe(true);
    expect(NO_VALUE.safeParse(null).success).toBe(false);
  });

  it('defineHooks 交的正是點名的那幾個鍵、HOOKS 的同一個物件', () => {
    const hooks = defineHooks('tools:gate', 'thread:section');
    expect(Object.keys(hooks)).toEqual(['tools:gate', 'thread:section']);
    expect(hooks['tools:gate']).toBe(HOOKS['tools:gate']);
    expect(hooks['thread:section']).toBe(HOOKS['thread:section']);
  });
});

function rejected(raw: unknown): readonly string[] {
  try {
    validateManifest(raw, 'row-1');
  } catch (error) {
    if (error instanceof ManifestError) return error.invalid.map((one) => one.field);
    throw error;
  }
  return [];
}

describe('manifest 的 hooks', () => {
  const base = v2WidgetManifest;
  const contract = HOOKS['tools:gate'];
  const withHooks = (hooks: unknown) => ({ ...base, hooks });

  it('v2 寫 hooks 收下', () => {
    expect(rejected(withHooks({ 'tools:gate': contract }))).toEqual([]);
  });

  it('不是 v2 寫 hooks 被拒：沒寫 contract 與寫 v1-cordis', () => {
    const plain = { ...widgetManifest(), hooks: { 'tools:gate': contract } };
    expect(rejected(plain)).toEqual(['hooks']);
    expect(rejected({ ...plain, contract: 'v1-cordis' })).toEqual(['hooks']);
    expect(rejected(widgetManifest())).toEqual([]);
  });

  it('input、output 要是 zod schema', () => {
    for (const bad of [{}, null, undefined, 'x']) {
      expect(rejected(withHooks({ a: { input: bad, output: contract.output } }))).not.toEqual([]);
      expect(rejected(withHooks({ a: { input: contract.input, output: bad } }))).not.toEqual([]);
    }
  });

  it('每一項只能有 input、output 兩個鍵', () => {
    expect(rejected(withHooks({ a: { ...contract, extra: 1 } }))).not.toEqual([]);
  });

  it('接法的名字不能是空字串', () => {
    expect(rejected(withHooks({ '': contract }))).not.toEqual([]);
  });

  it('hooks 要是物件', () => {
    expect(rejected(withHooks('x'))).not.toEqual([]);
  });

  it('回傳的 hooks 是宣告的同一個物件', () => {
    const hooks = { 'tools:gate': contract };
    const result = validateManifest(withHooks(hooks), 'row-1');
    expect(result.hooks).toBe(hooks);
    expect(result.hooks?.['tools:gate']).toBe(contract);
  });

  it('沒寫 hooks 時結果裡沒有這個鍵', () => {
    expect('hooks' in validateManifest(base, 'row-1')).toBe(false);
  });
});

describe('接法分類', () => {
  it('每種接法都分過類：多一種沒分就紅', () => {
    expect(Object.keys(HOOK_RESTRICTS).sort()).toEqual(Object.keys(HOOKS).sort());
  });
});

it('只補工具與訊息的接法不算攔得住工具：那一列裝不上時對話照開', () => {
  expect(HOOK_RESTRICTS['thread:round']).toBe(false);
  expect(restrictsTools({ hooks: { 'thread:round': HOOKS['thread:round'] } })).toBe(false);
  expect(restrictsTools({ hooks: { 'thread:admit': HOOKS['thread:admit'] } })).toBe(true);
});
