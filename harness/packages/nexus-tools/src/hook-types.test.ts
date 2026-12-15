import type { HookOutput } from '@nexus/sdk';
import { describe, expect, expectTypeOf, it } from 'vitest';

import type {
  ToolExecuteOutcome,
  ToolGateMatch,
  ToolGateReasonPart,
  ToolGateRule,
  ToolGateRuleSet,
} from './index.js';

type FromHooks = HookOutput<'tools:gateRules'>;

describe('閘門規則型別由 HOOKS 推導', () => {
  it('HOOKS 推導的輸出放得進公開型別，公開型別的各層跟輸出一一對上', () => {
    expectTypeOf<FromHooks>().toExtend<ToolGateRuleSet>();
    expectTypeOf<ToolGateRuleSet['rules'][number]>().toEqualTypeOf<ToolGateRule>();
    expectTypeOf<ToolGateRule['match']>().toEqualTypeOf<ToolGateMatch>();
    expectTypeOf<
      Extract<ToolGateRule, { decision: 'ask' | 'deny' }>['reason'][number]
    >().toEqualTypeOf<ToolGateReasonPart>();
    expectTypeOf<ToolGateMatch['kind']>().toEqualTypeOf<
      FromHooks['rules'][number]['match']['kind']
    >();
    expectTypeOf<ToolGateRule['decision']>().toEqualTypeOf<
      FromHooks['rules'][number]['decision']
    >();
    expectTypeOf<ToolGateRuleSet['tightenOnly']>().toEqualTypeOf<FromHooks['tightenOnly']>();
    expect(true).toBe(true);
  });

  it('公開型別唯讀', () => {
    const set: ToolGateRuleSet = {
      rules: [{ match: { kind: 'names', names: ['a'] }, decision: 'pass' }],
    };
    // @ts-expect-error 規則清單是唯讀的
    set.rules.push({ match: { kind: 'any' }, decision: 'pass' });
    expectTypeOf<ToolGateMatch & { kind: 'names' }>()
      .toHaveProperty('names')
      .toEqualTypeOf<readonly string[]>();
  });

  it('thread:tools/execute 的輸出是不透明的 brand，物件字面造不出來', () => {
    expectTypeOf<HookOutput<'thread:tools/execute'>>().toEqualTypeOf<ToolExecuteOutcome>();
    // @ts-expect-error 造不出 ToolExecuteOutcome
    const forged: ToolExecuteOutcome = {};
    expect(forged).toBeDefined();
  });
});
