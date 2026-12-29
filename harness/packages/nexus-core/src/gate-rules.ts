import type { ToolGateMatch, ToolGateRule, ToolGateRuleSet } from '@nexus/tools';

import type { PreToolDecision, PreToolListener, ToolExecution } from './approval.js';

/** 規則看得到的一次呼叫。 */
export type GateCall = Pick<ToolExecution, 'name'> & {
  /** 登記這個工具的插件名；沒有這個工具是 `undefined`。 */
  readonly owner: string | undefined;
};

const STRICTNESS: Readonly<Record<PreToolDecision['kind'], number>> = {
  allow: 0,
  ask: 1,
  deny: 2,
};

function matches(match: ToolGateMatch, call: GateCall): boolean {
  switch (match.kind) {
    case 'names':
      return match.names.includes(call.name);
    case 'prefix':
      return call.name.startsWith(match.prefix);
    case 'owner':
      return call.owner === match.owner;
    case 'any':
      return true;
  }
}

function reasonOf(rule: Exclude<ToolGateRule, { decision: 'pass' }>, call: GateCall): string {
  const prefixLength = rule.match.kind === 'prefix' ? rule.match.prefix.length : 0;
  return rule.reason
    .map((part) => {
      if (typeof part === 'string') return part;
      return part.slot === 'name' ? call.name : call.name.slice(prefixLength);
    })
    .join('');
}

/**
 * 一位規則閘門對這次呼叫的答案。
 *
 * @returns 第一條比到的規則的決定；沒比到或比到 `pass` 是 `undefined`（交給下一位）。
 */
export function judgeGateRules(
  rules: readonly ToolGateRule[],
  call: GateCall,
): Extract<PreToolDecision, { kind: 'ask' | 'deny' }> | undefined {
  const rule = rules.find((candidate) => matches(candidate.match, call));
  if (rule === undefined || rule.decision === 'pass') return undefined;
  return { kind: rule.decision, reason: reasonOf(rule, call) };
}

const MATCH_FIELDS: Readonly<Record<ToolGateMatch['kind'], (match: ToolGateMatch) => boolean>> = {
  names: (match) => 'names' in match && Array.isArray(match.names),
  prefix: (match) => 'prefix' in match && typeof match.prefix === 'string',
  owner: (match) => 'owner' in match && typeof match.owner === 'string',
  any: () => true,
};

function assertRule(rule: ToolGateRule): void {
  const match = rule.match as ToolGateMatch | undefined;
  if (!match || !Object.hasOwn(MATCH_FIELDS, match.kind) || !MATCH_FIELDS[match.kind](match)) {
    throw new TypeError(`閘門規則的比對不認得：${JSON.stringify(match)}`);
  }
  if (rule.decision === 'pass') return;
  if (rule.decision !== 'ask' && rule.decision !== 'deny') {
    throw new TypeError(`閘門規則的決定不認得：${JSON.stringify(rule)}`);
  }
  if (!Array.isArray(rule.reason)) {
    throw new TypeError(`閘門規則的理由要是陣列：${JSON.stringify(rule)}`);
  }
  for (const part of rule.reason) {
    if (typeof part === 'string') continue;
    if (part.slot === 'name') continue;
    if (part.slot === 'after-prefix' && match.kind === 'prefix') continue;
    throw new TypeError(`閘門規則的理由代不進去：${JSON.stringify(rule)}`);
  }
}

const RULE_SETS = new WeakMap<PreToolListener, () => ToolGateRuleSet>();

/** 這位 listener 背後此刻的規則；函式閘門沒有，回 `undefined`。 */
export function gateRuleSetOf(listener: PreToolListener): ToolGateRuleSet | undefined {
  return RULE_SETS.get(listener)?.();
}

/** 驗形狀並複製一份。 */
function checkedCopy(set: ToolGateRuleSet): ToolGateRuleSet {
  const copy = structuredClone(set);
  if (!Array.isArray(copy.rules)) {
    throw new TypeError(`閘門規則的 rules 要是陣列：${JSON.stringify(copy)}`);
  }
  for (const rule of copy.rules) assertRule(rule);
  return copy;
}

/**
 * 把一位規則閘門變成核准 waterfall 上的一位 listener，跟函式閘門排在同一條鏈上。
 *
 * @param set - 這一位的規則；在這裡驗形狀並複製一份。給函式的，在這裡與之後每一次判斷各叫一次、各驗一次。
 * @throws {TypeError} 規則的形狀不對。
 */
export function gateRulesListener(
  set: ToolGateRuleSet | (() => ToolGateRuleSet),
  ownerOf: (name: string) => string | undefined,
): PreToolListener {
  const first = checkedCopy(typeof set === 'function' ? set() : set);
  const now = typeof set === 'function' ? () => checkedCopy(set()) : () => first;
  const listener: PreToolListener = (exec, next) => {
    const { rules, tightenOnly } = now();
    const own = judgeGateRules(rules, { name: exec.name, owner: ownerOf(exec.name) });
    if (own === undefined) return next();
    if (tightenOnly !== true) return own;
    return next().then((later) => (STRICTNESS[own.kind] > STRICTNESS[later.kind] ? own : later));
  };
  RULE_SETS.set(listener, now);
  return listener;
}
