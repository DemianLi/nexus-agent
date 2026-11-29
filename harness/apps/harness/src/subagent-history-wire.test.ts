/**
 * 背景子代理自己那份對話的歷史（[#871](https://github.com/DemianLi/nexus-agent/issues/871)）：真的組裝、真的 wire handler，
 * 折進 `@nexus/wire` 的折疊器，看畫面拿到什麼。
 *
 * 要釘的事：人對子代理說的話（派出去那句與之後 `subagent.send` 的）、子代理自己的工具卡與回覆都讀得到，而且是**獨立**的一條對話
 * （不混進主對話）；找不到一律 `subagent_not_found`（編號長得不對、不是這條 thread 的、沒有這份日誌）；thread 沒載入時不建 agent，
 * 讀落盤的那份。
 *
 * **零憑證、零外部連線**：模型是 `ScriptedChatModel`。
 */

import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AIMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { SESSION_LOG_FORMAT_VERSION, toLoggedMessage } from '@nexus/core';
import type { PluginEntry, SessionEvent } from '@nexus/core';
import {
  createWireClient,
  emptyConversation,
  reduceAll,
  sessionStatsOf,
  subagentHistoryPath,
  tokenUsageOf,
  UNFINISHED_TOOL_TEXT,
} from '@nexus/wire';
import type { ConversationEntry, ConversationState, Event } from '@nexus/wire';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createNexusAgent } from './agent-factory.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import { emptyCommandPoint, loopbackRequest, TEST_BROWSER_AUTH } from './fixtures.js';
import { openJsonlSessionStore, sessionPathsIn } from './jsonl-session-store.js';
import { readStoredSubagentSession } from './session-list.js';
import { ScriptedChatModel } from './scripted-model.js';
import { createWireHandler } from './wire-handler.js';
import type { WireHandler, WireHandlerOptions } from './wire-handler.js';
import { composeAttachSessions } from './session-attach.js';

let dir: string;
const opened: WireHandler[] = [];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nexus-subagent-history-'));
});
afterEach(async () => {
  for (const handler of opened.splice(0)) await handler.close();
  await rm(dir, { recursive: true, force: true });
});

async function until(predicate: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('等太久了');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/** 落盤夾具的一顆事件，`seq` 由寫的順序給。 */
type Draft = Omit<SessionEvent, 'seq'>;

function humans(state: ConversationState): string[] {
  return state.entries.flatMap((entry) => (entry.kind === 'human' ? [entry.text] : []));
}
function kinds(entries: readonly ConversationEntry[]): string[] {
  return entries.map((entry) => (entry.kind === 'tool' ? `tool:${entry.name}` : entry.kind));
}

async function assemble(extra: Partial<WireHandlerOptions> = {}) {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const worker: PluginEntry = {
    plugin: {
      name: 'worker-host',
      apply(registry) {
        registry.subagents.register({
          name: 'worker',
          description: '幹活的。',
          systemPrompt: '你是 worker。',
          model: new ScriptedChatModel({
            turns: [
              { content: '先等閘門。', toolCalls: [{ name: 'gate', id: 'w-gate', args: {} }] },
              { content: '做完了。', usage: { inputTokens: 5, outputTokens: 2 } },
              { content: '第二次也做完了。' },
            ],
          }) as never,
        });
        registry.tools.register(
          tool(async () => (await gate, '放行了'), {
            name: 'gate',
            description: '等放行。',
            schema: z.object({}),
          }),
        );
      },
    },
  };
  const warnings: string[] = [];
  const built = await createNexusAgent({
    model: new ScriptedChatModel({
      turns: [
        {
          content: '委派。',
          toolCalls: [
            {
              name: 'subagent',
              id: 'root-call',
              args: { description: '幹活', subagent_type: 'worker', run_in_background: true },
            },
          ],
        },
        { content: '派出去了，等通知。' },
      ],
    }),
    checkpointer: new MemorySaver(),
    plugins: [worker],
    backend: new ContainedFilesystemBackend({ rootDir: dir, mode: 'workspace-write' }),
    backgroundSubagents: {},
  });
  let created = 0;
  const handler = createWireHandler({
    auth: TEST_BROWSER_AUTH,
    warn: (message) => warnings.push(message),
    createAgent: async () => {
      created += 1;
      return {
        agent: built.agent,
        commands: emptyCommandPoint(),
        dispose: () => built.dispose(),
        attachSessions: composeAttachSessions(built),
      };
    },
    ...extra,
  });
  opened.push(handler);
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit) =>
    handler.handle(loopbackRequest(input as string, init));
  const client = createWireClient({ baseUrl: 'http://history.test', fetch: fetchImpl });

  /** 派出去，等狀態投影出現那顆子代理，回它的編號（此刻它卡在 gate 上）。 */
  async function dispatch(): Promise<string> {
    const frames: Event[] = [];
    const line = new AbortController();
    const stream = await client.openEvents('t1', { signal: line.signal });
    void (async () => {
      try {
        for await (const frame of stream) frames.push(frame);
      } catch {
        // 中止收線。
      }
    })();
    await client.runStart('t1', '委派');
    const status = () => reduceAll(emptyConversation(), frames).subagentStatus ?? {};
    await until(() => Object.keys(status()).length > 0);
    line.abort();
    return Object.keys(status())[0]!;
  }
  return { client, fetchImpl, release, warnings, created: () => created, dispatch };
}

async function folded(
  client: ReturnType<typeof createWireClient>,
  runId: string,
): Promise<ConversationState> {
  const outcome = await client.subagentHistory('t1', runId);
  if (outcome.kind !== 'ok') throw new Error(`讀不到：${outcome.message}`);
  return reduceAll(emptyConversation(), outcome.result.events);
}

/** 歷史是一次性的 GET：條件還沒成立就隔一下重讀。 */
async function foldedUntil(
  client: ReturnType<typeof createWireClient>,
  runId: string,
  ready: (state: ConversationState) => boolean,
): Promise<ConversationState> {
  const start = Date.now();
  for (;;) {
    const state = await folded(client, runId);
    if (ready(state)) return state;
    if (Date.now() - start > 5000) throw new Error('歷史等太久了');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function aiTexts(state: ConversationState): string[] {
  return state.entries.flatMap((entry) => (entry.kind === 'ai' ? [entry.text] : []));
}

describe('背景子代理自己的歷史', () => {
  it('載入著的 thread：派出去那句、工具卡、回覆與之後 subagent.send 的人話都在，而且不混進主對話', async () => {
    const rig = await assemble();
    const runId = await rig.dispatch();
    try {
      // 子代理還卡在 gate 上：已經有派給它的那句與正在跑的工具卡。
      const running = await folded(rig.client, runId);
      expect(kinds(running.entries)).toEqual(['human', 'ai', 'tool:gate']);
      expect(humans(running)).toHaveLength(1);
      expect(humans(running)[0]).toMatch(/^幹活/);
    } finally {
      rig.release();
    }

    // 做完：收尾的回覆在。
    const done = await foldedUntil(rig.client, runId, (state) =>
      aiTexts(state).includes('做完了。'),
    );
    expect(aiTexts(done)).toContain('做完了。');
    expect(tokenUsageOf(done.projections)).toEqual({
      inputTokens: 5,
      outputTokens: 2,
      uncachedInputTokens: 5,
    });
    expect(sessionStatsOf(done.projections)).toMatchObject({ steps: 2 });
    expect(done.subagentProjections).toEqual({});
    expect(done.entries.find((entry) => entry.kind === 'tool')).toMatchObject({
      name: 'gate',
      status: 'done',
    });

    // 人對它說話：進它自己那份，不進主對話。
    expect(await rig.client.subagentSend('t1', runId, '再做一次')).toMatchObject({
      type: 'success',
    });
    const again = await foldedUntil(rig.client, runId, (state) =>
      aiTexts(state).includes('第二次也做完了。'),
    );
    expect(humans(again)).toHaveLength(2);
    expect(humans(again)[1]).toBe('再做一次');
    expect(aiTexts(again)).toContain('第二次也做完了。');

    const main = await rig.client.threadHistory('t1');
    if (main.kind !== 'ok') throw new Error(main.message);
    expect(humans(reduceAll(emptyConversation(), main.result.events))).not.toContain('再做一次');
  }, 20000);

  it('找不到一律 subagent_not_found：編號長得不對、不是這條 thread 的、沒有這一份；不建 agent', async () => {
    const rig = await assemble();
    const runId = await rig.dispatch();
    rig.release();
    const created = rig.created();

    const rejected = async (thread: string, id: string) => {
      const response = await rig.fetchImpl(
        `http://history.test${subagentHistoryPath(thread, id)}`,
        { method: 'GET', headers: { 'content-type': 'application/json' } },
      );
      return (await response.json()) as { type: string; error?: string };
    };
    // 長得不對（含夾了斜線的）、沒這個編號、別條 thread 底下的同一個編號。
    for (const [thread, id] of [
      ['t1', 'not-a-run'],
      ['t1', 'bg-0123456789ab/x'],
      ['t1', 'bg-ffffffffffff'],
      ['t2', runId],
    ] as const) {
      expect(await rejected(thread, id)).toMatchObject({
        type: 'error',
        error: 'subagent_not_found',
      });
    }
    expect(await rig.client.subagentHistory('t2', runId)).toMatchObject({ kind: 'rejected' });
    expect(rig.created()).toBe(created);
  }, 20000);

  it('查詢參數同主歷史：maxMessages 不是整數是 invalid_argument；合法的分頁照給，frame 不帶 seq', async () => {
    const rig = await assemble();
    const runId = await rig.dispatch();
    rig.release();
    await foldedUntil(rig.client, runId, (state) => aiTexts(state).includes('做完了。'));

    const bad = await rig.fetchImpl(
      `http://history.test${subagentHistoryPath('t1', runId)}?maxMessages=abc`,
      { method: 'GET', headers: { 'content-type': 'application/json' } },
    );
    expect(await bad.json()).toMatchObject({ type: 'error', error: 'invalid_argument' });

    const outcome = await rig.client.subagentHistory('t1', runId, { maxMessages: 1 });
    if (outcome.kind !== 'ok') throw new Error(outcome.message);
    expect(outcome.result.events.length).toBeGreaterThan(0);
    for (const frame of outcome.result.events) expect(frame).not.toHaveProperty('seq');
  }, 20000);

  it('thread 沒載入（重啟之後）：不建 agent，讀 readSubagentSession 給的那份；讀不到或拋錯都是找不到', async () => {
    const seen: string[] = [];
    let behave: 'found' | 'missing' | 'throws' = 'found';
    const events: SessionEvent[] = [
      { type: 'turn/start', seq: 0, time: 1, data: { kind: 'message', text: '冷的那句' } },
      { type: 'turn/end', seq: 1, time: 2, data: {} },
    ] as unknown as SessionEvent[];
    const rig = await assemble({
      readSubagentSession: async (threadId, runId) => {
        seen.push(`${threadId}/${runId}`);
        if (behave === 'throws') throw new Error('壞檔');
        return behave === 'found' ? events : undefined;
      },
    });
    const id = 'bg-0123456789ab';

    const cold = await folded(rig.client, id);
    expect(humans(cold)).toEqual(['冷的那句']);
    expect(seen).toEqual([`t1/${id}`]);
    expect(rig.created()).toBe(0);

    // 編號長得不對的，連冷讀都不問（`<thread>/<runId>` 是後端的 id，不讓人拿它組出別的檔）。
    expect(await rig.client.subagentHistory('t1', '../alpha')).toMatchObject({ kind: 'rejected' });
    expect(seen).toEqual([`t1/${id}`]);

    behave = 'missing';
    expect(await rig.client.subagentHistory('t1', id)).toMatchObject({ kind: 'rejected' });
    behave = 'throws';
    expect(await rig.client.subagentHistory('t1', id)).toMatchObject({ kind: 'rejected' });
    expect(rig.warnings.some((message) => message.includes('壞檔'))).toBe(true);
    expect(rig.created()).toBe(0);
  });

  it('thread 沒載入：冷讀那份日誌的總帳與統計也在最新一頁，是它自己的值；不建 agent', async () => {
    const events = [
      { type: 'turn/start', seq: 0, time: 1, data: { kind: 'message', text: '冷的那句' } },
      { type: 'model/start', seq: 1, time: 10, data: {} },
      {
        type: 'model/usage',
        seq: 2,
        time: 20,
        data: { inputTokens: 700, outputTokens: 30, totalTokens: 730 },
      },
      { type: 'model/end', seq: 3, time: 30, data: {} },
      { type: 'turn/end', seq: 4, time: 40, data: {} },
    ] as unknown as SessionEvent[];
    const rig = await assemble({ readSubagentSession: async () => events });
    const cold = await folded(rig.client, 'bg-0123456789ab');
    expect(tokenUsageOf(cold.projections)).toEqual({
      inputTokens: 700,
      outputTokens: 30,
      uncachedInputTokens: 700,
    });
    expect(sessionStatsOf(cold.projections)).toEqual({ turns: 1, steps: 1, llmMs: 20, toolMs: 0 });
    expect(rig.created()).toBe(0);
  });

  it('死在一輪中間、重啟後沒被喚醒的那一份（#1598）：經出貨的冷讀補平，不再停在執行中，工具卡收成沒跑完；檔一個位元組都不動', async () => {
    const id = 'bg-0123456789ab';
    const directory = join(dir, 'sessions');
    const store = openJsonlSessionStore({ directory });
    const write = async (sessionId: string, parentSession: string | undefined, events: Draft[]) => {
      const stored = store.create({
        version: SESSION_LOG_FORMAT_VERSION,
        id: sessionId,
        createdAt: 1_000,
        cwd: dir,
        ...(parentSession !== undefined && { parentSession }),
      });
      try {
        await stored.append(events.map((event, seq) => ({ ...event, seq }) as SessionEvent));
      } finally {
        await stored.close();
      }
    };
    await write('t1', undefined, [
      { type: 'turn/start', time: 1, data: { kind: 'message', text: '委派' } },
      { type: 'turn/end', time: 2, data: {} },
    ]);
    // 子代理叫了工具、工具開始了，行程就死了：沒有 `tool/result`、`model/end`、`turn/end`。
    await write(`t1/${id}`, 't1', [
      { type: 'turn/start', time: 10, data: { kind: 'message', text: '派給你的' } },
      { type: 'model/start', time: 11, data: {} },
      {
        type: 'assistant/message',
        time: 12,
        data: {
          message: toLoggedMessage(
            new AIMessage({
              content: '去查',
              tool_calls: [{ id: 'c1', name: 'lookup', args: {} }],
            }),
          ),
        },
      },
      { type: 'tool/call', time: 13, data: { callId: 'c1', name: 'lookup', arguments: '{}' } },
    ]);
    // 每一個檔（遞迴：會話目錄裡的世代檔與鎖檔、舊路徑的墓碑）的內容與修改時間。
    const files = async () => {
      const names = (await readdir(directory, { recursive: true })).sort();
      const entries = await Promise.all(
        names.map(async (name) => {
          const path = join(directory, name);
          const info = await stat(path);
          return info.isFile() ? [[name, await readFile(path, 'utf8'), info.mtimeMs] as const] : [];
        }),
      );
      return entries.flat();
    };
    const before = await files();
    // 前提：量得到子代理那一份的世代檔，不然「一個位元組都不動」比的是空的。
    expect(before.map(([name]) => join(directory, name))).toContain(
      sessionPathsIn(directory, `t1/${id}`).log,
    );

    const rig = await assemble({
      readSubagentSession: (threadId, runId) => readStoredSubagentSession(store, threadId, runId),
    });
    const outcome = await rig.client.subagentHistory('t1', id);
    if (outcome.kind !== 'ok') throw new Error(`讀不到：${outcome.message}`);
    const lifecycles = outcome.result.events
      .filter((frame) => frame.method === 'lifecycle')
      .map((frame) => (frame.params.data as { event?: unknown }).event);
    expect(lifecycles.at(-1)).toBe('completed');
    const state = reduceAll(emptyConversation(), outcome.result.events);
    expect(humans(state)).toEqual(['派給你的']);
    expect(
      state.entries.flatMap((entry) =>
        entry.kind === 'tool' ? [[entry.name, entry.status, entry.error]] : [],
      ),
    ).toEqual([['lookup', 'failed', UNFINISHED_TOOL_TEXT]]);
    expect(state.status).toBe('idle');
    expect(rig.created()).toBe(0);
    expect(await files()).toEqual(before);
  });
});
