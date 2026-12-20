import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  gateRulesListener,
  localApprovalJudge,
  SESSION_LOG_FORMAT_VERSION,
  SessionLog,
  type ApprovalChannel,
  type ApprovalPolicyValue,
  type StoredSessionHeader,
} from '@nexus/core';
import type { ToolGateRuleSet } from '@nexus/tools';
import { emptyConversation, reduceConversation, uniformDecisions } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { createCompositionApprovalJudge } from './composition-approval.js';
import {
  createCompositionSessionStore,
  createSessionLogLink,
} from './composition-session-store.js';
import { approvalAt, foldTurn } from './fixtures.js';
import { openJsonlSessionStore, sessionPathsIn } from './jsonl-session-store.js';
import { BIN, Composition, joinAsLeaf, until } from './kernel-composition-testkit.js';
import { startPaired, type Paired } from './kernel-paired.testkit.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { childForkSeed } from './thread-fork.js';

const closing: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
});

/**
 * 組合行程的 stderr 與葉子的 SSE 是兩條 fd，到這個行程沒有先後保證：組合行程先寫的那一行，可能排在 pending 之後才收到。
 * 含 `marker` 的那一段先壓著，呼叫回傳的 `release` 之後才在下一個 macrotask 收進日誌，固定走「pending 先到」那一邊。
 */
function holdBack(composition: Composition, marker: string): () => void {
  const stderr = composition.stderr;
  const push = stderr.push.bind(stderr);
  const held: string[] = [];
  stderr.push = (...chunks: string[]): number => {
    if (chunks.some((chunk) => chunk.includes(marker))) held.push(...chunks);
    else push(...chunks);
    return stderr.length;
  };
  return () => {
    setTimeout(() => {
      stderr.push = push;
      push(...held.splice(0));
    }, 0);
  };
}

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
      const release = holdBack(paired.composition, '收到核准閘門鏈');
      const events = await paired.client.openEvents(paired.thread);
      await paired.client.runStart(paired.thread, '送出去');
      let state = emptyConversation();
      while (state.pendings.length === 0) {
        const next = await events.next();
        if (next.done === true) throw new Error(`沒停下來問人\n${paired.leafLog()}`);
        state = reduceConversation(state, next.value);
      }
      release();
      const pending = approvalAt(state.pendings);
      expect(JSON.stringify(pending)).toContain('這一列要寫出去，先讓人看過');
      if (bridged)
        await until(
          '組合行程收到核准閘門鏈',
          () => paired.compositionLog().includes('收到核准閘門鏈'),
          () => paired.compositionLog(),
        );
      else expect(paired.compositionLog()).not.toContain('收到核准閘門鏈');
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

describe.skipIf(BIN === undefined)('組合行程拒收沒核准的 allowed-once（#2572 Q2b-2b）', () => {
  it('分叉的子日誌照抄來源裡核准過的那一顆寫得進去；換掉問的工具或來源裡沒有的寫不進去', async () => {
    const root = await mkdtemp(join(tmpdir(), 'nfk-'));
    closing.push(() => rm(root, { recursive: true, force: true }));
    const composition = await Composition.start(kernelTreeDocument(), {
      externalLeaf: true,
      sessionLogRoot: root,
      approvalLedger: true,
    });
    closing.push(() => composition.stop());
    const client = await joinAsLeaf(composition);
    closing.push(async () => client.close());
    const link = createSessionLogLink();
    link.connect(client);
    const directory = join(root, 'project');
    const store = createCompositionSessionStore(
      openJsonlSessionStore({ directory, warn: () => undefined }),
      link,
    );
    const header = (id: string): StoredSessionHeader => ({
      version: SESSION_LOG_FORMAT_VERSION,
      id,
      createdAt: 1,
      cwd: '/w',
    });

    const source = new SessionLog('source');
    source.append('turn/start', { kind: 'message', text: '寫' });
    source.append('approval/asked', { id: 'a-1', toolName: 'submit_record', callId: 'c-1' });
    source.append('approval/decided', { id: 'a-1', outcome: 'allowed-once' });
    const boundary = source.append('turn/end', {}).seq;
    await composition.approve('a-1');
    const parent = store.create(header('source'));
    await parent.append(source.events);
    await parent.flush();
    await parent.close();

    const seed = childForkSeed(source.events, boundary);
    const forked = (id: string, parentSession: string) =>
      store.create({ ...header(id), isSeeded: true, parentSession });
    const child = forked('child', 'source');
    await child.append(seed);
    await child.flush();
    const written = await readFile(sessionPathsIn(directory, 'child').log, 'utf8');
    expect(written).toContain('"outcome":"allowed-once"');
    expect(written.trimEnd().split('\n')).toHaveLength(1 + seed.length);
    await child.close();

    const moved = forked('moved', 'source');
    await moved.append(
      seed.map((event) =>
        event.type === 'approval/asked'
          ? { ...event, data: { ...event.data, toolName: 'other' } }
          : event,
      ),
    );
    await expect(moved.flush()).rejects.toThrow('approval_refused');
    await expect(moved.close()).rejects.toThrow('approval_refused');

    const orphan = forked('orphan', 'no-such-source');
    await orphan.append(seed);
    await expect(orphan.flush()).rejects.toThrow('approval_refused');
    await expect(orphan.close()).rejects.toThrow('approval_refused');
    expect(composition.log()).toContain('拒收一批日誌');
  }, 60_000);
});
