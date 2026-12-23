import { tool } from '@langchain/core/tools';
import { interrupt, MemorySaver } from '@langchain/langgraph';
import type { PluginEntry } from '@nexus/core';
import { zodTool } from '@nexus/tools';
import { APPROVAL_INTERRUPT_KIND } from '@nexus/core';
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
            name: 'ask',
            description: '停下來問。',
            schema: z.object({}),
            metadata: { concurrencySafe: true },
          }),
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
        // `exec.interrupt` 是兩個 loop 都接得住的停住路徑；上面的 `ask` 直接呼叫 LangGraph 的 `interrupt()`，native 不支援。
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
            if (exec.callId === 'held') await heldResult.wait;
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
    // 沒指定 loop 的照環境的預設（完整一輪另以 native 整套跑一次）；指定了的釘死。
    ...(options.loop !== undefined && { agentLoop: options.loop }),
    ...(options.loop !== 'native' && { checkpointer: new MemorySaver() }),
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
      workers: { a: [{ content: '問。', toolCalls: [{ name: 'ask', id: 'q1', args: {} }] }] },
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
      // native 要等整批呼叫都回來才發 `tool-suspended`，另一個子代理還在跑時線上沒有那一顆。
      await until(
        () =>
          rig.entered.includes('x1') &&
          rig.first.some(
            (frame) =>
              frame.method === 'tools' &&
              (loop === 'native'
                ? frame.params.data.tool_call_id === 'q1'
                : frame.params.data.event === 'tool-suspended'),
          ),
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
    ['langgraph', 'ask'],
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
});
