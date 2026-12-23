import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import type { PluginEntry } from '@nexus/core';
import { emptyConversation, reduceAll, reduceConversation } from '@nexus/wire';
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
        registry.approvals.gate((exec, next) =>
          exec.name === 'danger' ? { kind: 'ask', reason: '危險' } : next(),
        );
        registry.events.on('tools/execute', async (exec, next) => {
          const result = await next();
          if (exec.callId === 'held') await heldResult.wait;
          return result;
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
    checkpointer: new MemorySaver(),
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
});
