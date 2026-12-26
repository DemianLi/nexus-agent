/**
 * 撞到步數上限那一輪給使用者與父代理看的話：認 `lc_error_code`，即時、重新整理後與會話日誌同一句，原文只進伺服器日誌。
 *
 * 零憑證、零外部連線。
 */

import { tool } from '@langchain/core/tools';
import { MemorySaver } from '@langchain/langgraph';
import type { AgentLoopKind, PluginEntry } from '@nexus/core';
import { SessionRegistry } from '@nexus/core';
import { createWireClient, emptyConversation, reduceAll } from '@nexus/wire';
import type { ConversationState, Event } from '@nexus/wire';
import { MiddlewareError } from 'langchain';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createNexusAgent } from './agent-factory.js';
import { BackgroundSubagentHost, type BackgroundSettlement } from './background-subagents.js';
import { fakeBackgroundAgent } from './fake-agent.fixture.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import { emptyCommandPoint, loopbackRequest, TEST_BROWSER_AUTH, until } from './fixtures.js';
import { classifyTurnFailure, failureOriginalText, turnFailureOf } from './live-model.js';
import { PrunedMemorySaver } from './pruned-memory-saver.js';
import { ScriptedChatModel } from './scripted-model.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { composeAttachSessions } from './session-attach.js';
import { createWireHandler } from './wire-handler.js';

const temps = useTempDirs();

const SENTENCE =
  '步數用完了，還沒整理出回答就停了下來。查詢結果可能不完整，不能當成結論；可以接著問，或把範圍縮小再試。';

const LOOPS: readonly AgentLoopKind[] = ['langgraph', 'native'];

const ping = tool(() => 'PING-RESULT', {
  name: 'ping',
  description: '一次。',
  schema: z.object({}),
});

const pingForever = () =>
  new ScriptedChatModel({
    turns: Array.from({ length: 40 }, () => ({
      content: '',
      toolCalls: [{ name: 'ping', args: {} }],
    })),
  });

const pingPlugin: PluginEntry = {
  plugin: {
    name: 'step-limit-ping',
    apply(registry) {
      registry.tools.register(ping);
    },
  },
};

describe.each(LOOPS)('步數上限（%s）', (agentLoop) => {
  it('即時、重新整理後、會話日誌同一句；原文進伺服器日誌；接著問帶得到前一輪的工具結果', async () => {
    const model = pingForever();
    const built = await createNexusAgent({
      model,
      checkpointer: new MemorySaver(),
      plugins: [pingPlugin],
      agentLoop,
      recursionLimit: 12,
      backend: new ContainedFilesystemBackend({
        rootDir: temps.tempDir('nexus-step-limit-'),
        mode: 'workspace-write',
      }),
    });
    const warnings: string[] = [];
    const handler = createWireHandler({
      auth: TEST_BROWSER_AUTH,
      warn: (message) => warnings.push(message),
      createAgent: async () => ({
        agent: built.agent,
        commands: emptyCommandPoint(),
        dispose: () => built.dispose(),
        attachSessions: composeAttachSessions(built),
      }),
    });
    try {
      const client = createWireClient({
        baseUrl: 'http://step-limit.test',
        fetch: async (input, init) => handler.handle(loopbackRequest(input as string, init)),
      });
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
      const state = (): ConversationState => reduceAll(emptyConversation(), frames);
      await client.runStart('t1', '第一句');
      await until(() => state().status === 'failed');
      const cold = await client.threadHistory('t1');
      if (cold.kind !== 'ok') throw new Error(cold.message);
      const history = reduceAll(emptyConversation(), cold.result.events);

      expect(state()).toMatchObject({ error: SENTENCE, errorCode: 'UNKNOWN' });
      expect(history).toMatchObject({ error: SENTENCE, errorCode: 'UNKNOWN' });
      for (const sent of [JSON.stringify(frames), JSON.stringify(cold.result.events)]) {
        expect(sent).not.toContain('Recursion limit');
        expect(sent).not.toContain('docs.langchain.com');
      }
      expect(warnings.join('\n')).toContain('Recursion limit of 12 reached');

      const before = model.prompts.length;
      expect(before).toBeGreaterThan(0);
      await client.runStart('t1', '第二句');
      await until(() => model.prompts.length > before);
      const next = model.prompts[before]!;
      expect(next.some((m) => m.type === 'tool' && m.text === 'PING-RESULT')).toBe(true);
      line.abort();
    } finally {
      await handler.close();
    }
  }, 20000);

  it('背景子代理：結算通知說步數用完沒做完，日誌是固定句，原文進伺服器日誌', async () => {
    const worker = pingForever();
    const plugin: PluginEntry = {
      plugin: {
        name: 'step-limit-crew',
        apply(registry) {
          registry.subagents.register({
            name: 'worker',
            description: '幹活的。',
            systemPrompt: '幹活。',
            model: worker as never,
            tools: [ping],
          });
        },
      },
    };
    const built = await createNexusAgent({
      historySource: 'state',
      model: new ScriptedChatModel({ turns: [] }),
      checkpointer: new PrunedMemorySaver(),
      plugins: [plugin],
      agentLoop,
      recursionLimit: 12,
      backend: new ContainedFilesystemBackend({
        rootDir: temps.tempDir('nexus-step-limit-bg-'),
        mode: 'workspace-write',
      }),
    });
    const sessions = new SessionRegistry('root-1');
    const settled: BackgroundSettlement[] = [];
    const warnings: string[] = [];
    const host = new BackgroundSubagentHost({
      sessions,
      compile: (name) => built.compileSubagent(name, new PrunedMemorySaver()),
      onSettled: (settlement) => settled.push(settlement),
      warn: (message) => warnings.push(message),
    });
    try {
      const run = host.start({ subagent: 'worker', text: '一' });
      expect(await run.outcome).toEqual({ ok: false, error: SENTENCE });
      await host.idle();
      expect(settled).toHaveLength(1);
      const summary = `Background subagent ${run.runId} ran out of steps before it finished.`;
      expect(settled[0]).toMatchObject({ reason: 'error', summary });
      expect(settled[0]!.text.startsWith(summary)).toBe(true);
      expect(settled[0]!.text).not.toContain('docs.langchain.com');
      const failed = sessions
        .get({ kind: 'subagent', runId: run.runId })!
        .events.filter((event) => event.type === 'turn/failed')
        .map((event) => event.data);
      expect(failed).toEqual([
        { message: SENTENCE, error: { message: SENTENCE, code: 'UNKNOWN' } },
      ]);
      expect(warnings.join('\n')).toContain('Recursion limit of 12 reached');
    } finally {
      await built.dispose();
    }
  }, 20000);
});

describe('步數上限的認法', () => {
  const limit = (code: string): Error =>
    Object.assign(new Error('Recursion limit of 100 reached\n\nTroubleshooting URL: x'), {
      lc_error_code: code,
    });

  const layered = (error: unknown): unknown => {
    let wrapped = error;
    for (let layer = 0; layer < 14; layer += 1) {
      wrapped = MiddlewareError.wrap(wrapped, `middleware-${String(layer)}`);
    }
    return wrapped;
  };

  const withRecoveryError = (cause: unknown): AggregateError =>
    new AggregateError([cause, new Error('補不進去')], '這一輪失敗，也補不進去', { cause });

  it.each(['GRAPH_RECURSION_LIMIT', 'AGENT_STEP_LIMIT'])(
    '%s：裸的、被中介層包過、跟收尾的錯包在一起都是同一句，碼仍是 UNKNOWN，原文回給伺服器日誌',
    (code) => {
      const bare = limit(code);
      for (const error of [
        bare,
        layered(bare),
        withRecoveryError(bare),
        withRecoveryError(layered(bare)),
      ]) {
        expect(classifyTurnFailure(error)).toMatchObject({ code: 'UNKNOWN', message: SENTENCE });
        const failure = turnFailureOf(error);
        expect(failure.message).toBe(SENTENCE);
        expect(failureOriginalText(failure, error)).toContain('Recursion limit of 100 reached');
      }
    },
  );

  it('沒有碼、或是別的碼的錯照舊顯示原文，不寫伺服器日誌', () => {
    for (const error of [
      new Error('Recursion limit of 100 reached'),
      Object.assign(new Error('Recursion limit of 100 reached'), { lc_error_code: 'OTHER' }),
    ]) {
      const failure = turnFailureOf(error);
      expect(failure.message).toBe('Recursion limit of 100 reached');
      expect(failureOriginalText(failure, error)).toBeUndefined();
    }
  });
});

describe('別的失敗碼、鏈上又有步數碼', () => {
  const throttled = (): Error => {
    const limit = Object.assign(new Error('Recursion limit of 100 reached'), {
      lc_error_code: 'GRAPH_RECURSION_LIMIT',
    });
    return Object.assign(new Error('429 slow down', { cause: limit }), { status: 429 });
  };

  it('照原本的失敗講，不寫伺服器日誌', () => {
    const error = throttled();
    const failure = turnFailureOf(error);
    expect(failure.error.code).toBe('RATE_LIMIT');
    expect(failure.message).toBe('429 slow down');
    expect(failureOriginalText(failure, error)).toBeUndefined();
  });

  it('背景子代理的結算摘要照舊說失敗，不說步數用完', async () => {
    const settled: BackgroundSettlement[] = [];
    const host = new BackgroundSubagentHost({
      sessions: new SessionRegistry('root-1'),
      compile: () => fakeBackgroundAgent({ streamEvents: () => Promise.reject(throttled()) }),
      onSettled: (settlement) => settled.push(settlement),
    });
    const run = host.start({ subagent: 'worker', text: '一' });
    expect(await run.outcome).toEqual({ ok: false, error: '429 slow down' });
    await host.idle();
    expect(settled.map(({ summary }) => summary)).toEqual([
      `Background subagent ${run.runId} failed before it finished.`,
    ]);
  });
});
