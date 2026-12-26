/**
 * 對單一背景子代理傳話與單獨停下的 wire 命令。
 *
 * 兩層：
 *
 * - **替身控制面**：參數驗證、回應形狀、host 的拒絕譯成三個錯誤碼、沒開過的 thread 與沒有背景派出的組裝、太大的話照 loop 拒不拒收。
 * - **真組裝**：真的 `createNexusAgent`＋背景子代理，從 wire 送 `subagent.send`，看子代理自己的日誌與它下一步讀到的字；
 *   `subagent.interrupt` 只停它、不連帶 root。
 *
 * **零憑證、零外部連線**：模型是 `ScriptedChatModel`。
 */

import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import { HUMAN_MESSAGE_LIMIT_CHARS } from '@nexus/core';
import type { AgentLoopKind, PluginEntry, SessionRegistry } from '@nexus/core';
import {
  createWireClient,
  SUBAGENT_AT_CAPACITY,
  SUBAGENT_CLOSED,
  SUBAGENT_INTERRUPT_METHOD,
  SUBAGENT_NOT_FOUND,
  REQUEST_ID_MAX_LENGTH,
  SUBAGENT_SEND_METHOD,
} from '@nexus/wire';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createNexusAgent } from './agent-factory.js';
import { BackgroundSubagentError } from './background-subagents.js';
import type { BackgroundSubagentControl } from './background-subagents.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import {
  emptyCommandPoint,
  loopbackRequest,
  noSessions,
  TEST_BROWSER_AUTH,
  until,
} from './fixtures.js';
import { ScriptedChatModel } from './scripted-model.js';
import type { ScriptedTurn } from './scripted-model.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { createWireHandler } from './wire-handler.js';
import type { WireHandler } from './wire-handler.js';
import { composeAttachSessions } from './session-attach.js';
import { fakePumpAgent } from './fake-agent.fixture.js';

const poll = (p: () => boolean, ms = 5000) => until(p, ms);

const opened: WireHandler[] = [];
afterEach(async () => {
  for (const handler of opened.splice(0)) await handler.close();
});

function rig(
  createAgent: Parameters<typeof createWireHandler>[0]['createAgent'],
  extra: Partial<Parameters<typeof createWireHandler>[0]> = {},
) {
  const handler = createWireHandler({ auth: TEST_BROWSER_AUTH, createAgent, ...extra });
  opened.push(handler);
  const fetch = async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
    handler.handle(loopbackRequest(input as string, init));
  const client = createWireClient({ baseUrl: 'http://subagent.test', fetch });
  let nextId = 1;
  /** 直接打命令：client 的型別送不出的封包（缺 run_id、空白 text），伺服器那一側要自己認。 */
  const raw = async (thread: string, method: string, params: unknown) => {
    const response = await fetch(`http://subagent.test/threads/${thread}/commands/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: nextId++, method, params }),
    });
    return (await response.json()) as Record<string, unknown>;
  };
  return { client, raw };
}

const ACCEPTED = { type: 'success', result: { ok: true, value: { accepted: true } } };

const TOO_LARGE = 'x'.repeat(HUMAN_MESSAGE_LIMIT_CHARS + 1);
const AT_LIMIT = 'y'.repeat(HUMAN_MESSAGE_LIMIT_CHARS);

describe('替身控制面：wire 這一層', () => {
  function stubbed(control: BackgroundSubagentControl | undefined, agentLoop?: AgentLoopKind) {
    return rig(
      async () => ({
        agent: fakePumpAgent(),
        commands: emptyCommandPoint(),
        dispose: async () => {},
        attachSessions: () => ({
          detach: async () => {},
          ...(control !== undefined && { background: control }),
        }),
      }),
      agentLoop === undefined ? {} : { agentLoop },
    );
  }

  /** 記下每一次呼叫；`reject` 設了，送話就拋它。 */
  function recorder(reject?: BackgroundSubagentError) {
    const calls: string[] = [];
    const control: BackgroundSubagentControl = {
      sendFromUser: (runId, text, clientTimeZone, messageId) => {
        calls.push(
          (clientTimeZone === undefined
            ? `send:${runId}:${text}`
            : `send:${runId}:${text}@${clientTimeZone}`) +
            (messageId === undefined ? '' : `#${messageId}`),
        );
        return reject === undefined ? Promise.resolve() : Promise.reject(reject);
      },
      interrupt: (runId) => {
        calls.push(`interrupt:${runId}`);
        return runId === 'bg-live';
      },
      hasRunning: () => false,
      quiescent: () => true,
      interruptAll: () => 0,
      whenChildrenSettled: () => Promise.resolve(false),
    };
    return { calls, control };
  }

  it('subagent.send：受理就回 accepted，文字原封不動交給控制面', async () => {
    const { calls, control } = recorder();
    const { client } = stubbed(control);
    await client.slashList('t1'); // 建出 thread
    expect(await client.subagentSend('t1', 'bg-live', '  先看 b.ts\n')).toMatchObject(ACCEPTED);
    expect(calls).toEqual(['send:bg-live:  先看 b.ts\n']);
  });

  it('subagent.send 帶 client_time_zone（#1734）：正規化成規範名再交給控制面；不帶就是沒有第三個參數', async () => {
    const { calls, control } = recorder();
    const { client, raw } = stubbed(control);
    await client.slashList('t1');
    expect(
      await client.subagentSend('t1', 'bg-live', '嗨', { clientTimeZone: 'asia/taipei' }),
    ).toMatchObject(ACCEPTED);
    expect(
      await raw('t1', SUBAGENT_SEND_METHOD, {
        run_id: 'bg-live',
        text: '再',
        client_time_zone: 'UTC',
      }),
    ).toMatchObject(ACCEPTED);
    expect(await client.subagentSend('t1', 'bg-live', '沒帶')).toMatchObject(ACCEPTED);
    expect(calls).toEqual([
      'send:bg-live:嗨@Asia/Taipei',
      'send:bg-live:再@UTC',
      'send:bg-live:沒帶',
    ]);
  });

  it('subagent.send 帶 message_id（#4372）：原樣交給控制面，同一個編號再送照收', async () => {
    const { calls, control } = recorder();
    const { client } = stubbed(control);
    await client.slashList('t1');
    const longest = 'x'.repeat(REQUEST_ID_MAX_LENGTH);
    for (const messageId of ['m1', 'm1', longest]) {
      expect(await client.subagentSend('t1', 'bg-live', '嗨', { messageId })).toMatchObject(
        ACCEPTED,
      );
    }
    expect(calls).toEqual([
      'send:bg-live:嗨#m1',
      'send:bg-live:嗨#m1',
      `send:bg-live:嗨#${longest}`,
    ]);
  });

  it('subagent.send 的 message_id 不合法（#4372）：invalid_argument、訊息指名欄位，而且沒送到控制面', async () => {
    const { calls, control } = recorder();
    const { client, raw } = stubbed(control);
    await client.slashList('t1');
    for (const bad of ['', 'x'.repeat(REQUEST_ID_MAX_LENGTH + 1), 8, null, ['m1']]) {
      const response = await raw('t1', SUBAGENT_SEND_METHOD, {
        run_id: 'bg-live',
        text: '嗨',
        message_id: bad,
      });
      expect(response, JSON.stringify(bad)).toMatchObject({
        type: 'error',
        error: 'invalid_argument',
      });
      expect(String(response.message)).toContain('message_id');
    }
    expect(calls).toEqual([]);
  });

  it('subagent.send 的 client_time_zone 不合法（#1734）：invalid_argument、訊息指名欄位，而且沒送到控制面', async () => {
    const { calls, control } = recorder();
    const { client, raw } = stubbed(control);
    await client.slashList('t1');
    for (const bad of ['Asia/Taipe', '', '+08:00', 'Asia/Taipei\n', 8, null, {}, ['Asia/Taipei']]) {
      const response = await raw('t1', SUBAGENT_SEND_METHOD, {
        run_id: 'bg-live',
        text: '嗨',
        client_time_zone: bad,
      });
      expect(response, JSON.stringify(bad)).toMatchObject({
        type: 'error',
        error: 'invalid_argument',
      });
      expect(String(response.message)).toContain('client_time_zone');
    }
    expect(calls).toEqual([]);
  });

  it('不合法的 client_time_zone 先於「有沒有這個背景子代理」被擋（#1734）：沒有控制面時也是 invalid_argument，不靠回應差別試探編號', async () => {
    const { raw } = stubbed(undefined);
    await raw('t1', 'slash.list', {});
    expect(
      await raw('t1', SUBAGENT_SEND_METHOD, {
        run_id: 'bg-nope',
        text: '嗨',
        client_time_zone: 'Asia/Taipe',
      }),
    ).toMatchObject({ type: 'error', error: 'invalid_argument' });
    // 對照：同一個沒有控制面的 thread，時區合法就是 not_found。
    expect(
      await raw('t1', SUBAGENT_SEND_METHOD, {
        run_id: 'bg-nope',
        text: '嗨',
        client_time_zone: 'Asia/Taipei',
      }),
    ).toMatchObject({ type: 'error', error: SUBAGENT_NOT_FOUND });
  });

  it('subagent.send 的參數：缺 run_id、空白 text 是 invalid_argument，而且沒送到控制面', async () => {
    const { calls, control } = recorder();
    const { client, raw } = stubbed(control);
    await client.slashList('t1');
    expect(await raw('t1', SUBAGENT_SEND_METHOD, { text: '嗨' })).toMatchObject({
      type: 'error',
      error: 'invalid_argument',
    });
    expect(await raw('t1', SUBAGENT_SEND_METHOD, { run_id: '', text: '嗨' })).toMatchObject({
      error: 'invalid_argument',
    });
    expect(
      await raw('t1', SUBAGENT_SEND_METHOD, { run_id: 'bg-live', text: ' \n ' }),
    ).toMatchObject({ error: 'invalid_argument' });
    expect(await raw('t1', SUBAGENT_SEND_METHOD, { run_id: 'bg-live', text: 3 })).toMatchObject({
      error: 'invalid_argument',
    });
    expect(await raw('t1', SUBAGENT_SEND_METHOD, undefined)).toMatchObject({
      error: 'invalid_argument',
    });
    expect(calls).toEqual([]);
  });

  it('host 的三種拒絕各譯成自己的錯誤碼，訊息原樣帶過去', async () => {
    const cases = [
      ['not-found', SUBAGENT_NOT_FOUND],
      ['at-capacity', SUBAGENT_AT_CAPACITY],
      ['closed', SUBAGENT_CLOSED],
    ] as const;
    for (const [code, wireCode] of cases) {
      const { control } = recorder(new BackgroundSubagentError(code, `原因：${code}`));
      const { client } = stubbed(control);
      await client.slashList('t1');
      expect(await client.subagentSend('t1', 'bg-x', '嗨')).toMatchObject({
        type: 'error',
        error: wireCode,
        message: `原因：${code}`,
      });
    }
  });

  it('叫醒失敗（resume-failed）沒有專屬的碼：unknown_error，原因不上線', async () => {
    const { control } = recorder(
      new BackgroundSubagentError('resume-failed', '租約被別的行程握著'),
    );
    const { client } = stubbed(control);
    await client.slashList('t1');
    expect(await client.subagentSend('t1', 'bg-x', '嗨')).toMatchObject({
      type: 'error',
      error: 'unknown_error',
      message: '子代理叫不醒，原因記在 serve 的日誌',
    });
  });

  it('只在磁碟上、還沒載入的 thread：send 把它建起來再投遞（重啟之後冷的子代理靠這個叫醒）；interrupt 照舊不建', async () => {
    const { calls, control } = recorder();
    let built = 0;
    const { client } = rig(
      async () => {
        built += 1;
        return {
          agent: fakePumpAgent(),
          commands: emptyCommandPoint(),
          dispose: async () => {},
          attachSessions: () => ({ detach: async () => {}, background: control }),
        };
      },
      { storedThreadKnown: async (threadId) => threadId === 'on-disk' },
    );
    expect(await client.subagentInterrupt('on-disk', 'bg-live')).toMatchObject(ACCEPTED);
    expect(built).toBe(0);
    expect(await client.subagentSend('on-disk', 'bg-live', '醒醒')).toMatchObject(ACCEPTED);
    expect(built).toBe(1);
    expect(calls).toEqual(['send:bg-live:醒醒']);
    // 磁碟上也沒有的 thread 不建。
    expect(await client.subagentSend('nowhere', 'bg-live', '醒醒')).toMatchObject({
      type: 'error',
      error: SUBAGENT_NOT_FOUND,
    });
    expect(built).toBe(1);
  });

  it('不是型別化的拒絕（程式錯）不被吞成業務錯誤碼', async () => {
    const control: BackgroundSubagentControl = {
      sendFromUser: () => Promise.reject(new Error('壞掉了')),
      interrupt: () => false,
      hasRunning: () => false,
      quiescent: () => true,
      interruptAll: () => 0,
      whenChildrenSettled: () => Promise.resolve(false),
    };
    const { client } = stubbed(control);
    await client.slashList('t1');
    await expect(client.subagentSend('t1', 'bg-x', '嗨')).rejects.toThrow();
  });

  it('subagent.interrupt：交給控制面；不認得的編號也是 accepted（no-op，不讓人試探編號）', async () => {
    const { calls, control } = recorder();
    const { client, raw } = stubbed(control);
    await client.slashList('t1');
    expect(await client.subagentInterrupt('t1', 'bg-live')).toMatchObject(ACCEPTED);
    expect(await client.subagentInterrupt('t1', 'bg-ghost')).toMatchObject(ACCEPTED);
    expect(calls).toEqual(['interrupt:bg-live', 'interrupt:bg-ghost']);
    expect(await raw('t1', SUBAGENT_INTERRUPT_METHOD, {})).toMatchObject({
      error: 'invalid_argument',
    });
  });

  it('沒開過的 thread、或這份組裝沒有背景派出：send 是 subagent_not_found，interrupt 是 accepted；而且不為此建 agent', async () => {
    let built = 0;
    const cold = rig(async () => {
      built += 1;
      return {
        agent: fakePumpAgent(),
        attachSessions: noSessions,
        commands: emptyCommandPoint(),
        dispose: async () => {},
      };
    });
    expect(await cold.client.subagentSend('never-opened', 'bg-x', '嗨')).toMatchObject({
      type: 'error',
      error: SUBAGENT_NOT_FOUND,
    });
    expect(await cold.client.subagentInterrupt('never-opened', 'bg-x')).toMatchObject(ACCEPTED);
    expect(built).toBe(0);

    const { client } = stubbed(undefined);
    await client.slashList('t1');
    expect(await client.subagentSend('t1', 'bg-x', '嗨')).toMatchObject({
      type: 'error',
      error: SUBAGENT_NOT_FOUND,
    });
    expect(await client.subagentInterrupt('t1', 'bg-x')).toMatchObject(ACCEPTED);
  });

  it('native：太大的話（#2415）回 invalid_argument、沒送到控制面，排在找編號之前；剛好等於上限的照送', async () => {
    const { calls, control } = recorder();
    const { client } = stubbed(control, 'native');
    await client.slashList('t1');
    const rejection = {
      type: 'error',
      error: 'invalid_argument',
      message: 'message-too-large: 這則訊息有 200,001 字，超過上限 200,000 字',
    };
    expect(await client.subagentSend('t1', 'bg-live', TOO_LARGE)).toMatchObject(rejection);
    expect(calls).toEqual([]);
    expect(await client.subagentSend('t1', 'bg-live', AT_LIMIT)).toMatchObject(ACCEPTED);
    expect(calls).toEqual([`send:bg-live:${AT_LIMIT}`]);

    const { client: bare } = stubbed(undefined, 'native');
    await bare.slashList('t1');
    expect(await bare.subagentSend('t1', 'bg-x', TOO_LARGE)).toMatchObject(rejection);
  });

  it('langgraph：太大的話照收，原文交給控制面', async () => {
    const { calls, control } = recorder();
    const { client } = stubbed(control, 'langgraph');
    await client.slashList('t1');
    expect(await client.subagentSend('t1', 'bg-live', TOO_LARGE)).toMatchObject(ACCEPTED);
    expect(calls).toEqual([`send:bg-live:${TOO_LARGE}`]);
  });

  it('封包的 method 與路徑不合照舊被擋', async () => {
    const { client } = stubbed(recorder().control);
    await client.slashList('t1');
    const handler = opened.at(-1)!;
    const res = await handler.handle(
      loopbackRequest(`http://subagent.test/threads/t1/commands/${SUBAGENT_SEND_METHOD}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 1, method: SUBAGENT_INTERRUPT_METHOD, params: { run_id: 'a' } }),
      }),
    );
    expect(await res.json()).toMatchObject({ type: 'error', error: 'invalid_argument' });
  });
});

// ───────────────────────────── 真組裝 ─────────────────────────────

describe('真組裝：從 wire 對背景子代理傳話、單獨停', () => {
  let dir: string;
  const { tempDir } = useTempDirs();
  beforeEach(() => {
    dir = tempDir('nexus-subagent-wire-');
  });

  const delegate: ScriptedTurn = {
    content: '委派。',
    toolCalls: [
      {
        name: 'subagent',
        id: 'root-call',
        args: { description: '幹活', subagent_type: 'worker', run_in_background: true },
      },
    ],
  };

  async function assemble(workerTurns: readonly ScriptedTurn[], agentLoop?: AgentLoopKind) {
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
            model: workerModel as never,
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
    const workerModel = new ScriptedChatModel({ turns: workerTurns });
    const rootModel = new ScriptedChatModel({
      turns: [delegate, { content: '派出去了，等通知。' }],
    });
    const built = await createNexusAgent({
      historySource: 'state',
      model: rootModel,
      checkpointer: new MemorySaver(),
      plugins: [worker],
      backend: new ContainedFilesystemBackend({ rootDir: dir, mode: 'workspace-write' }),
      backgroundSubagents: {},
      ...(agentLoop !== undefined && { agentLoop }),
    });
    let sessions: SessionRegistry | undefined;
    const { client } = rig(
      async () => ({
        agent: built.agent,
        commands: emptyCommandPoint(),
        dispose: () => built.dispose(),
        attachSessions: (registry, backgroundPort) => {
          sessions = registry;
          return composeAttachSessions(built)(registry, backgroundPort);
        },
      }),
      agentLoop === undefined ? {} : { agentLoop },
    );
    await client.runStart('t1', '委派');
    await poll(() => sessions?.list().some((entry) => entry.address.kind === 'subagent') ?? false);
    const child = sessions!.list().find((entry) => entry.address.kind === 'subagent')!;
    const runId = (child.address as { runId: string }).runId;
    return { client, child: child.log, runId, release, workerModel, sessions: sessions! };
  }

  it('subagent.send：卡在工具的子代理下一步讀到的是原文（沒有 Agent … sent a message 前綴），日誌來源是 user', async () => {
    const rigged = await assemble([
      { content: '先等閘門。', toolCalls: [{ name: 'gate', id: 'w-gate', args: {} }] },
      { content: '收到，改看 b.ts。' },
    ]);
    // 子代理這一輪已經卡在 gate 上了才送：走「跑著、下一步領走」那條。
    await poll(() => rigged.workerModel.prompts.length >= 1);
    expect(await rigged.client.subagentSend('t1', rigged.runId, '改看 b.ts')).toMatchObject(
      ACCEPTED,
    );
    rigged.release();
    await poll(() => rigged.workerModel.prompts.length >= 2);
    const secondStep = (rigged.workerModel.prompts[1] ?? []).map((message) => message.text);
    expect(secondStep).toContain('改看 b.ts');
    expect(secondStep.join('\n')).not.toContain('sent a message');
    const logged = rigged.child.events.filter((event) => event.type === 'user/message');
    expect(logged.map((event) => (event.data as { source: unknown }).source)).toEqual([
      { kind: 'user' },
    ]);
  }, 20000);

  it('langgraph：太大的話照收，子代理下一輪開頭由基座搬到 /conversation_history，模型看到的是搬走後的那句', async () => {
    const rigged = await assemble([{ content: '做完了。' }, { content: '收到。' }], 'langgraph');
    // 等第一輪收完再送：閒著的子代理收到話是開新的一輪，基座的 `beforeAgent` 在那時搬檔。
    await poll(() => rigged.child.events.some((event) => event.type === 'turn/end'));
    expect(await rigged.client.subagentSend('t1', rigged.runId, TOO_LARGE)).toMatchObject(ACCEPTED);
    await poll(() => rigged.workerModel.prompts.length >= 2);
    const humans = (rigged.workerModel.prompts[1] ?? [])
      .filter((message) => message.getType() === 'human')
      .map((message) => message.text);
    expect(humans.at(-1)).toContain('/conversation_history/');
    expect(humans.every((text) => text.length <= HUMAN_MESSAGE_LIMIT_CHARS)).toBe(true);
  }, 20000);

  it('subagent.send 對不是這條 thread 派出去的編號：subagent_not_found', async () => {
    const rigged = await assemble([{ content: '做完了。' }]);
    expect(await rigged.client.subagentSend('t1', 'bg-not-mine', '嗨')).toMatchObject({
      type: 'error',
      error: SUBAGENT_NOT_FOUND,
    });
  }, 20000);

  it('subagent.interrupt：停子代理當下那一輪，日誌寫 aborted/parent', async () => {
    const rigged = await assemble([
      { content: '先等閘門。', toolCalls: [{ name: 'gate', id: 'w-gate', args: {} }] },
      { content: '不會走到。' },
    ]);
    await poll(() => rigged.workerModel.prompts.length >= 1);
    expect(await rigged.client.subagentInterrupt('t1', rigged.runId)).toMatchObject(ACCEPTED);
    rigged.release();
    await poll(() => rigged.child.events.some((event) => event.type === 'turn/end'));
    const end = rigged.child.events.find((event) => event.type === 'turn/end')!;
    expect(end.data).toEqual({ reason: { kind: 'aborted', cause: { kind: 'parent' } } });
  }, 20000);
});

/**
 * 目標續行等背景子代理的接線：`wire-handler` 把 `attachSessions` 之後才拿到的背景控制面，延後綁進
 * `goalDriver` 的第三格。排程器自己的測試直接塞 port，繞過這一段——拿掉任一行接線，那些測試照樣綠。
 */
describe('goalDriver 的等子代理口（wire 這一層，#1575）', () => {
  function driverRig(background: BackgroundSubagentControl | undefined) {
    let captured: ((signal?: AbortSignal) => Promise<boolean>) | undefined;
    const handled = rig(async () => ({
      agent: fakePumpAgent(),
      commands: emptyCommandPoint(),
      dispose: async () => {},
      goalDriver: (_log, _flush, waitForChildren) => {
        captured = waitForChildren;
        return {
          goal: () => undefined,
          block: () => {},
          disarm: () => {},
          pause: () => {},
          flush: () => Promise.resolve(),
          warn: () => {},
        };
      },
      attachSessions: () => ({
        detach: async () => {},
        ...(background !== undefined && { background }),
      }),
    }));
    return { ...handled, captured: () => captured };
  }

  it('有背景控制面：交出去的那一格打到它，signal 原樣帶過去、回傳值原樣回來', async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const control: BackgroundSubagentControl = {
      sendFromUser: () => Promise.resolve(),
      interrupt: () => false,
      hasRunning: () => false,
      quiescent: () => true,
      interruptAll: () => 0,
      whenChildrenSettled: (signal) => {
        seen.push(signal);
        return Promise.resolve(true);
      },
    };
    const { client, captured } = driverRig(control);
    await client.slashList('t1');
    const wait = captured();
    expect(wait).toBeDefined();
    const controller = new AbortController();
    expect(await wait!(controller.signal)).toBe(true);
    expect(seen).toEqual([controller.signal]);
  });

  it('沒有背景控制面：交出去的那一格回 false（沒有在等的）', async () => {
    const { client, captured } = driverRig(undefined);
    await client.slashList('t1');
    const wait = captured();
    expect(wait).toBeDefined();
    expect(await wait!()).toBe(false);
  });
});
