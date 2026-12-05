import { readFileSync } from 'node:fs';

import {
  gateRulesListener,
  localApprovalJudge,
  type ApprovalChannel,
  type ApprovalPolicyValue,
} from '@nexus/core';
import type { ToolGateRuleSet } from '@nexus/tools';
import { emptyConversation, reduceConversation, uniformDecisions } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { createCompositionApprovalJudge } from './composition-approval.js';
import { createSessionLogLink } from './composition-session-store.js';
import { approvalAt, foldTurn } from './fixtures.js';
import { BIN, Composition, joinAsLeaf } from './kernel-composition-testkit.js';
import { startPaired, type Paired } from './kernel-paired.testkit.js';
import { kernelTreeDocument } from './kernel-tree.js';

const closing: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

interface Vector {
  readonly name: string;
  readonly gates: readonly ToolGateRuleSet[];
  readonly channel: ApprovalChannel['kind'];
  readonly policy: ApprovalPolicyValue;
  readonly call: { readonly name: string; readonly owner?: string };
}

const { cases } = JSON.parse(
  readFileSync(
    new URL('../../../native/sandbox-spawner/approval-vectors.json', import.meta.url),
    'utf8',
  ),
) as { cases: Vector[] };

describe.skipIf(BIN === undefined)('核准的判斷經橋交給組合行程（#2572 Q2a）', () => {
  async function bridge() {
    const composition = await Composition.start(kernelTreeDocument(), { externalLeaf: true });
    closing.push(() => composition.stop());
    const client = await joinAsLeaf(composition);
    closing.push(async () => client.close());
    const link = createSessionLogLink();
    link.connect(client);
    return Object.assign(link, { composition });
  }

  it('每一筆共用向量：經橋問到的跟在這個行程裡判的相同', async () => {
    const link = await bridge();

    for (const vector of cases) {
      const ownerOf = (): string | undefined => vector.call.owner;
      const listeners = vector.gates.map((set) => ({
        value: gateRulesListener(set, ownerOf),
        origin: { name: 'vector', id: 'vector' } as never,
      }));
      const remote = createCompositionApprovalJudge(link, () => undefined)(listeners, ownerOf);
      const exec = { name: vector.call.name, args: {}, callId: 'c' };
      const around = {
        channel: { kind: vector.channel } as ApprovalChannel,
        humanUnavailable: () => false,
        policy: () => vector.policy,
      };
      expect(await remote(exec, around), vector.name).toEqual(
        await localApprovalJudge(listeners)(exec, around),
      );
    }
    expect(link.composition.log()).toContain('收到核准閘門鏈');
  }, 60_000);

  it('這一顆呼叫問不到人：經橋收成沒有管道，不問', async () => {
    const link = await bridge();
    const listeners = [
      {
        value: gateRulesListener(
          { rules: [{ match: { kind: 'any' }, decision: 'ask', reason: ['看看'] }] },
          () => undefined,
        ),
        origin: { name: 'unreachable', id: 'unreachable' } as never,
      },
    ];
    const judge = createCompositionApprovalJudge(link, () => undefined)(listeners, () => undefined);
    const settled = await judge(
      { name: 'ls', args: {}, callId: 'c' },
      {
        channel: { kind: 'human' } as ApprovalChannel,
        humanUnavailable: () => true,
        policy: () => 'ask',
      },
    );
    expect(settled).toMatchObject({ kind: 'refuse', cause: 'no-channel', because: '看看' });
  }, 60_000);

  it('送過的鏈超過組合行程留得下的：最早那條被丟掉、重送一次後照樣判得出來', async () => {
    const link = await bridge();
    const factory = createCompositionApprovalJudge(link, () => undefined);
    const judgeFor = (reason: string) =>
      factory(
        [
          {
            value: gateRulesListener(
              { rules: [{ match: { kind: 'any' }, decision: 'deny', reason: [reason] }] },
              () => undefined,
            ),
            origin: { name: 'chain', id: 'chain' } as never,
          },
        ],
        () => undefined,
      );
    const around = {
      channel: { kind: 'human' } as ApprovalChannel,
      humanUnavailable: () => false,
      policy: () => 'ask' as const,
    };
    const exec = { name: 'ls', args: {}, callId: 'c' };
    const judges = Array.from({ length: 40 }, (_, index) => judgeFor(`第 ${index} 條`));
    for (const judge of [...judges, judges[0]!]) await judge(exec, around);
    expect(await judges[0]!(exec, around)).toEqual({ kind: 'deny', reason: '第 0 條' });
    expect(link.composition.log().split('收到核准閘門鏈')).toHaveLength(1 + 40 + 1);
  }, 60_000);

  it.each([
    { loop: 'native', bridged: true },
    { loop: 'langgraph', bridged: false },
  ])(
    '$loop 一輪停下來問人、核准後跑完；閘門鏈送到組合行程＝$bridged',
    async ({ loop, bridged }) => {
      const paired: Paired = await startPaired({
        turns: [
          {
            content: '送出這一列。',
            toolCalls: [{ name: 'submit_record', id: 'call-1', args: { content: '甲' } }],
          },
          { content: '收工。' },
        ],
        extraRows: '- id: submit-record\n  disabled: false\n',
        serveArgs: ['--agent-loop', loop],
        compositionLogRoot: 'same-as-leaf',
        approvalLedger: bridged,
      });
      closing.push(() => paired.close());
      const events = await paired.client.openEvents(paired.thread);
      await paired.client.runStart(paired.thread, '送出去');
      let state = emptyConversation();
      while (state.pendings.length === 0) {
        const next = await events.next();
        if (next.done === true) throw new Error(`沒停下來問人\n${paired.leafLog()}`);
        state = reduceConversation(state, next.value);
      }
      const pending = approvalAt(state.pendings);
      expect(JSON.stringify(pending)).toContain('這一列要寫出去，先讓人看過');
      expect(paired.compositionLog().includes('收到核准閘門鏈')).toBe(bridged);
      expect(paired.leafLog()).not.toContain('有函式閘門');

      await paired.composition.approve(pending.interruptId);
      await paired.client.inputRespond(paired.thread, {
        namespace: [...pending.namespace],
        interrupt_id: pending.interruptId,
        response: uniformDecisions(pending, 'approve'),
      });
      while (!JSON.stringify(state.entries).includes('收工。'))
        state = await foldTurn(events, state);
      await events.return?.(undefined);
      expect(paired.compositionLog()).not.toContain('核准對不上');
    },
    120_000,
  );
});
