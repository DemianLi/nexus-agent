import { readFileSync } from 'node:fs';

import type { ToolGateRuleSet } from '@nexus/tools';
import { describe, expect, it } from 'vitest';

import { runApprovalGate, settleApproval } from './approval.js';
import type { ApprovalChannel } from './approval.js';
import { gateRuleSetOf, gateRulesListener } from './gate-rules.js';
import { TOOL_DENIED_BY_LISTENER } from './tool-events.js';

interface Vector {
  readonly name: string;
  readonly gates: readonly ToolGateRuleSet[];
  readonly channel: ApprovalChannel['kind'];
  readonly policy: 'ask' | 'never';
  readonly call: { readonly name: string; readonly owner?: string };
  readonly expect: Record<string, string>;
}

const { cases, invalid } = JSON.parse(
  readFileSync(
    new URL('../../../native/sandbox-spawner/approval-vectors.json', import.meta.url),
    'utf8',
  ),
) as { cases: Vector[]; invalid: { name: string; gate: ToolGateRuleSet }[] };

async function judge(vector: Vector): Promise<Record<string, string>> {
  const listeners = vector.gates.map((set) => ({
    value: gateRulesListener(set, () => vector.call.owner),
    origin: { name: 'vector', id: 'vector' } as never,
  }));
  const exec = { name: vector.call.name, args: {}, callId: 'c' };
  const settled = settleApproval(await runApprovalGate(listeners, exec), {
    exec,
    channel: { kind: vector.channel },
    humanUnavailable: () => false,
    policy: () => vector.policy,
  });
  switch (settled.kind) {
    case 'run':
      return { kind: 'run' };
    case 'ask':
      return { kind: 'ask', because: settled.because };
    case 'deny':
      return { kind: 'deny', code: TOOL_DENIED_BY_LISTENER, reason: settled.reason };
    case 'refuse':
      return { kind: 'refuse', code: settled.code, audit: settled.audit, because: settled.because };
  }
}

describe('共用向量', () => {
  it('讀得到向量', () => {
    expect(cases.length).toBeGreaterThanOrEqual(20);
    expect(invalid.length).toBeGreaterThanOrEqual(13);
  });

  it.each(cases)('$name', async (vector) => {
    expect(await judge(vector)).toEqual(vector.expect);
  });
});

describe('gateRulesListener', () => {
  const set = (): ToolGateRuleSet => ({
    rules: [{ match: { kind: 'names', names: ['x'] }, decision: 'ask', reason: ['r'] }],
  });
  const allow = () => Promise.resolve({ kind: 'allow' as const });
  const call = { name: 'x', args: {}, callId: undefined };

  it('登記時複製一份：之後改傳進來的規則不影響', async () => {
    const rules = set();
    const listener = gateRulesListener(rules, () => undefined);
    (rules.rules as unknown[]).length = 0;
    expect(await listener(call, allow)).toEqual({ kind: 'ask', reason: 'r' });
  });

  it('給函式的每次判斷讀一次，拿得回的也是此刻那一份；之後給了不認得的形狀就拋，不放行', async () => {
    let now = set();
    const listener = gateRulesListener(
      () => now,
      () => undefined,
    );
    expect(await listener(call, allow)).toEqual({ kind: 'ask', reason: 'r' });
    now = { rules: [] };
    expect(await listener(call, allow)).toEqual({ kind: 'allow' });
    expect(gateRuleSetOf(listener)).toEqual({ rules: [] });
    now = { rules: [{ match: { kind: 'any' }, decision: 'allow', reason: [] }] } as never;
    expect(() => listener(call, allow)).toThrow(TypeError);
  });

  it.each(invalid)('$name：登記時拋', ({ gate }) => {
    expect(() => gateRulesListener(gate, () => undefined)).toThrow(TypeError);
    expect(() =>
      gateRulesListener(
        () => gate,
        () => undefined,
      ),
    ).toThrow(TypeError);
  });

  it('缺 match 的訊息跟比對不認得同一句，不是讀屬性的原生錯誤', () => {
    const gate = invalid.find((each) => each.name === '缺 match')!.gate;
    expect(() => gateRulesListener(gate, () => undefined)).toThrow('閘門規則的比對不認得');
  });
});

describe('gateRuleSetOf', () => {
  it('規則閘門拿得回登記當下那一份，函式閘門沒有', () => {
    const set = { rules: [{ match: { kind: 'any' }, decision: 'pass' }] } satisfies ToolGateRuleSet;
    const listener = gateRulesListener(set, () => undefined);
    expect(gateRuleSetOf(listener)).toEqual(set);
    expect(gateRuleSetOf(listener)).not.toBe(set);
    expect(gateRuleSetOf((_exec, next) => next())).toBeUndefined();
  });
});
