/**
 * 規則閘門的判斷。向量檔 `harness/native/sandbox-spawner/approval-vectors.json` 是 TS 與 Rust 共用的一份。
 */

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

const { cases } = JSON.parse(
  readFileSync(
    new URL('../../../native/sandbox-spawner/approval-vectors.json', import.meta.url),
    'utf8',
  ),
) as { cases: Vector[] };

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

  it('認得出哪一位是規則閘門', () => {
    expect(gateRuleSetOf(gateRulesListener(set(), () => undefined))).toEqual(set());
    expect(gateRuleSetOf((_exec, next) => next())).toBeUndefined();
  });

  it.each([
    ['決定是 allow', { match: { kind: 'any' }, decision: 'allow', reason: [] }],
    ['比對不認得', { match: { kind: 'regex', source: 'x' }, decision: 'pass' }],
    ['比對缺欄位', { match: { kind: 'prefix' }, decision: 'pass' }],
    [
      'after-prefix 配的不是 prefix',
      { match: { kind: 'any' }, decision: 'ask', reason: [{ slot: 'after-prefix' }] },
    ],
  ])('%s：登記時拋', (_label, rule) => {
    expect(() => gateRulesListener({ rules: [rule] } as never, () => undefined)).toThrow(TypeError);
  });
});
