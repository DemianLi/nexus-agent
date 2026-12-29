/**
 * 即時人話的 `turnSeq`（成本分頁拿它當輪次標題的鍵）走完產品路徑：真 handler＋真 client＋出貨清單，模型是腳本。
 *
 * 三個獨立的來源互相對：日誌上的 `turn/start`、下行折出來的即時條目與用量投影、重新讀歷史折出來的 `history-<seq>`。
 *
 * **零憑證、零外部連線**。
 */

import { tool } from '@langchain/core/tools';
import type { InboxSplice, PluginEntry, SessionEvent, SessionRegistry } from '@nexus/core';
import { PLAN_COMMAND_NAME } from '@nexus/plugin-plan-mode';
import {
  emptyConversation,
  reduceAll,
  reduceConversation,
  TOKEN_METER_PROJECTION,
} from '@nexus/wire';
import type { ConversationState, Event, HumanEntry, TokenMeterView } from '@nexus/wire';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createCliAgent } from './assembly-root.js';
import {
  gate,
  inboxPushes,
  shippedPlugins,
  TEST_BROWSER_AUTH,
  until,
  useCleanup,
  wireClientOver,
  withoutTimeContext,
  withScriptedModel,
} from './fixtures.js';
import type { ScriptedTurn } from './scripted-model.js';
import { createWireHandler } from './wire-handler.js';

const { defer } = useCleanup();
const shipped = withoutTimeContext(await shippedPlugins());
const THREAD = 'turn-seq-live';

async function connect(agentLoop: 'langgraph' | 'native', turns: readonly ScriptedTurn[]) {
  /** `hold` 工具每被叫一次掛一顆門上來；停止不會自己開它。 */
  const holds: (() => void)[] = [];
  const probe: PluginEntry = {
    plugin: {
      name: 'turn-seq-probe',
      apply(registry) {
        registry.tools.register(
          tool(
            async () => {
              const held = gate();
              holds.push(held.open);
              await held.opened;
              return '放行';
            },
            { name: 'hold', description: '停著。', schema: z.object({}) },
          ),
        );
        registry.tools.register(
          tool(() => '做完了', { name: 'danger', description: '要核准。', schema: z.object({}) }),
        );
        registry.approvals.gate((exec, next) =>
          exec.name === 'danger' ? { kind: 'ask', reason: '危險' } : next(),
        );
      },
    },
  };
  const built = await createCliAgent({ live: false, agentLoop, stepInbox: true }, [
    ...withScriptedModel(shipped, turns),
    probe,
  ]);
  let registry: SessionRegistry | undefined;
  const handler = createWireHandler({
    auth: TEST_BROWSER_AUTH,
    createAgent: async () => ({
      agent: built.agent,
      commands: built.commands,
      projections: built.projections,
      stepInbox: built.stepInbox,
      dispose: built.dispose,
      attachSessions: (sessions, backgroundPort) => {
        registry = sessions;
        return built.attachSessions(sessions, backgroundPort);
      },
    }),
  });
  defer(() => handler.close());
  const client = wireClientOver(handler, 'http://turn-seq.test');
  const frames: Event[] = [];
  let state: ConversationState = emptyConversation();
  const events = await client.openEvents(THREAD);
  void (async () => {
    for await (const frame of events) {
      frames.push(frame);
      state = reduceConversation(state, frame);
    }
  })().catch(() => {});
  const log = (): readonly SessionEvent[] => registry?.root.events ?? [];
  const ends = () => log().filter((e) => e.type === 'turn/end' || e.type === 'turn/failed').length;
  return {
    client,
    holds,
    frames,
    log,
    ends,
    state: () => state,
    ended: (count: number) => until(() => ends() >= count, 15_000),
  };
}

const call = (name: string): ScriptedTurn => ({ content: '', toolCalls: [{ name, args: {} }] });
const say = (content: string): ScriptedTurn => ({ content });

const humans = (state: ConversationState): HumanEntry[] =>
  state.entries.filter((entry) => entry.kind === 'human');

describe.each(['langgraph', 'native'] as const)('即時人話的 turnSeq（%s）', (loop) => {
  it('開輪的那句帶這一輪 turn/start 的 seq；插話不帶；投影與歷史是同一個號', async () => {
    const s = await connect(loop, [
      say('答一'),
      say('答二'),
      say('答三'),
      say('規劃好了'),
      call('hold'),
      say('收到插話'),
      call('hold'),
      say('停後的回覆'),
      { content: '', error: '供應商掛了' },
      say('再答'),
      call('danger'),
      say('核准後'),
      call('danger'),
      call('hold'),
      say('帶住的回覆'),
      say('排隊的回覆'),
      call('hold'),
      say('退成排隊的回覆'),
    ]);
    const { client } = s;
    const send = async (text: string, ends: number) => {
      await client.runStart(THREAD, text);
      await s.ended(ends);
    };
    await send('第一句', 1);
    await send('第二句', 2);
    await client.runStart(THREAD, '第三句', { requestId: 'req-3' });
    await s.ended(3);

    expect(await client.slashRun(THREAD, `/${PLAN_COMMAND_NAME} 規劃一下`)).toMatchObject({
      kind: 'success',
    });
    await s.ended(4);
    await client.slashRun(THREAD, `/${PLAN_COMMAND_NAME} off`);

    // 輪中插話。
    await client.runStart(THREAD, '帶住');
    await until(() => s.holds.length === 1, 15_000);
    await client.runStart(THREAD, '插話一', { mode: 'steer' });
    s.holds[0]!();
    await s.ended(5);

    // 停止後留下插話，再送新的一句。
    await client.runStart(THREAD, '又帶住');
    await until(() => s.holds.length === 2, 15_000);
    await client.runStart(THREAD, '留下的插話', { mode: 'steer' });
    await client.runCancel(THREAD);
    s.holds[1]!();
    await s.ended(6);
    await send('停後新句', 7);

    // 沒有任何回覆就失敗，再問一句。
    await send('會失敗', 8);
    await send('再問', 9);

    // 核准續跑：`turn/end` 停在核准點一顆、續跑完一顆。
    await client.runStart(THREAD, '要核准');
    await until(() => s.state().pendings.length === 1, 15_000);
    const [pending] = s.state().pendings;
    if (pending?.kind !== 'approval') throw new Error('沒等到核准');
    await client.inputRespond(THREAD, {
      namespace: [...pending.namespace],
      interrupt_id: pending.interruptId,
      response: { decisions: pending.actions.map(() => ({ type: 'approve' })) },
    });
    await s.ended(11);
    // 收回核准。
    await client.runStart(THREAD, '再收回');
    await until(() => s.ends() >= 12, 15_000);
    await client.runCancel(THREAD);
    await s.ended(13);

    // 排隊、編輯後開跑。
    await client.runStart(THREAD, '帶住第二次');
    await until(() => s.holds.length === 3, 15_000);
    const queued = await client.runStart(THREAD, '排隊原文');
    if (queued.type !== 'success') throw new Error('沒收下');
    const itemId = (queued.result as { value: { run_id: string } }).value.run_id;
    expect(
      await client.queueUpdate(THREAD, {
        item_id: itemId,
        action: { kind: 'edit', text: '排隊改過' },
      }),
    ).toMatchObject({ type: 'success' });
    s.holds[2]!();
    await s.ended(15);

    // 插話這一輪沒收（已經按了停止），退成排隊，之後自己開一輪。
    await client.runStart(THREAD, '帶住第三次');
    await until(() => s.holds.length === 4, 15_000);
    await client.runCancel(THREAD);
    await client.runStart(THREAD, '退成排隊', { mode: 'steer' });
    s.holds[3]!();
    await s.ended(17);
    const demoted = s.log().flatMap((event) => {
      if (event.type !== 'inbox/spliced') return [];
      const splice = event.data as InboxSplice;
      return splice.inserted.some((item) => item.text === '退成排隊') ? [splice.target] : [];
    });
    expect(demoted).toEqual(['next-turn']);

    const opened = s.log().flatMap((event) => {
      if (event.type !== 'turn/start') return [];
      const data = event.data as { kind: string; text?: string };
      return data.kind === 'message' ? [[event.seq, data.text] as const] : [];
    });
    const texts = [
      '第一句',
      '第二句',
      '第三句',
      '規劃一下',
      '帶住',
      '又帶住',
      '停後新句',
      '會失敗',
      '再問',
      '要核准',
      '再收回',
      '帶住第二次',
      '排隊改過',
      '帶住第三次',
      '退成排隊',
    ];
    expect(opened.map(([, text]) => text)).toEqual(texts);

    await until(() => humans(s.state()).some((entry) => entry.text === '退成排隊'), 15_000);
    const live = humans(s.state());
    expect(
      live.flatMap((e) => (e.turnSeq === undefined ? [] : [[e.turnSeq, e.text] as const])),
    ).toEqual(opened);
    expect(live.filter((e) => e.turnSeq === undefined).map((e) => e.text)).toEqual([
      '插話一',
      '留下的插話',
    ]);
    // 插話那幾顆推送本身就不帶 `seq`。
    const steps = inboxPushes(s.frames).flatMap((push) => push.claimedNextStep ?? []);
    expect(steps.map((claim) => claim.text)).toEqual(['插話一', '留下的插話']);
    for (const claim of steps) expect(claim).not.toHaveProperty('seq');

    const meter = () => s.state().projections[TOKEN_METER_PROJECTION]?.view as TokenMeterView;
    await until(() => meter().turns.at(-1)?.seq === opened.at(-1)![0], 15_000);
    expect(meter().turns.map((turn) => turn.seq)).toEqual(opened.map(([seq]) => seq));

    const page = await client.threadHistory(THREAD);
    if (page.kind !== 'ok') throw new Error(page.message);
    const reloaded = humans(reduceAll(emptyConversation(), page.result.events));
    const byId = new Map(reloaded.map((entry) => [entry.id, entry.text]));
    for (const [seq, text] of opened) expect(byId.get(`history-${seq}`)).toBe(text);
  }, 60_000);
});
