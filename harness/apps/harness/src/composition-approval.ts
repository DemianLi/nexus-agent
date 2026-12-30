/**
 * 組合模式的核准判斷：閘門鏈交給組合行程，每次呼叫經橋問它（`host/src/composition/approval_port.rs`
 * 的 `approval_gates`／`approval_judge`）。
 *
 * @module
 */

import {
  APPROVAL_NO_CHANNEL,
  APPROVAL_POLICY_NEVER,
  gateRuleSetOf,
  localApprovalJudge,
  type ApprovalJudgeFactory,
  type ApprovalSettlement,
} from '@nexus/core';
import type { Json } from '@nexus/host-bridge';

import type { SessionLogLink } from './composition-session-store.js';

export const APPROVAL_GATES_METHOD = 'approval_gates';
export const APPROVAL_JUDGE_METHOD = 'approval_judge';
/** 核准那條同時在飛的呼叫上限：跟會話日誌的加起來要留名額給 `report`、`tree`（它們滿了不重試）。 */
export const APPROVAL_CALLS_IN_FLIGHT = 8;

const REFUSALS = {
  'channel-never': { code: APPROVAL_POLICY_NEVER, audit: 'rejected' },
  'no-channel': { code: APPROVAL_NO_CHANNEL, audit: 'unavailable' },
  'policy-never': { code: APPROVAL_POLICY_NEVER, audit: 'rejected' },
} as const;

export function settlementOf(reply: Json): ApprovalSettlement {
  const fields =
    typeof reply === 'object' && reply !== null && !Array.isArray(reply)
      ? (reply as { readonly [key: string]: Json })
      : {};
  const { kind, because, reason, cause } = fields;
  if (kind === 'run') return { kind };
  if (kind === 'ask' && typeof because === 'string') return { kind, because };
  if (kind === 'deny' && typeof reason === 'string') return { kind, reason };
  if (
    kind === 'refuse' &&
    typeof because === 'string' &&
    (cause === 'channel-never' || cause === 'no-channel' || cause === 'policy-never')
  ) {
    return { kind, because, cause, ...REFUSALS[cause] };
  }
  throw new Error(`看不懂的判斷回覆 ${JSON.stringify(reply)}`);
}

/** 判不出來時判斷器拋錯，呼叫方不得放行；它自己不退回在這個行程判。 */
export function createCompositionApprovalJudge(
  link: SessionLogLink,
  warn: (line: string) => void,
): ApprovalJudgeFactory {
  const chains = new Map<string, { readonly chain: number; readonly sent: Promise<unknown> }>();
  let next = 0;
  let warned = false;

  const call = async (method: string, payload: Json): Promise<Json> =>
    (await link.send(method, payload)).reply;

  const chainOf = async (gates: string): Promise<number> => {
    let held = chains.get(gates);
    if (held === undefined) {
      next += 1;
      const chain = next;
      held = {
        chain,
        sent: call(APPROVAL_GATES_METHOD, { chain, gates: JSON.parse(gates) as Json }),
      };
      chains.set(gates, held);
    }
    try {
      await held.sent;
    } catch (error) {
      chains.delete(gates);
      throw error;
    }
    return held.chain;
  };

  /** 組合行程只留有限幾條鏈：問失敗就換新號重送一次。 */
  const askResendingChain = (gates: string, ask: () => Promise<Json>): Promise<Json> =>
    ask().catch(() => {
      chains.delete(gates);
      return ask();
    });

  return (listeners, ownerOf) => {
    if (listeners.length === 0) return localApprovalJudge(listeners);
    // 規則可能隨補上的工具變：每次呼叫讀一次，內容換了就是另一條鏈。
    const rulesNow = () => listeners.map((entry) => gateRuleSetOf(entry.value));
    if (rulesNow().includes(undefined)) {
      if (!warned) {
        warned = true;
        warn('[核准] 有函式閘門，這條鏈在葉子判，不問組合行程');
      }
      return localApprovalJudge(listeners);
    }
    return async (exec, around) => {
      const channel = around.channel.kind;
      const humanUnavailable = channel === 'human' && around.humanUnavailable();
      const policy = channel === 'human' && !humanUnavailable ? around.policy() : 'ask';
      const owner = ownerOf(exec.name);
      const gates = JSON.stringify(rulesNow());
      const ask = async (): Promise<Json> =>
        call(APPROVAL_JUDGE_METHOD, {
          chain: await chainOf(gates),
          name: exec.name,
          ...(owner !== undefined && { owner }),
          ...(exec.callId !== undefined && exec.callId !== '' && { callId: exec.callId }),
          ...(around.recheck === true && { recheck: true }),
          channel,
          humanUnavailable,
          policy,
        });
      try {
        return settlementOf(await askResendingChain(gates, ask));
      } catch (error) {
        throw new Error(
          `組合行程沒有判出 "${exec.name}" 要不要核准，所以沒有執行：` +
            (error instanceof Error ? error.message : String(error)),
          { cause: error },
        );
      }
    };
  };
}
