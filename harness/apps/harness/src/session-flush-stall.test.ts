/**
 * 會話日誌的 flush 一直不回時（[#4408](https://github.com/DemianLi/nexus-agent/issues/4408)）：一輪之中的四個等待點
 * （叫模型前、送出請求前、動工具前、核准接回前）按停止當場收尾，期限到了當成 flush 失敗。
 *
 * 產品路徑：真的 `createNexusAgent`、真的 `createWireHandler`、真的 `attachSessionPersistence` 與 stdio MCP server，
 * 掛住的只有存檔那一側的 `flush`。量工具有沒有動手的是 **server 那一側收到幾次 `tools/call`**。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemorySaver } from '@langchain/langgraph';
import { attachSessionPersistence, SESSION_FLUSH_DEADLINE_MS } from '@nexus/core';
import type { PluginEntry, SessionEvent, SessionRegistry, SessionStore } from '@nexus/core';
import {
  emptyConversation,
  isApprovalPending,
  reduceConversation,
  uniformDecisions,
} from '@nexus/wire';
import type { ConversationState, Event } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createNexusAgent } from './agent-factory.js';
import type { CreateNexusAgentOptions } from './agent-factory.js';
import { emptyCommandPoint, TEST_OWNER_AUTH, until, wireClientOver } from './fixtures.js';
import { mcpRows, stdioConnection } from './mcp-rows.fixture.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedTurn } from './scripted-model.js';
import { composeAttachSessions } from './session-attach.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { ThreadPump } from './thread-pump.js';
import type { TurnClock } from './turn-clock.js';
import { createWireHandler } from './wire-handler.js';

const temps = useTempDirs();
const SERVER = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));
const THREAD = 'flush-stall';
const RECORD = 'mcp__crm__record_order';

const poll = (predicate: () => boolean) => until(predicate, 20_000);
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Point = 'model' | 'dispatch' | 'tool' | 'resume';
type Loop = {
  readonly label: string;
  readonly agentLoop: 'langgraph' | 'native';
  readonly historySource?: CreateNexusAgentOptions['historySource'];
};

const LANGGRAPH: Loop = { label: 'langgraph', agentLoop: 'langgraph' };
const NATIVE: Loop = { label: 'native', agentLoop: 'native' };
/** native 而歷史不從日誌推：送出前那一次走 callback，不走 `preRecordRequestSnapshot`。 */
const NATIVE_STATE: Loop = { label: 'native／state', agentLoop: 'native', historySource: 'state' };

const CELLS: readonly { point: Point; loop: Loop }[] = [
  ...(['model', 'dispatch', 'tool', 'resume'] as const).flatMap((point) =>
    [LANGGRAPH, NATIVE].map((loop) => ({ point, loop })),
  ),
  { point: 'dispatch', loop: NATIVE_STATE },
];

/** 這一份寫到哪裡起 flush 掛住。`model` 是第一個檢查點，`dispatch` 要等 `model/start` 寫下。 */
const REACHED: Record<Point, (events: readonly SessionEvent[]) => boolean> = {
  model: (events) => events.some((event) => event.type === 'turn/start'),
  dispatch: (events) => events.some((event) => event.type === 'model/start'),
  tool: (events) => events.some((event) => event.type === 'tool/call'),
  resume: () => true,
};

/** 存檔替身：`armed` 之後、寫到 `reached` 說的那一步起，`flush` 不 resolve，直到放開。 */
function stallingStore() {
  const gate = {
    armed: false,
    reached: (_id: string, _events: readonly SessionEvent[]): boolean => false,
  };
  let waiting: { resolve: () => void; reject: (error: Error) => void }[] = [];
  let stalled = 0;
  const never = () => Promise.reject(new Error('協調器不該讀'));
  const store: SessionStore = {
    list: never,
    open: never,
    resume: never,
    create(header) {
      const events: SessionEvent[] = [];
      return {
        append: (batch) => {
          events.push(...batch);
          return Promise.resolve();
        },
        flush: () => {
          if (!gate.armed || !gate.reached(header.id, events)) return Promise.resolve();
          stalled += 1;
          return new Promise<void>((resolve, reject) => waiting.push({ resolve, reject }));
        },
        close: () => Promise.resolve(),
      };
    },
  };
  const settle = (error?: Error): void => {
    gate.armed = false;
    for (const one of waiting) {
      if (error === undefined) one.resolve();
      else one.reject(error);
    }
    waiting = [];
  };
  return { store, gate, stalled: () => stalled, settle };
}

function workerHost(model: ScriptedChatModel): PluginEntry {
  return {
    plugin: {
      name: 'worker-host',
      apply(registry) {
        registry.subagents.register({
          name: 'worker',
          description: '幹活的。',
          systemPrompt: '你是 worker。',
          model: model as never,
        });
      },
    },
  };
}

const ORDER: ScriptedTurn = {
  content: '登記。',
  toolCalls: [{ name: RECORD, id: 'order-call', args: { item: '螺絲' } }],
};
const DONE: ScriptedTurn = { content: '收工。' };

async function open(options: {
  loop: Loop;
  approval: 'ask' | 'allow';
  turns?: readonly ScriptedTurn[];
  worker?: ScriptedChatModel;
  turnClock?: TurnClock;
}) {
  const callLog = join(temps.tempDir('nexus-flush-calls-'), 'calls.log');
  const rows = await mcpRows({
    serverName: 'crm',
    connection: stdioConnection(SERVER, { FIXTURE_CALL_LOG: callLog }),
    approval: { default: options.approval },
  });
  const model = new ScriptedChatModel({ turns: options.turns ?? [ORDER, DONE, DONE] });
  const { agentLoop, historySource } = options.loop;
  const built = await createNexusAgent({
    model,
    agentLoop,
    ...(historySource !== undefined && { historySource }),
    checkpointer: new MemorySaver(),
    plugins: [...rows, ...(options.worker === undefined ? [] : [workerHost(options.worker)])],
  });
  const disk = stallingStore();
  const warnings: string[] = [];
  let sessions: SessionRegistry | undefined;
  const handler = createWireHandler({
    auth: TEST_OWNER_AUTH,
    agentLoop,
    warn: (line) => warnings.push(line),
    ...(options.turnClock !== undefined && { turnClock: options.turnClock }),
    createAgent: async () => ({
      agent: built.agent,
      commands: emptyCommandPoint(),
      attachSessions: (registry, port) => {
        sessions = registry;
        return composeAttachSessions(built)(registry, port);
      },
      attachPersistence: (registry) => attachSessionPersistence(registry, disk.store),
      dispose: built.dispose,
    }),
  });
  const client = wireClientOver(handler, 'http://flush-stall.test');
  const events = await client.openEvents(THREAD);
  const frames: Event[] = [];
  let state: ConversationState = emptyConversation();
  const draining = (async () => {
    for (;;) {
      const next = await events.next();
      if (next.done === true) return;
      frames.push(next.value);
      state = reduceConversation(state, next.value);
    }
  })();
  const root = (): readonly SessionEvent[] => sessions?.root.events ?? [];
  const ends = () =>
    root().filter((event) => event.type === 'turn/end' || event.type === 'turn/failed');
  return {
    client,
    model,
    disk,
    warnings,
    root,
    ends,
    state: () => state,
    every: (): readonly SessionEvent[] =>
      sessions?.list().flatMap((entry) => [...entry.log.events]) ?? [],
    frames: (): readonly Event[] => frames,
    /** root 的收尾 frame 到畫面幾顆。 */
    closings: () =>
      frames.filter(
        (frame) =>
          frame.method === 'lifecycle' &&
          frame.params.namespace.length === 0 &&
          ['completed', 'failed'].includes((frame.params.data as { event: string }).event),
      ),
    calls: () =>
      existsSync(callLog) ? readFileSync(callLog, 'utf8').split('\n').filter(Boolean) : [],
    close: async () => {
      disk.settle();
      await handler.close();
      await draining.catch(() => undefined);
    },
  };
}

type Session = Awaited<ReturnType<typeof open>>;

/** 送一句話，走到那個等待點掛住為止。`resume` 這一格先走到核准卡，再掛住、按允許。 */
async function reach(session: Session, point: Point): Promise<void> {
  const { client, disk } = session;
  disk.gate.reached = (id, events) => id === THREAD && REACHED[point](events);
  disk.gate.armed = point !== 'resume';
  await client.runStart(THREAD, '登記');
  if (point === 'resume') {
    await poll(() => session.state().pendings.some(isApprovalPending));
    const approval = session.state().pendings.find(isApprovalPending)!;
    disk.gate.armed = true;
    await client.inputRespond(THREAD, {
      namespace: [...approval.namespace],
      interrupt_id: approval.interruptId,
      response: uniformDecisions(approval, 'approve'),
    });
  }
  await poll(() => disk.stalled() > 0);
}

const approvalFor = (point: Point) => (point === 'resume' ? 'ask' : 'allow');

afterEach(() => {
  vi.useRealTimers();
});

describe('flush 不回時按停止', () => {
  it.each(CELLS)(
    '$point $loop.label：不等 flush 就以 aborted 收尾，工具不執行',
    async ({ point, loop }) => {
      const session = await open({ loop, approval: approvalFor(point) });
      try {
        await reach(session, point);
        const before = session.closings().length;
        const ended = session.ends().length;
        await session.client.runCancel(THREAD);
        await poll(() => session.ends().length > ended && session.closings().length > before);
        expect(session.ends().at(-1)).toMatchObject({
          type: 'turn/end',
          data: { reason: { kind: 'aborted', cause: { kind: 'user' } } },
        });
        expect(session.calls()).toEqual([]);
        if (point === 'model' || point === 'dispatch') {
          expect(session.model.prompts).toHaveLength(0);
        }
        if (point === 'model') {
          // 停在叫模型前就收：沒送出去的請求不寫快照。少了這一處，送出前那一次照樣接得住停止，只差這兩顆。
          const types = session.root().map((event) => event.type);
          expect(types).not.toContain('request/system');
          expect(types).not.toContain('request/header');
        }
        if (point === 'resume') {
          expect(session.state().pendings.filter(isApprovalPending)).toEqual([]);
          expect(session.root().filter((event) => event.type === 'approval/decided')).toHaveLength(
            1,
          );
        }
        if (point === 'resume' || point === 'tool') {
          expect(session.root().filter((event) => event.type === 'tool/result')).toHaveLength(1);
        }

        // flush 還沒恢復：下一句同樣停得掉。
        const stalledBefore = session.disk.stalled();
        const second = session.ends().length;
        await session.client.runStart(THREAD, '第二句');
        await poll(() => session.disk.stalled() > stalledBefore);
        await session.client.runCancel(THREAD);
        await poll(() => session.ends().length > second);
        expect(session.ends().at(-1)).toMatchObject({
          data: { reason: { kind: 'aborted' } },
        });

        // 恢復之後：晚回來的那幾次不補跑，下一句正常跑完。
        session.disk.settle();
        await pause(100);
        expect(session.calls()).toEqual([]);
        const third = session.ends().length;
        await session.client.runStart(THREAD, '第三句');
        await poll(() => session.ends().length > third);
        const last = session.ends().at(-1)!;
        expect(last.type).toBe('turn/end');
        expect((last.data as { reason?: unknown }).reason).toBeUndefined();
        // 模型還沒被叫過的那兩格，腳本的工具呼叫留到這一句才用掉。
        expect(session.calls()).toHaveLength(point === 'model' || point === 'dispatch' ? 1 : 0);
      } finally {
        await session.close();
      }
    },
    60_000,
  );

  it('一輪的時鐘到點走同一個訊號：以 aborted 收尾，原因是時鐘', async () => {
    const session = await open({
      loop: LANGGRAPH,
      approval: 'allow',
      turnClock: { timeoutMs: 1_500 },
    });
    try {
      await reach(session, 'tool');
      await poll(() => session.ends().length === 1);
      expect(session.ends()[0]).toMatchObject({
        data: { reason: { kind: 'aborted', cause: { kind: 'hook' } } },
      });
      expect(session.calls()).toEqual([]);
    } finally {
      await session.close();
    }
  }, 60_000);
});

describe('flush 不回到期限', () => {
  /** 假計時器照真實時間走，需要時一次快轉一個期限。 */
  const fakeClock = () =>
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
  /** 快轉到下一個期限：先確認這一次等待已經開始（`stalled` 到了第 `waits` 次）。 */
  async function expire(session: Session, waits: number): Promise<void> {
    await poll(() => session.disk.stalled() >= waits);
    await vi.advanceTimersByTimeAsync(SESSION_FLUSH_DEADLINE_MS + 10);
  }
  const stalledLines = (session: Session) =>
    session.warnings.filter((line) => line.includes(THREAD) && line.includes('寫不進磁碟'));

  it.each(CELLS)(
    '$point $loop.label：當成 flush 失敗收，工具不執行，晚到的失敗沒有人漏接',
    async ({ point, loop }) => {
      fakeClock();
      const session = await open({ loop, approval: approvalFor(point) });
      try {
        await reach(session, point);
        const ended = session.ends().length;
        // 一次到期之後同一輪還會再等幾次：接回前→動工具前→下一次叫模型前。
        const waits = { model: 1, dispatch: 1, tool: 2, resume: 3 }[point];
        for (let wait = 1; wait <= waits; wait += 1) {
          expect(session.ends()).toHaveLength(ended);
          await expire(session, wait);
        }
        await poll(() => session.ends().length > ended);

        const end = session.ends().at(-1)!;
        expect(end.type).toBe('turn/failed');
        expect(end.data).toMatchObject({ error: { code: 'UNKNOWN' } });
        expect((end.data as { message: string }).message).toContain('寫不進磁碟');
        expect(session.calls()).toEqual([]);
        expect(stalledLines(session)).toHaveLength(waits);
        if (point === 'model' || point === 'dispatch') {
          expect(session.model.prompts).toHaveLength(0);
        } else {
          const result = session.root().find((event) => event.type === 'tool/result');
          expect(result?.data).toMatchObject({ isError: true });
          const said = JSON.stringify(result?.data);
          expect(said).toContain('寫不進磁碟');
          expect(said).not.toContain('超時');
          expect((result?.data as { error?: unknown }).error).toBeUndefined();
        }
        if (point === 'resume') {
          expect(session.state().pendings.filter(isApprovalPending)).toEqual([]);
          expect(session.root().filter((event) => event.type === 'approval/decided')).toHaveLength(
            1,
          );
        }

        session.disk.settle(new Error('磁碟滿了'));
        await pause(200);
        expect(session.calls()).toEqual([]);
      } finally {
        await session.close();
      }
    },
    60_000,
  );
});

describe('前景子代理卡在自己的等待點', () => {
  const DELEGATE: ScriptedTurn = {
    content: '委派。',
    toolCalls: [{ name: 'task', args: { description: '登記', subagent_type: 'worker' } }],
  };
  const cells = (['model', 'dispatch', 'tool'] as const).flatMap((point) =>
    [LANGGRAPH, NATIVE].map((loop) => ({ point, loop })),
  );

  it.each(cells)(
    '$point $loop.label：期限到了整輪照樣收得了尾，工具不執行',
    async ({ point, loop }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      const session = await open({
        loop,
        approval: 'allow',
        turns: [DELEGATE, DONE],
        worker: new ScriptedChatModel({ turns: [ORDER, DONE] }),
      });
      try {
        const reached =
          point === 'model' ? (e: readonly SessionEvent[]) => e.length > 0 : REACHED[point];
        session.disk.gate.reached = (id, events) => id !== THREAD && reached(events);
        session.disk.gate.armed = true;
        await session.client.runStart(THREAD, '委派');
        // 掛住的只有子代理那一份；動工具前那一格之後，子代理下一次叫模型前還會再等一次。
        for (let wait = 1; wait <= (point === 'tool' ? 2 : 1); wait += 1) {
          await poll(() => session.disk.stalled() >= wait);
          await vi.advanceTimersByTimeAsync(SESSION_FLUSH_DEADLINE_MS + 10);
        }
        await poll(() => session.ends().length === 1);
        expect(session.calls()).toEqual([]);
        expect(JSON.stringify(session.every())).toContain('寫不進磁碟');
        session.disk.settle(new Error('磁碟滿了'));
        await pause(200);
        expect(session.calls()).toEqual([]);
      } finally {
        await session.close();
      }
    },
    60_000,
  );

  it.each(cells)(
    '$point $loop.label：按停止整輪照樣收尾',
    async ({ point, loop }) => {
      const session = await open({
        loop,
        approval: 'allow',
        turns: [DELEGATE, DONE],
        worker: new ScriptedChatModel({ turns: [ORDER, DONE] }),
      });
      try {
        // 子代理那一份沒有 `turn/start`：有任何事件就算到了第一個檢查點。
        const reached =
          point === 'model' ? (e: readonly SessionEvent[]) => e.length > 0 : REACHED[point];
        session.disk.gate.reached = (id, events) => id !== THREAD && reached(events);
        session.disk.gate.armed = true;
        await session.client.runStart(THREAD, '委派');
        await poll(() => session.disk.stalled() > 0);
        await session.client.runCancel(THREAD);
        await poll(() => session.ends().length === 1 && session.closings().length === 1);
        expect(session.ends()[0]).toMatchObject({
          type: 'turn/end',
          data: { reason: { kind: 'aborted', cause: { kind: 'user' } } },
        });
        expect(session.calls()).toEqual([]);
        // 子代理那一層正常收尾、不往外拋：拋的話畫面會收到一顆 `tool-error`。
        expect(
          session
            .frames()
            .filter(
              (frame) =>
                frame.method === 'tools' &&
                (frame.params.data as { event: string }).event === 'tool-error',
            ),
        ).toEqual([]);
        session.disk.settle(new Error('磁碟滿了'));
        // 沒接住的 rejection 由 vitest 收，會讓整個檔紅。
        await pause(200);
        expect(session.calls()).toEqual([]);
      } finally {
        await session.close();
      }
    },
    60_000,
  );
});

describe('沒有接回前的落盤點', () => {
  it('`ThreadPump` 沒給 `setFlushBeforeResume`：照樣接回，不記警告', async () => {
    const callLog = join(temps.tempDir('nexus-flush-calls-'), 'calls.log');
    const rows = await mcpRows({
      serverName: 'crm',
      connection: stdioConnection(SERVER, { FIXTURE_CALL_LOG: callLog }),
    });
    const built = await createNexusAgent({
      model: new ScriptedChatModel({ turns: [ORDER, DONE] }),
      checkpointer: new MemorySaver(),
      plugins: [...rows],
    });
    const warnings: string[] = [];
    const pump = new ThreadPump(
      built.agent,
      THREAD,
      undefined,
      undefined,
      undefined,
      undefined,
      (line) => warnings.push(line),
    );
    const detach = built.attachSession(pump.sessions);
    try {
      await pump.submit({ kind: 'message', text: '登記' });
      await poll(() => pump.awaitingInput);
      await pump.whenIdle();
      await pump.submit({
        kind: 'resume',
        interruptId: pump.pendings[0]!.interruptId,
        response: { decisions: [{ type: 'approve' }] },
      });
      await pump.whenIdle();
      expect(readFileSync(callLog, 'utf8').split('\n').filter(Boolean)).toEqual(['record_order']);
      expect(warnings).toEqual([]);
    } finally {
      pump.close();
      detach();
      await built.dispose();
    }
  }, 60_000);
});
