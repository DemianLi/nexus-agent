/**
 * 開線時補送子代理還開著的工具卡（#4371）：真的組裝、真的 `ThreadPump`。
 *
 * 主對話歷史只折 root 日誌，子代理的卡只在即時那一刻廣播；不補的話重新整理之後卡就不見、收完也不回來。
 *
 * 開線補送的那一批是同步排進佇列的，抽線之前就中止訊號，讀到的恰好是那一批，不靠時間。
 *
 * **零憑證、零外部連線**：模型是 `ScriptedChatModel`。
 */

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
  /** 進到 `gate` 本體的呼叫。 */
  const entered: string[] = [];
  const gate = (key: string) => {
    const found = gates.get(key) ?? latch();
    gates.set(key, found);
    return found;
  };
  /** 本體回了、日誌的 `tool/result` 還沒寫的那一段：只有 key 是 `held` 的呼叫會停在這裡。 */
  const held = latch();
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
              // 同一步兩顆要能同時在跑，「同一個子代理多張卡」才擺得出來。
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
          if (exec.callId === 'held') await held.wait;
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
  /** 開一條一直抽著的下行。 */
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
    held,
    /** 不等這一輪跑完：卡在工具上的輪要放行才收。 */
    say() {
      void pump.submit({ kind: 'message', text: '開始' }).catch(() => undefined);
    },
    close: async () => {
      for (const one of gates.values()) one.open();
      held.open();
      pump.close();
      for (const line of lines) line.abort();
      await Promise.all(draining);
      detach();
      await built.dispose();
    },
  });
  return running;
}

/** 這一刻新開一條下行，它被補送的那一批。 */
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

/**
 * 重新整理：新開一條下行、讀主對話歷史，照 web 的順序折（先歷史、再線上排著的）。回目前的畫面，每次呼叫都重折到最新。
 */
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

/** 那一批裡的工具卡：`callId` → 掛的 namespace。 */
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
    // root 那一輪先收掉：背景子代理不屬於它，卡要留著。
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
    // 蓋的是新號：比同一批裡排在前面的都大，折疊器照號丟的規則不會丟掉它。
    const seqs = batch.map((frame) => frame.seq!);
    expect(seqs.every(Number.isInteger)).toBe(true);
    expect(seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]!)).toBe(true);

    // 開線之後、client 折之前工具就收掉了：補送那顆先到、收尾那顆後到，結果是收掉、一張。
    const late = rig.connect();
    rig.gate('a1').open();
    await settled(rig.first, 'a1');
    await settled(late, 'a1');
    expect(statusOf(late, 'a1')).toEqual(['done']);
    // 收尾那顆掛在開卡的同一個地方。
    const finished = late.find(
      (frame) =>
        frame.method === 'tools' &&
        frame.params.data.event === 'tool-finished' &&
        frame.params.data.tool_call_id === 'a1',
    )!;
    expect(finished.params).toMatchObject({ namespace: liveStart.params.namespace });

    // 剛收掉：之後開的線不補它。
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
      // 前景子代理的歸屬靠即時那顆帶 namespace 的 `task` 開卡，歷史沒有，重新整理後是「未歸屬」。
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
    // root 收掉之後開的線照樣拿得到：背景子代理不屬於 root 的輪。
    expect(Object.keys(cards(await seeded(rig.pump)))).toEqual(['a1']);

    // pump 關掉之後開的線不補。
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
    // 每一張都認得回自己那個子代理。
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

  it('基座的收尾已經上線、日誌的結果還沒到：不補，不然那張卡永遠停在執行中', async () => {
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
    // 本體回了、`tool/result` 還卡在外層：線上已經看它收完。
    expect(cards(await seeded(rig.pump))).toEqual({});
  }, 20000);
});
