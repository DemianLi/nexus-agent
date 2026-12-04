import { defineHandle, defineManifestV2, definePluginV2 } from '@nexus/sdk/v2';
import type {
  ToolGateDecision,
  ToolGateListener,
  ToolGateRuleSet,
  ToolRegistry,
} from '@nexus/tools';
import { z } from 'zod';

export const TOOL_GATE_ID = 'tool-gate-probe';
export const TOOL_GATE_REASON = '探針閘門的理由';

export const configSchema = z.strictObject({
  answer: z.enum(['allow', 'ask', 'deny']).default('allow'),
  /** 閘門掛在行程級的 `tools.gate`，還是每條 thread 的 `thread.gate`。 */
  via: z.enum(['tools', 'thread']).default('tools'),
  /** 登記函式閘門（`gate`）還是規則閘門（`gateRules`）。規則閘門的 `answer: 'allow'` 是 `pass`。 */
  form: z.enum(['listener', 'rules']).default('listener'),
  /** listener 自己叫幾次 `next()`。 */
  nextCalls: z.number().int().nonnegative().default(0),
});

const tools = defineHandle<ToolRegistry>()('tools', '^2.5.0');

export const manifest = defineManifestV2({
  id: TOOL_GATE_ID,
  version: '0.1.0',
  owner: '平台團隊',
  provides: [],
  consumes: [tools],
  config: configSchema,
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
  contract: 'v2',
});

/** listener 被叫過的工具名。 */
export const gateCalls: string[] = [];
/** listener 自己叫 `next()` 拿到的決定種類。 */
export const gateNexts: string[] = [];

export const { apply } = definePluginV2({
  manifest,
  apply(handles, config) {
    const listener: ToolGateListener = async (exec, next) => {
      for (let call = 0; call < config.nextCalls; call += 1) gateNexts.push((await next()).kind);
      gateCalls.push(exec.name);
      const decision: ToolGateDecision =
        config.answer === 'allow'
          ? { kind: 'allow' }
          : { kind: config.answer, reason: TOOL_GATE_REASON };
      return decision;
    };
    const ruleSet: ToolGateRuleSet = {
      rules: [
        config.answer === 'allow'
          ? { match: { kind: 'any' }, decision: 'pass' }
          : { match: { kind: 'any' }, decision: config.answer, reason: [TOOL_GATE_REASON] },
      ],
    };
    if (config.via === 'tools') {
      if (config.form === 'rules') handles.tools.gateRules!(ruleSet);
      else handles.tools.gate!(listener);
    } else {
      handles.tools.threadSource!((thread) => {
        if (config.form === 'rules') thread.gateRules!(ruleSet);
        else thread.gate(listener);
      });
    }
  },
});
