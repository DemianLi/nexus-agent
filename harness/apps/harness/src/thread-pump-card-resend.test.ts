import { tool } from '@langchain/core/tools';
import { interrupt, MemorySaver } from '@langchain/langgraph';
import type { PluginEntry } from '@nexus/core';
import { zodTool } from '@nexus/tools';
import {
  APPROVAL_INTERRUPT_KIND,
  TOOL_ABORTED,
  TOOL_ABORTED_BEFORE_DISPATCH,
  TOOL_ABORTED_BEFORE_DISPATCH_TEXT,
  TOOL_ABORTED_TEXT,
} from '@nexus/core';
import {
  emptyConversation,
  reduceAll,
  reduceConversation,
  UNFINISHED_TOOL_CODE,
  UNFINISHED_TOOL_TEXT,
} from '@nexus/wire';
import type { Event, ToolEntry } from '@nexus/wire';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createNexusAgent } from './agent-factory.js';
import { historyFrames } from './conversation-history.js';
import { isRootDone, until, useCleanup } from './fixtures.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedTurn } from './scripted-model.js';
import { ThreadPump } from './thread-pump.js';
import { DEFAULT_TOOL_TEXT_MAX_BYTES } from './settings/tool-text.js';

const { track } = useCleanup();

const CHANNELS = ['messages', 'tools', 'lifecycle', 'input', 'custom'] as const;

interface Latch {
  readonly wait: Promise<void>;
  open(): void;
}
function latch(): Latch {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

const gateCall = (key: string) => ({ name: 'gate', id: key, args: { key } });
const delegation = (name: string, background: boolean): ScriptedTurn => ({
  content: '委派。',
  toolCalls: [
    {
      name: background ? 'subagent' : 'task',
      id: `call-${name}`,
      args: {
        description: `請 ${name} 幹活`,
        subagent_type: name,
        ...(background && { run_in_background: true }),
      },
    },
  ],
});

async function open(options: {
  readonly root: readonly ScriptedTurn[];
  readonly workers?: Readonly<Record<string, readonly ScriptedTurn[]>>;
  readonly background?: boolean;
  readonly loop?: 'langgraph' | 'native';
  readonly awaitsAnswer?: boolean;
}) {
  const gates = new Map<string, Latch>();
  const entered: string[] = [];
  const gate = (key: string) => {
    const found = gates.get(key) ?? latch();
    gates.set(key, found);
    return found;
  };
  const heldResult = latch();
  const plugin: PluginEntry = {
    plugin: {
      name: 'cards',
      apply(registry) {
        registry.tools.register(
          tool(
            async ({ key }: { key: string }) => (
              entered.push(key),
              await gate(key).wait,
              `放行了 ${key}`
            ),
            {
              name: 'gate',
              description: '等放行。',
              schema: z.object({ key: z.string() }),
              metadata: { concurrencySafe: true },
            },
          ),
        );
        registry.tools.register(
          tool(() => '危險的事做完了', {
            name: 'danger',
            description: '要核准。',
            schema: z.object({}),
          }),
        );
        registry.tools.register(
          tool(
            () => {
              throw new Error('壞了');
            },
            { name: 'boom', description: '一定失敗。', schema: z.object({}) },
          ),
        );
        registry.tools.register(
          tool(async () => `答了 ${String(interrupt({ q: '?' }))}`, {
            name: 'raw_ask',
            description: '停下來問。',
            schema: z.object({}),
            metadata: { concurrencySafe: true },
          }),
        );
        registry.tools.register(
          tool(
            () => {
              throw new Error('也壞了');
            },
            {
              name: 'crash',
              description: '一定失敗、可並行。',
              schema: z.object({}),
              metadata: { concurrencySafe: true },
            },
          ),
        );
        const asked = {
          type: 'mcp_elicitation',
          server: 's',
          tool: 't',
          requests: { k: { mode: 'form', message: '?', requestedSchema: {} } },
        };
        registry.tools.register(
          zodTool({
            name: 'elicit',
            description: '反問一次。',
            schema: z.object({}),
            run: async (_args, exec) => {
              await exec.interrupt(asked);
              entered.push('elicited');
              await gate('elicited').wait;
              return { ok: true, content: '問完了' };
            },
          }),
        );
        registry.tools.register(
          zodTool({
            name: 'nag',
            description: '一直反問。',
            schema: z.object({}),
            run: async (_args, exec) => {
              for (;;) await exec.interrupt(asked);
            },
          }),
        );
        registry.tools.register(
          zodTool({
            name: 'question',
            description: '在本體裡問。',
            schema: z.object({}),
            run: async (_args, exec) => {
              await exec.interrupt({ q: '?' });
              return { ok: true, content: '答了' };
            },
          }),
        );
        registry.tools.register(
          zodTool({
            name: 'escalate',
            description: '本體裡問核准。',
            schema: z.object({}),
            run: async (_args, exec) => {
              await exec.interrupt({ kind: APPROVAL_INTERRUPT_KIND });
              return { ok: true, content: '核准了' };
            },
          }),
        );
        registry.approvals.gate((exec, next) =>
          exec.name === 'danger' ? { kind: 'ask', reason: '危險' } : next(),
        );
        registry.events.on('tools/execute', async (exec, next) => {
          try {
            return await next();
          } finally {
            if (exec.callId?.startsWith('held')) await heldResult.wait;
          }
        });
        for (const [name, turns] of Object.entries(options.workers ?? {})) {
          registry.subagents.register({
            name,
            description: '幹活的。',
            systemPrompt: `你是 ${name}。`,
            model: new ScriptedChatModel({ turns }) as never,
          });
        }
      },
    },
  };
  const built = await createNexusAgent({
    model: new ScriptedChatModel({ turns: options.root }),
    ...(options.loop !== undefined && { agentLoop: options.loop }),
    ...(options.loop !== 'native' && { checkpointer: new MemorySaver() }),
    ...(options.awaitsAnswer === true && { awaitsAnswer: true }),
    plugins: [plugin],
    ...(options.background === true && { backgroundSubagents: {} }),
  });
  const pump = new ThreadPump(built.agent, 'card-resend');
  const detach = built.attachSession(pump.sessions);
  const lines: AbortController[] = [];
  const draining: Promise<void>[] = [];
  const connect = () => {
    const frames: Event[] = [];
    const line = new AbortController();
    const stream = pump.subscribe(CHANNELS, line.signal);
    lines.push(line);
    draining.push(
      (async () => {
        for await (const frame of stream) frames.push(frame);
      })(),
    );
    return frames;
  };
  const first = connect();
  const running = track({
    pump,
    first,
    connect,
    gate: (key: string) => gate(key),
    entered,
    held: heldResult,
    say2: (runId: string, text: string) => detach.background!.sendFromUser(runId, text),
    say() {
      void pump.submit({ kind: 'message', text: '開始' }).catch(() => undefined);
    },
    close: async () => {
      for (const one of gates.values()) one.open();
      heldResult.open();
      pump.close();
      for (const line of lines) line.abort();
      await Promise.all(draining);
      detach();
      await built.dispose();
    },
  });
  return running;
}

async function seeded(
  pump: ThreadPump,
  channels: Parameters<ThreadPump['subscribe']>[0] = CHANNELS,
): Promise<Event[]> {
  const line = new AbortController();
  const stream = pump.subscribe(channels, line.signal);
  const frames: Event[] = [];
  const drained = (async () => {
    for await (const frame of stream) frames.push(frame);
  })();
  line.abort();
  await drained;
  return frames;
}

function reload(rig: Awaited<ReturnType<typeof open>>) {
  const history = historyFrames(rig.pump.sessionLog.events, DEFAULT_TOOL_TEXT_MAX_BYTES, {
    gatedTools: rig.pump.gatedTools,
  });
  const live = rig.connect();
  return () => live.reduce(reduceConversation, reduceAll(emptyConversation(), history));
}

const shown = (state: ReturnType<ReturnType<typeof reload>>, callId: string) =>
  state.entries.flatMap((entry) =>
    entry.kind === 'tool' && entry.callId === callId
      ? [{ status: entry.status, attribution: entry.attribution.kind }]
      : [],
  );

const questionReachedTheWire = (loop: 'langgraph' | 'native') => (frame: Event) =>
  frame.method === 'tools' &&
  (loop === 'native'
    ? frame.params.data.tool_call_id === 'q1'
    : frame.params.data.event === 'tool-suspended');

function cards(frames: readonly Event[]): Record<string, readonly string[]> {
  return Object.fromEntries(
    frames.flatMap((frame) =>
      frame.method === 'tools' && frame.params.data.event === 'tool-started'
        ? [[frame.params.data.tool_call_id, frame.params.namespace]]
        : [],
    ),
  );
}

const toolEntries = (frames: readonly Event[]): ToolEntry[] =>
  reduceAll(emptyConversation(), frames).entries.flatMap((entry) =>
    entry.kind === 'tool' ? [entry] : [],
  );
const statusOf = (frames: readonly Event[], callId: string) =>
  toolEntries(frames)
    .filter((entry) => entry.callId === callId)
    .map((entry) => entry.status);

const started = (frames: readonly Event[], ...callIds: string[]) =>
  until(() => callIds.every((id) => statusOf(frames, id).includes('running')), 5000);
const settled = (frames: readonly Event[], callId: string) =>
  until(() => statusOf(frames, callId).includes('done'), 5000);

describe('開線時補送子代理還開著的工具卡', () => {
  it('背景子代理的工具在跑：新的一條下行拿到那張卡，欄位同即時那一顆；收完翻成完成、只有一張', async () => {
    const rig = await open({
      background: true,
      root: [delegation('a', true), { content: '派出去了。' }],
      workers: { a: [{ content: '等。', toolCalls: [gateCall('a1')] }, { content: '做完了。' }] },
    });
    rig.say();
    await started(rig.first, 'a1');
    await until(
      () => rig.pump.sessions.root.events.some((event) => event.type === 'turn/end'),
      5000,
    );
    await rig.pump.whenIdle();

    const batch = await seeded(rig.pump);
    const liveStart = rig.first.find(
      (frame) => frame.method === 'tools' && frame.params.data.tool_call_id === 'a1',
    )!;
    const resent = batch.filter((frame) => frame.method === 'tools');
    expect(resent).toHaveLength(1);
    expect(resent[0]!.params).toEqual(liveStart.params);
    const seqs = batch.map((frame) => frame.seq!);
    expect(seqs.every(Number.isInteger)).toBe(true);
    expect(seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]!)).toBe(true);

    const late = rig.connect();
    rig.gate('a1').open();
    await settled(rig.first, 'a1');
    await settled(late, 'a1');
    expect(statusOf(late, 'a1')).toEqual(['done']);
    const finished = late.find(
      (frame) =>
        frame.method === 'tools' &&
        frame.params.data.event === 'tool-finished' &&
        frame.params.data.tool_call_id === 'a1',
    )!;
    expect(finished.params).toMatchObject({ namespace: liveStart.params.namespace });

    expect(cards(await seeded(rig.pump))).toEqual({});
  }, 20000);

  it.each([true, false])(
    '重新整理（歷史＋補送，照 web 的順序折）：卡回到主對話、執行中，收完翻成完成、只有一張（背景=%s）',
    async (background) => {
      const rig = await open({
        background,
        root: [delegation('a', background), { content: '根收工。' }],
        workers: { a: [{ content: '等。', toolCalls: [gateCall('a1')] }, { content: '做完了。' }] },
      });
      rig.say();
      await started(rig.first, 'a1');

      const screen = reload(rig);
      const attribution = background ? 'subagent' : 'unattributed';
      await until(() => shown(screen(), 'a1').length > 0, 5000);
      expect(shown(screen(), 'a1')).toEqual([{ status: 'running', attribution }]);

      rig.gate('a1').open();
      await until(() => shown(screen(), 'a1')[0]?.status !== 'running', 5000);
      expect(shown(screen(), 'a1')).toEqual([{ status: 'done', attribution }]);
    },
    20000,
  );

  it('重新整理時停在核准點（前景）：卡是執行中；核准後翻成完成、只有一張', async () => {
    const rig = await open({
      root: [delegation('a', false), { content: '根收工。' }],
      workers: {
        a: [
          { content: '動手。', toolCalls: [{ name: 'danger', id: 'd1', args: {} }] },
          { content: '做完了。' },
        ],
      },
    });
    rig.say();
    await until(() => rig.pump.awaitingInput, 5000);
    await rig.pump.whenIdle();

    const screen = reload(rig);
    await until(() => shown(screen(), 'd1').length > 0, 5000);
    expect(shown(screen(), 'd1')).toEqual([{ status: 'running', attribution: 'unattributed' }]);

    await rig.pump.submit({
      kind: 'resume',
      interruptId: rig.pump.pendings[0]!.interruptId,
      response: { decisions: [{ type: 'approve' }] },
    });
    await rig.pump.whenIdle();
    await until(() => shown(screen(), 'd1')[0]?.status !== 'running', 5000);
    expect(shown(screen(), 'd1')).toEqual([{ status: 'done', attribution: 'unattributed' }]);
  }, 20000);

  it.each(['langgraph', 'native'] as const)(
    '前景子代理的工具核准後，開著的頁那張卡有核准時刻（%s）',
    async (loop) => {
      const rig = await open({
        loop,
        awaitsAnswer: true,
        root: [delegation('a', false), { content: '根收工。' }],
        workers: {
          a: [
            { content: '動手。', toolCalls: [{ name: 'danger', id: 'd1', args: {} }] },
            { content: '做完了。' },
          ],
        },
      });
      rig.say();
      await until(() => rig.pump.awaitingInput, 5000);
      await rig.pump.whenIdle();
      await rig.pump.submit({
        kind: 'resume',
        interruptId: rig.pump.pendings[0]!.interruptId,
        response: { decisions: [{ type: 'approve' }] },
      });
      await rig.pump.whenIdle();
      await settled(rig.first, 'd1');
      expect(toolEntries(rig.first).find((entry) => entry.callId === 'd1')?.approvedAt).toEqual(
        expect.any(Number),
      );
    },
    20000,
  );

  it.each(
    (['langgraph', 'native'] as const).flatMap((loop) =>
      (['前景子代理', 'root 的工具'] as const).map((sibling) => [loop, sibling] as const),
    ),
  )(
    '%s、旁邊是%s還在跑時核准：核准時刻記在那張卡上，續跑收完後不補',
    async (loop, sibling) => {
      const slow = { name: 'gate', id: 'g1', args: { key: 'g1' } };
      const delegated = sibling === '前景子代理';
      const rig = await open({
        loop,
        awaitsAnswer: true,
        root: [
          {
            content: '兩件一起。',
            toolCalls: [
              ...delegation('a', false).toolCalls!,
              ...(delegated ? delegation('b', false).toolCalls! : [slow]),
            ],
          },
          { content: '根收工。' },
          { content: '好。' },
        ],
        workers: {
          a: [
            { content: '動手。', toolCalls: [{ name: 'danger', id: 'd1', args: {} }] },
            { content: '做完了。' },
          ],
          ...(delegated && {
            b: [{ content: '等。', toolCalls: [slow] }, { content: '做完了。' }],
          }),
        },
      });
      rig.say();
      await until(() => rig.entered.includes('g1'), 5000);
      // native 要旁邊的收完才出核准卡
      if (loop === 'native') rig.gate('g1').open();
      await until(() => rig.pump.awaitingInput, 5000);
      await until(
        () => statusOf(rig.first, 'g1')[0] === (loop === 'native' ? 'done' : 'running'),
        5000,
      );

      const approvedFrom = Date.now();
      const resumed = rig.pump.submit({
        kind: 'resume',
        interruptId: rig.pump.pendings[0]!.interruptId,
        response: { decisions: [{ type: 'approve' }] },
      });
      await until(() => !rig.pump.awaitingInput, 5000);
      rig.gate('g1').open();
      await resumed;
      await rig.pump.whenIdle();
      await settled(rig.first, 'd1');

      expect(
        toolEntries(rig.first).find((entry) => entry.callId === 'd1')?.approvedAt,
      ).toBeGreaterThanOrEqual(approvedFrom);
      expect(cards(await seeded(rig.pump))).toEqual({});
    },
    20000,
  );

  it('委派卡不在載入的那一頁：補送的背景卡是未歸屬，root 之後的輪收尾不把它收掉', async () => {
    const rig = await open({
      background: true,
      root: [delegation('a', true), { content: '派出去了。' }, { content: '又一輪。' }],
      workers: { a: [{ content: '等。', toolCalls: [gateCall('a1')] }, { content: '做完了。' }] },
    });
    rig.say();
    await started(rig.first, 'a1');
    await rig.pump.whenIdle();

    const live = rig.connect();
    await rig.pump.submit({ kind: 'message', text: '再來' });
    await until(() => live.filter(isRootDone).length === 1, 5000);
    expect(shown(reduceAll(emptyConversation(), live), 'a1')).toEqual([
      { status: 'running', attribution: 'unattributed' },
    ]);
    expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['a1']);

    rig.pump.close();
    expect(cards(await seeded(rig.pump))).toEqual({});
  }, 20000);

  it('不訂 `tools` 的下行不拿補送的卡', async () => {
    const rig = await open({
      background: true,
      root: [delegation('a', true), { content: '派出去了。' }],
      workers: { a: [{ content: '等。', toolCalls: [gateCall('a1')] }, { content: '做完了。' }] },
    });
    rig.say();
    await started(rig.first, 'a1');
    expect(cards(await seeded(rig.pump))).not.toEqual({});
    const narrow = await seeded(rig.pump, ['messages', 'lifecycle', 'custom']);
    expect(narrow.filter((frame) => frame.method === 'tools')).toEqual([]);
  }, 20000);

  it('root 自己在跑的卡不補：歷史裡已經有', async () => {
    const rig = await open({
      root: [{ content: '等。', toolCalls: [gateCall('r1')] }, { content: '做完了。' }],
    });
    rig.say();
    await started(rig.first, 'r1');
    expect(cards(await seeded(rig.pump))).toEqual({});
  }, 20000);

  it('兩個子代理、各兩張卡：只補還開著的，各掛各的子代理；兩個分頁拿到同一批', async () => {
    const two = (name: string): ScriptedTurn[] => [
      { content: '等。', toolCalls: [gateCall(`${name}1`), gateCall(`${name}2`)] },
      { content: '做完了。' },
    ];
    const rig = await open({
      background: true,
      root: [
        {
          content: '委派兩個。',
          toolCalls: [delegation('a', true), delegation('b', true)].flatMap(
            (turn) => turn.toolCalls!,
          ),
        },
        { content: '派出去了。' },
      ],
      workers: { a: two('a'), b: two('b') },
    });
    rig.say();
    await started(rig.first, 'a1', 'a2', 'b1', 'b2');
    rig.gate('a1').open();
    await settled(rig.first, 'a1');

    const [one, other] = [cards(await seeded(rig.pump)), cards(await seeded(rig.pump))];
    expect(Object.keys(one).sort()).toEqual(['a2', 'b1', 'b2']);
    expect(other).toEqual(one);
    expect(one['b1']).toEqual(one['b2']);
    expect(one['a2']).not.toEqual(one['b1']);
    const folded = reduceAll(emptyConversation(), rig.first);
    for (const [callId, namespace] of Object.entries(one)) {
      expect(folded.subagents[namespace[0]!]?.callId).toBe(`call-${callId[0]}`);
    }
  }, 20000);

  it('前景子代理停在核准點：卡照補；按停止收回之後不再補', async () => {
    const rig = await open({
      root: [delegation('a', false), { content: '根收工。' }],
      workers: {
        a: [{ content: '動手。', toolCalls: [{ name: 'danger', id: 'd1', args: {} }] }],
      },
    });
    rig.say();
    await until(() => rig.pump.awaitingInput, 5000);
    await rig.pump.whenIdle();
    expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['d1']);

    await rig.pump.cancel();
    await rig.pump.whenIdle();
    expect(cards(await seeded(rig.pump))).toEqual({});
  }, 20000);

  it('前景子代理停在核准點、後面排著一句話時按停：卡不再補', async () => {
    const rig = await open({
      root: [delegation('a', false), { content: '根收工。' }],
      workers: {
        a: [{ content: '動手。', toolCalls: [{ name: 'danger', id: 'd1', args: {} }] }],
      },
    });
    rig.say();
    await until(() => rig.pump.awaitingInput, 5000);
    await rig.pump.whenIdle();
    void rig.pump.submit({ kind: 'message', text: '再來' }).catch(() => undefined);

    await rig.pump.cancel();
    await rig.pump.whenIdle();
    expect(cards(await seeded(rig.pump))).toEqual({});
  }, 20000);

  it('兩個背景子代理撞同一個 callId：只開得出一張卡，第二顆收尾照樣上線', async () => {
    const worker: readonly ScriptedTurn[] = [
      { content: '等。', toolCalls: [gateCall('same')] },
      { content: '做完了。' },
    ];
    const rig = await open({
      background: true,
      root: [
        {
          content: '委派。',
          toolCalls: [...delegation('a', true).toolCalls!, ...delegation('b', true).toolCalls!],
        },
        { content: '派好了。' },
      ],
      workers: { a: worker, b: worker },
    });
    const finished = () =>
      rig.first.filter(
        (frame) =>
          frame.method === 'tools' &&
          frame.params.data.event === 'tool-finished' &&
          frame.params.data.tool_call_id === 'same',
      );
    rig.say();
    await until(() => rig.entered.length === 2, 5000);
    rig.gate('same').open();
    await until(() => finished().length === 2, 5000);
  }, 20000);

  const childLog = (rig: Awaited<ReturnType<typeof open>>, callId: string) =>
    rig.pump.sessions
      .list()
      .find(
        (entry) =>
          entry.address.kind === 'subagent' &&
          entry.log.events.some(
            (event) => event.type === 'tool/call' && event.data.callId === callId,
          ),
      )!.log;

  it.each(['turn/end', 'turn/failed'] as const)(
    '背景子代理那一輪寫下 %s、工具沒有結果：開著的頁收到失敗、之後不再補；別的子代理不受影響',
    async (ending) => {
      const worker = (key: string): readonly ScriptedTurn[] => [
        { content: '等。', toolCalls: [gateCall(key)] },
        { content: '做完了。' },
      ];
      const rig = await open({
        background: true,
        root: [
          {
            content: '委派。',
            toolCalls: [...delegation('a', true).toolCalls!, ...delegation('b', true).toolCalls!],
          },
          { content: '派好了。' },
        ],
        workers: { a: worker('a1'), b: worker('b1') },
      });
      rig.say();
      await until(() => rig.entered.length === 2, 5000);
      await started(rig.first, 'a1', 'b1');

      const log = childLog(rig, 'a1');
      if (ending === 'turn/end') log.append('turn/end', {});
      else log.append('turn/failed', { message: '壞了' });

      await until(() => statusOf(rig.first, 'a1').includes('failed'), 5000);
      expect(toolEntries(rig.first).find((entry) => entry.callId === 'a1')).toMatchObject({
        error: UNFINISHED_TOOL_TEXT,
        errorCode: UNFINISHED_TOOL_CODE,
      });
      expect(statusOf(rig.first, 'b1')).toEqual(['running']);
      expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['b1']);

      const openedAfterFailure = rig.connect();
      rig.gate('a1').open();
      await until(() => statusOf(rig.first, 'a1').includes('done'), 5000);
      expect(statusOf(openedAfterFailure, 'a1')).toEqual([]);
    },
    20000,
  );

  it('背景子代理停在不是 MCP 反問的中斷、那一輪收掉：卡收成失敗，之後不再補', async () => {
    const rig = await open({
      background: true,
      root: [delegation('a', true), { content: '派好了。' }, { content: '收到。' }],
      workers: { a: [{ content: '問。', toolCalls: [{ name: 'raw_ask', id: 'q1', args: {} }] }] },
    });
    rig.say();
    await until(() => statusOf(rig.first, 'q1').includes('failed'), 5000);
    expect(cards(await seeded(rig.pump))).toEqual({});
  }, 20000);

  it.each([
    ['完成', { name: 'gate', id: 'x1', args: { key: 'x1' } }],
    ['失敗', { name: 'boom', id: 'x1', args: {} }],
  ])(
    '前景子代理已經%s的卡不補，同一個子代理停在核准點的那張照補',
    async (_ending, call) => {
      const rig = await open({
        root: [delegation('a', false), { content: '根收工。' }],
        workers: {
          a: [
            { content: '先做。', toolCalls: [call] },
            { content: '再做。', toolCalls: [{ name: 'danger', id: 'd1', args: {} }] },
          ],
        },
      });
      rig.gate('x1').open();
      rig.say();
      await until(() => rig.pump.awaitingInput, 5000);
      await rig.pump.whenIdle();
      expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['d1']);
    },
    20000,
  );

  it.each(['langgraph', 'native'] as const)(
    '%s：前景子代理停在本體的反問、另一個子代理還在跑：卡照補',
    async (loop) => {
      const rig = await open({
        loop,
        root: [
          {
            content: '委派。',
            toolCalls: [...delegation('a', false).toolCalls!, ...delegation('b', false).toolCalls!],
          },
          { content: '根收工。' },
        ],
        workers: {
          a: [{ content: '問。', toolCalls: [{ name: 'question', id: 'q1', args: {} }] }],
          b: [{ content: '等。', toolCalls: [gateCall('x1')] }],
        },
      });
      rig.say();
      await until(
        () => rig.entered.includes('x1') && rig.first.some(questionReachedTheWire(loop)),
        5000,
      );
      expect(Object.keys(cards(await seeded(rig.pump))).sort()).toEqual(['q1', 'x1']);
    },
    20000,
  );

  it.each(['langgraph', 'native'] as const)(
    '%s：`tool-error` 已經上線、日誌的結果還沒到：不補，開著的那一頁錯誤字不變',
    async (loop) => {
      const rig = await open({
        loop,
        root: [delegation('a', false), { content: '根收工。' }],
        workers: {
          a: [
            { content: '做。', toolCalls: [{ name: 'boom', id: 'held', args: {} }] },
            { content: '好。' },
          ],
        },
      });
      rig.say();
      await until(() => statusOf(rig.first, 'held').includes('failed'), 5000);
      const shownError = () =>
        toolEntries(rig.first).find((entry) => entry.callId === 'held')!.error;
      const before = shownError();
      expect(before).toContain('壞了');
      expect(cards(await seeded(rig.pump))).toEqual({});

      rig.held.open();
      await until(() => isRootDone(rig.first.at(-1)!), 5000);
      expect(shownError()).toBe(before);
      expect(cards(await seeded(rig.pump))).toEqual({});
    },
    20000,
  );

  it('基座的收尾已經上線的前景卡，結果到了之後同一個子代理停在核准點：只補停著的那張', async () => {
    const rig = await open({
      root: [delegation('a', false), { content: '根收工。' }],
      workers: {
        a: [
          { content: '先做。', toolCalls: [gateCall('held')] },
          { content: '再做。', toolCalls: [{ name: 'danger', id: 'd1', args: {} }] },
        ],
      },
    });
    rig.say();
    await started(rig.first, 'held');
    rig.gate('held').open();
    await settled(rig.first, 'held');
    rig.held.open();
    await until(() => rig.pump.awaitingInput, 5000);
    await rig.pump.whenIdle();
    expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['d1']);
  }, 20000);

  it('`tool-error` 之後同一個 callId 又開一次（模型重用編號）：補得出來', async () => {
    const rig = await open({
      root: [delegation('a', false), { content: '根收工。' }],
      workers: {
        a: [
          { content: '先做。', toolCalls: [{ name: 'boom', id: 'retry', args: {} }] },
          { content: '再做。', toolCalls: [{ name: 'gate', id: 'retry', args: { key: 'retry' } }] },
          { content: '好。' },
        ],
      },
    });
    rig.say();
    await until(() => rig.entered.includes('retry'), 5000);
    await started(rig.first, 'retry');
    expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['retry']);
  }, 20000);

  it('上一輪 `tool-error` 過的 callId，之後背景子代理拿同一個編號：補得出來', async () => {
    const rig = await open({
      background: true,
      root: [
        delegation('a', false),
        { content: '第一輪收工。' },
        delegation('b', true),
        { content: '派好了。' },
      ],
      workers: {
        a: [
          { content: '做。', toolCalls: [{ name: 'boom', id: 'dup', args: {} }] },
          { content: '好。' },
        ],
        b: [{ content: '等。', toolCalls: [{ name: 'gate', id: 'dup', args: { key: 'dup' } }] }],
      },
    });
    rig.say();
    await until(() => statusOf(rig.first, 'dup').includes('failed'), 5000);
    await rig.pump.whenIdle();
    rig.say();
    await until(() => rig.entered.includes('dup'), 5000);
    expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['dup']);
  }, 20000);

  const runIdOf = (rig: Awaited<ReturnType<typeof open>>, callId: string) => {
    const found = rig.pump.sessions
      .list()
      .find(
        (entry) =>
          entry.address.kind === 'subagent' &&
          entry.log.events.some(
            (event) => event.type === 'tool/call' && event.data.callId === callId,
          ),
      )!.address;
    return found.kind === 'subagent' ? found.runId : '';
  };

  it.each(['langgraph', 'native'] as const)(
    '%s：背景子代理的 MCP 反問被代答、那一輪還在跑：卡照補，開著的頁不收成失敗',
    async (loop) => {
      const rig = await open({
        loop,
        background: true,
        root: [delegation('a', true), { content: '派好了。' }, { content: '收到。' }],
        workers: {
          a: [
            { content: '問。', toolCalls: [{ name: 'elicit', id: 'e1', args: {} }] },
            { content: '好。' },
          ],
        },
      });
      rig.say();
      await until(() => rig.entered.includes('elicited'), 5000);
      expect(childLog(rig, 'e1').events.map((event) => event.type)).toContain(
        'interrupt/system-answered',
      );
      expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['e1']);
      // 不看折疊後的狀態：收掉又重開的卡最後也是 `running`。
      expect(
        rig.first.filter(
          (frame) =>
            frame.method === 'tools' &&
            frame.params.data.event === 'tool-finished' &&
            frame.params.data.tool_call_id === 'e1',
        ),
      ).toEqual([]);
      rig.gate('elicited').open();
      await settled(rig.first, 'e1');
      expect(cards(await seeded(rig.pump))).toEqual({});
    },
    20000,
  );

  it.each([
    ['langgraph', 'nag'],
    ['langgraph', 'raw_ask'],
    ['langgraph', 'question'],
    ['native', 'nag'],
    ['native', 'question'],
  ] as const)(
    '%s：背景子代理那一輪停在 %s 收掉、工具沒有結果，同一個子代理再跑一輪：補送只有新卡',
    async (loop, name) => {
      const rig = await open({
        loop,
        background: true,
        root: [delegation('a', true), { content: '派好了。' }, { content: '收到。' }],
        workers: {
          a: [
            { content: '問。', toolCalls: [{ name, id: 'q1', args: {} }] },
            { content: '再做。', toolCalls: [gateCall('x1')] },
            { content: '好。' },
          ],
        },
      });
      rig.say();
      await until(() => statusOf(rig.first, 'q1').includes('failed'), 5000);
      expect(cards(await seeded(rig.pump))).toEqual({});
      const openedAfterFailure = rig.connect();

      void rig.say2(runIdOf(rig, 'q1'), '再來').catch(() => undefined);
      await until(() => rig.entered.includes('x1'), 5000);
      expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['x1']);
      rig.gate('x1').open();
      await settled(rig.first, 'x1');
      expect(cards(await seeded(rig.pump))).toEqual({});
      expect(statusOf(openedAfterFailure, 'q1')).toEqual([]);
    },
    20000,
  );

  it.each(['langgraph', 'native'] as const)(
    '%s：前景子代理在工具本體裡停在核准種類的中斷、另一個子代理還在跑：`tool-error` 沒上線，卡照補',
    async (loop) => {
      const rig = await open({
        loop,
        root: [
          {
            content: '委派。',
            toolCalls: [...delegation('a', false).toolCalls!, ...delegation('b', false).toolCalls!],
          },
          { content: '根收工。' },
        ],
        workers: {
          a: [{ content: '升權。', toolCalls: [{ name: 'escalate', id: 'p1', args: {} }] }],
          b: [{ content: '等。', toolCalls: [gateCall('x1')] }],
        },
      });
      rig.say();
      await until(() => rig.entered.includes('x1'), 5000);
      await until(
        () => childLog(rig, 'p1').events.some((event) => event.type === 'tool/call'),
        5000,
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(Object.keys(cards(await seeded(rig.pump))).sort()).toEqual(['p1', 'x1']);
    },
    20000,
  );

  it('基座的收尾已經上線、日誌的結果還沒到：不補', async () => {
    const rig = await open({
      root: [delegation('a', false), { content: '根收工。' }],
      workers: {
        a: [{ content: '等。', toolCalls: [gateCall('held')] }, { content: '做完了。' }],
      },
    });
    rig.say();
    await started(rig.first, 'held');
    expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['held']);
    rig.gate('held').open();
    await settled(rig.first, 'held');
    expect(cards(await seeded(rig.pump))).toEqual({});
  }, 20000);

  const shapes = (frames: () => ReturnType<ReturnType<typeof reload>>, callId: string) =>
    frames().entries.flatMap((entry) =>
      entry.kind === 'tool' && entry.callId === callId
        ? [[entry.name, entry.status, entry.attribution.kind]]
        : [],
    );

  it.each(['langgraph', 'native'] as const)(
    '%s：背景子代理的工具跟委派卡同編號：重新整理與開著的頁，委派卡仍完成、面板的 meta 還在',
    async (loop) => {
      const rig = await open({
        loop,
        background: true,
        root: [delegation('a', true), { content: '派出去了。' }],
        workers: {
          a: [
            { content: '等。', toolCalls: [{ name: 'gate', id: 'call-a', args: { key: 'w' } }] },
            { content: '做完了。' },
          ],
        },
      });
      rig.say();
      await until(() => rig.entered.includes('w'), 5000);
      await rig.pump.whenIdle();
      const screen = reload(rig);
      const expected = [
        ['subagent', 'done', 'root'],
        ['gate', 'running', 'subagent'],
      ];
      await until(() => shapes(screen, 'call-a').length === 2, 5000);
      expect(shapes(screen, 'call-a')).toEqual(expected);
      expect(screen().entries.find((entry) => entry.id === 'tool-call-a')).toMatchObject({
        meta: { kind: 'background-subagent' },
      });
      expect(shapes(() => reduceAll(emptyConversation(), rig.first), 'call-a')).toEqual(expected);
      rig.gate('w').open();
      await until(() => shapes(screen, 'call-a')[1]![1] === 'done', 5000);
      expect(shapes(screen, 'call-a')[0]).toEqual(expected[0]);
    },
    20000,
  );

  it.each(['langgraph', 'native'] as const)(
    '%s：前景子代理的工具跟 root 做完的工具同編號：重新整理後 root 那張仍是完成',
    async (loop) => {
      const rig = await open({
        loop,
        root: [
          { content: '先做。', toolCalls: [{ name: 'gate', id: 'same', args: { key: 'r' } }] },
          delegation('a', false),
          { content: '根收工。' },
        ],
        workers: {
          a: [
            { content: '等。', toolCalls: [{ name: 'gate', id: 'same', args: { key: 'w' } }] },
            { content: '做完了。' },
          ],
        },
      });
      rig.gate('r').open();
      rig.say();
      await until(() => rig.entered.includes('w'), 5000);
      const screen = reload(rig);
      await until(() => shapes(screen, 'same').length === 2, 5000);
      expect(shapes(screen, 'same').map(([, status]) => status)).toEqual(['done', 'running']);
    },
    20000,
  );

  it.each(['langgraph', 'native'] as const)(
    '%s：前景子代理的工具完成之後同一個編號又在跑：補得出來',
    async (loop) => {
      const rig = await open({
        loop,
        root: [delegation('a', false), { content: '根收工。' }],
        workers: {
          a: [
            { content: '先做。', toolCalls: [{ name: 'gate', id: 'held', args: { key: 'h1' } }] },
            { content: '再做。', toolCalls: [{ name: 'gate', id: 'held', args: { key: 'h2' } }] },
            { content: '好。' },
          ],
        },
      });
      rig.say();
      await until(() => rig.entered.includes('h1'), 5000);
      rig.gate('h1').open();
      await settled(rig.first, 'held');
      rig.held.open();
      await until(() => rig.entered.includes('h2'), 5000);
      expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['held']);
    },
    20000,
  );

  it.each(['langgraph', 'native'] as const)(
    '%s：前景子代理的工具拋錯後同編號停在提問上、另一個子代理還在跑：卡照補',
    async (loop) => {
      const rig = await open({
        loop,
        root: [
          {
            content: '委派。',
            toolCalls: [...delegation('a', false).toolCalls!, ...delegation('b', false).toolCalls!],
          },
          { content: '根收工。' },
        ],
        workers: {
          a: [
            { content: '先做。', toolCalls: [{ name: 'boom', id: 'x', args: {} }] },
            { content: '再做。', toolCalls: [{ name: 'question', id: 'x', args: {} }] },
          ],
          b: [{ content: '等。', toolCalls: [gateCall('b1')] }],
        },
      });
      rig.say();
      const opened = () =>
        rig.pump.sessions
          .list()
          .flatMap((entry) => entry.log.events)
          .filter((event) => event.type === 'tool/call' && event.data.callId === 'x').length;
      await until(() => opened() === 2 && rig.entered.includes('b1'), 5000);
      expect(Object.keys(cards(await seeded(rig.pump))).sort()).toEqual(['b1', 'x']);
    },
    20000,
  );

  it.each(['langgraph', 'native'] as const)(
    '%s：root 的工具拋錯、同一輪背景子代理用同編號在跑：補得出來',
    async (loop) => {
      const rig = await open({
        loop,
        background: true,
        root: [
          { content: '先做。', toolCalls: [{ name: 'boom', id: 'x', args: {} }] },
          delegation('b', true),
          { content: '等。', toolCalls: [gateCall('r')] },
          { content: '好。' },
          { content: '收到。' },
        ],
        workers: {
          b: [
            { content: '等。', toolCalls: [{ name: 'gate', id: 'x', args: { key: 'x' } }] },
            { content: '好。' },
          ],
        },
      });
      rig.say();
      await until(() => rig.entered.includes('x') && rig.entered.includes('r'), 5000);
      expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['x']);
    },
    20000,
  );

  it('背景同編號的卡先收掉、root 的呼叫才被核准：核准那一顆照樣掛在 root', async () => {
    const rig = await open({
      background: true,
      root: [
        delegation('a', true),
        { content: '等。', toolCalls: [gateCall('r')] },
        { content: '撞。', toolCalls: [{ name: 'danger', id: 'x', args: {} }] },
        { content: '好。' },
        { content: '收到。' },
      ],
      workers: {
        a: [
          { content: '等。', toolCalls: [{ name: 'gate', id: 'x', args: { key: 'x' } }] },
          { content: '好。' },
        ],
      },
    });
    rig.say();
    await until(() => rig.entered.includes('x') && rig.entered.includes('r'), 5000);
    rig.gate('r').open();
    await until(() => rig.pump.awaitingInput, 5000);
    rig.gate('x').open();
    await settled(rig.first, 'x');
    await rig.pump.submit({
      kind: 'resume',
      interruptId: rig.pump.pendings[0]!.interruptId,
      response: { decisions: [{ type: 'approve' }] },
    });
    await rig.pump.whenIdle();
    const approved = rig.first.find(
      (frame) => frame.method === 'tools' && frame.params.data.event === 'tool-approved',
    );
    expect(approved?.params.namespace).toEqual([]);
  }, 20000);

  it('按停收回：本體開始過的委派卡與沒起跑的卡，碼與紅字各照各的', async () => {
    const rig = await open({
      root: [
        {
          content: '委派並動手。',
          toolCalls: [...delegation('a', false).toolCalls!, { name: 'danger', id: 'r1', args: {} }],
        },
        { content: '根收工。' },
      ],
      workers: { a: [{ content: '動手。', toolCalls: [{ name: 'danger', id: 'd1', args: {} }] }] },
    });
    rig.say();
    await until(() => rig.pump.awaitingInput, 5000);
    await rig.pump.whenIdle();
    await rig.pump.cancel();
    await rig.pump.whenIdle();
    const card = (callId: string) =>
      toolEntries(rig.first).find((entry) => entry.callId === callId)!;
    await until(() => card('call-a').status === 'failed' && card('r1').status === 'failed', 5000);
    expect([card('call-a').errorCode, card('r1').errorCode]).toEqual([
      TOOL_ABORTED,
      TOOL_ABORTED_BEFORE_DISPATCH,
    ]);
    expect([card('call-a').error, card('r1').error]).toEqual([
      TOOL_ABORTED_TEXT,
      TOOL_ABORTED_BEFORE_DISPATCH_TEXT,
    ]);
  }, 20000);

  it('背景同一輪兩張卡都沒有結果：兩張都收成失敗、都不補', async () => {
    const rig = await open({
      background: true,
      root: [delegation('a', true), { content: '派好了。' }],
      workers: {
        a: [{ content: '等。', toolCalls: [gateCall('a1'), gateCall('a2')] }, { content: '完。' }],
      },
    });
    rig.say();
    await started(rig.first, 'a1', 'a2');
    await until(() => rig.entered.length === 2, 5000);
    childLog(rig, 'a1').append('turn/end', {});
    await until(() => ['a1', 'a2'].every((id) => statusOf(rig.first, id).includes('failed')), 5000);
    expect(cards(await seeded(rig.pump))).toEqual({});
  }, 20000);

  it('兩個前景子代理停在核准點、按停：兩張都不再補', async () => {
    const worker = (id: string): readonly ScriptedTurn[] => [
      { content: '動手。', toolCalls: [{ name: 'danger', id, args: {} }] },
    ];
    const rig = await open({
      root: [
        {
          content: '委派。',
          toolCalls: [...delegation('a', false).toolCalls!, ...delegation('b', false).toolCalls!],
        },
        { content: '根收工。' },
      ],
      workers: { a: worker('d1'), b: worker('d2') },
    });
    rig.say();
    await until(() => rig.pump.pendings.length === 2, 5000);
    await rig.pump.whenIdle();
    expect(Object.keys(cards(await seeded(rig.pump))).sort()).toEqual(['d1', 'd2']);
    await rig.pump.cancel();
    await rig.pump.whenIdle();
    expect(cards(await seeded(rig.pump))).toEqual({});
  }, 20000);

  it.each([
    ['langgraph', 'gate', 'done'],
    ['langgraph', 'crash', 'failed'],
    ['native', 'gate', 'done'],
    ['native', 'crash', 'failed'],
  ] as const)(
    '%s：兩張卡的收尾（%s）都上線了、結果都還沒到：兩張都不補',
    async (loop, name, status) => {
      const call = (id: string) => ({ name, id, args: name === 'gate' ? { key: id } : {} });
      const rig = await open({
        loop,
        root: [delegation('a', false), { content: '根收工。' }],
        workers: {
          a: [{ content: '做。', toolCalls: [call('held1'), call('held2')] }, { content: '好。' }],
        },
      });
      rig.gate('held1').open();
      rig.gate('held2').open();
      rig.say();
      await until(
        () => ['held1', 'held2'].every((id) => statusOf(rig.first, id).includes(status)),
        5000,
      );
      expect(cards(await seeded(rig.pump))).toEqual({});
    },
    20000,
  );

  it.each([
    ['做完', 'boom'],
    ['沒被呼叫到', 'nope'],
    ['停在核准點被按停收回', 'danger'],
  ])(
    '背景的卡在跑、root 同編號的呼叫%s：開著的頁背景那張不被收掉，做完照樣翻成完成',
    async (_ending, name) => {
      const rig = await open({
        background: true,
        root: [
          delegation('a', true),
          { content: '等。', toolCalls: [gateCall('r')] },
          { content: '撞。', toolCalls: [{ name, id: 'x', args: {} }] },
          { content: '好。' },
          { content: '收到。' },
        ],
        workers: {
          a: [
            { content: '等。', toolCalls: [{ name: 'gate', id: 'x', args: { key: 'x' } }] },
            { content: '好。' },
          ],
        },
      });
      const inner = () =>
        toolEntries(rig.first)
          .filter((entry) => entry.attribution.kind === 'subagent')
          .map((entry) => entry.status);
      rig.say();
      await until(() => rig.entered.includes('x') && rig.entered.includes('r'), 5000);
      rig.gate('r').open();
      if (name === 'danger') {
        await until(() => rig.pump.awaitingInput, 5000);
        await rig.pump.cancel();
      }
      await rig.pump.whenIdle();
      expect(inner()).toEqual(['running']);
      rig.gate('x').open();
      await until(() => inner()[0] === 'done', 5000);
    },
    20000,
  );
});
