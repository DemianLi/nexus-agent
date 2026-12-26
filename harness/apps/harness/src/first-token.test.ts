/**
 * `model/first-token` 記的是第一段非空文字或推理到的那一刻：假的 SSE 端點 → `createLiveModel` → `createNexusAgent` → `ThreadPump`，
 * 兩個 loop 各跑一次。端點先送只有角色的空塊、停 {@link GAP_MS} 才送字，自己記下送出字的時刻。
 *
 * **零憑證**：對手方是本機的假端點；金鑰是假的。
 */

import { HumanMessage } from '@langchain/core/messages';
import type { AIMessage } from '@langchain/core/messages';
import { MemorySaver } from '@langchain/langgraph';
import { sessionStatsUnit } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createNexusAgent } from './agent-factory.js';
import { listenHttp, sseChunk } from './fake-openai.testkit.js';
import { LIVE_API_KEY_ENV, createLiveModel } from './live-model.js';
import { liveModelConfigSchema } from './live-model-config.js';
import { ScriptedChatModel } from './scripted-model.js';
import { ThreadPump } from './thread-pump.js';

const GAP_MS = 300;

/** 第 n 次請求演哪一齣。`cut` 吐了字之後斷線；`task`／`tool` 只叫工具、沒有任何字。 */
type Act = 'text' | 'reasoning' | 'tool' | 'task' | 'cut';

const chunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
  sseChunk({ id: 'c' }, { choices: [{ index: 0, delta, finish_reason: finish }] });

const usageChunk = sseChunk(
  { id: 'c' },
  { choices: [], usage: { prompt_tokens: 9, completion_tokens: 7, total_tokens: 16 } },
);

const toolCall = (name: string, args: unknown) => ({
  role: 'assistant',
  content: null,
  tool_calls: [
    {
      index: 0,
      id: `call_${name}`,
      type: 'function',
      function: { name, arguments: JSON.stringify(args) },
    },
  ],
});

async function endpoint(script: readonly Act[]) {
  let hits = 0;
  /** 第 n 次請求送出第一段字的時刻；沒有字的那次是 `undefined`。 */
  const sentAt: (number | undefined)[] = [];
  const server = await listenHttp((req, res) => {
    const at = hits;
    const act = script[at] ?? 'text';
    hits += 1;
    sentAt[at] = undefined;
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const finish = (reason: string) => {
      res.write(chunk({}, reason));
      res.write(usageChunk);
      res.end('data: [DONE]\n\n');
    };
    if (act === 'tool' || act === 'task') {
      res.write(
        chunk(
          act === 'tool'
            ? toolCall('write_todos', { todos: [] })
            : toolCall('task', { description: '回報一句話', subagent_type: 'general-purpose' }),
        ),
      );
      finish('tool_calls');
      return;
    }
    res.write(chunk({ role: 'assistant', content: '' }));
    setTimeout(() => {
      sentAt[at] = Date.now();
      res.write(chunk(act === 'reasoning' ? { reasoning_content: '想' } : { content: '甲' }));
      // 第二段隔一段才到：首字記成後面這一段或收尾那一刻的話，時刻對不上。
      setTimeout(() => {
        if (act === 'cut') {
          res.socket?.destroy();
          return;
        }
        res.write(chunk({ content: '乙' }));
        finish('stop');
      }, GAP_MS);
    }, GAP_MS);
  });
  return {
    baseUrl: server.baseUrl,
    sentAt,
    close: () => server.close({ closeAllConnections: true }),
  };
}

async function runTurn(script: readonly Act[], loop: 'native' | 'langgraph') {
  const upstream = await endpoint(script);
  const built = await createNexusAgent({
    model: createLiveModel(liveModelConfigSchema.parse({ baseUrl: upstream.baseUrl })),
    checkpointer: new MemorySaver(),
    plugins: [],
    agentLoop: loop,
    streamRetry: { maxRetries: 2, initialDelayMs: 20 },
  });
  const pump = new ThreadPump(built.agent, 'first-token');
  const detach = built.attachSession(pump.sessions);
  try {
    await pump.submit({ kind: 'message', text: '說點什麼' });
    return {
      sentAt: upstream.sentAt,
      events: pump.sessions.root.events as readonly SessionEvent[],
      children: pump.sessions
        .list()
        .filter((entry) => entry.address.kind !== 'root')
        .map((entry) => entry.log.events as readonly SessionEvent[]),
    };
  } finally {
    detach();
    await built.dispose();
    await upstream.close();
  }
}

/** 一份日誌的每次模型呼叫：它的起訖與指回它的首字事件。 */
function calls(events: readonly SessionEvent[]) {
  return events
    .filter((event) => event.type === 'model/start')
    .map((start) => {
      const own = (type: string) =>
        events.filter(
          (event) =>
            event.type === type && (event.data as { modelCall?: number }).modelCall === start.seq,
        );
      return { start, end: own('model/end')[0]!, firstTokens: own('model/first-token') };
    });
}

const statsOf = (events: readonly SessionEvent[]) =>
  sessionStatsUnit.view(events.reduce(sessionStatsUnit.apply, sessionStatsUnit.init()));

/** 首字事件落在端點送出那一段字之後、下一段字之前。 */
function expectAtFirstFragment(call: ReturnType<typeof calls>[number], sentAt: number) {
  expect(call.firstTokens).toHaveLength(1);
  const [first] = call.firstTokens;
  expect(first!.ignorable).toBe(true);
  expect(first!.time).toBeGreaterThanOrEqual(sentAt);
  expect(first!.time).toBeLessThan(sentAt + GAP_MS - 50);
  // 不是被 0 ms 就到的空角色塊觸發的。
  expect(first!.time - call.start.time).toBeGreaterThanOrEqual(GAP_MS - 20);
}

describe.each(['langgraph', 'native'] as const)('model/first-token（%s）', (loop) => {
  const original = process.env[LIVE_API_KEY_ENV];
  beforeEach(() => {
    process.env[LIVE_API_KEY_ENV] = 'nvapi-test-value-not-a-real-key';
  });
  afterEach(() => {
    if (original === undefined) delete process.env[LIVE_API_KEY_ENV];
    else process.env[LIVE_API_KEY_ENV] = original;
  });

  it.each(['text', 'reasoning'] as const)(
    '空的角色塊不算，記在第一段%s到的那一刻',
    async (act) => {
      const run = await runTurn([act], loop);
      const [only] = calls(run.events);
      expectAtFirstFragment(only!, run.sentAt[0]!);
      const first = only!.firstTokens[0]!.time;
      expect(statsOf(run.events)).toMatchObject({
        ttftMs: first - only!.start.time,
        ttftSteps: 1,
        decodeMs: only!.end.time - first,
        decodeTokens: 7,
      });
    },
    30_000,
  );

  it('只叫工具的那次沒有首字', async () => {
    const run = await runTurn(['tool', 'text'], loop);
    const [tool, reply] = calls(run.events);
    expect(tool!.firstTokens).toEqual([]);
    expect(reply!.firstTokens).toHaveLength(1);
    expect(statsOf(run.events)).toMatchObject({ steps: 2, ttftSteps: 1, decodeTokens: 7 });
  }, 30_000);

  it('吐了字才斷線再重打：兩次呼叫各記一筆，解碼只算成功那次', async () => {
    const run = await runTurn(['cut', 'text'], loop);
    const [failed, ok] = calls(run.events);
    expectAtFirstFragment(failed!, run.sentAt[0]!);
    expectAtFirstFragment(ok!, run.sentAt[1]!);
    expect(statsOf(run.events)).toMatchObject({
      ttftSteps: 2,
      decodeMs: ok!.end.time - ok!.firstTokens[0]!.time,
      decodeTokens: 7,
    });
  }, 30_000);

  it('子代理的首字記在自己那份，root 的統計不含它', async () => {
    const run = await runTurn(['task', 'text', 'text'], loop);
    expect(run.children).toHaveLength(1);
    const [child] = calls(run.children[0]!);
    expectAtFirstFragment(child!, run.sentAt[1]!);
    const [delegate, reply] = calls(run.events);
    expect(delegate!.firstTokens).toEqual([]);
    expectAtFirstFragment(reply!, run.sentAt[2]!);
    expect(statsOf(run.events)).toMatchObject({ steps: 2, ttftSteps: 1, decodeTokens: 7 });
  }, 30_000);
});

/** 標題、摘要器產摘要這類呼叫不在起訖紀錄器的範圍裡：沒有地方記首字，串流要照常讀完。 */
describe('不在模型呼叫範圍裡的串流', () => {
  const original = process.env[LIVE_API_KEY_ENV];
  beforeEach(() => {
    process.env[LIVE_API_KEY_ENV] = 'nvapi-test-value-not-a-real-key';
  });
  afterEach(() => {
    if (original === undefined) delete process.env[LIVE_API_KEY_ENV];
    else process.env[LIVE_API_KEY_ENV] = original;
  });

  it.each(['text', 'reasoning'] as const)(
    '真模型殼吐%s照常收成一則訊息',
    async (act) => {
      const upstream = await endpoint([act]);
      try {
        const model = createLiveModel(liveModelConfigSchema.parse({ baseUrl: upstream.baseUrl }));
        const message = (await model.streamEvents('嗨', {
          version: 'v3',
        } as never)) as unknown as AIMessage;
        expect(message.text).toContain('乙');
      } finally {
        await upstream.close();
      }
    },
    30_000,
  );

  it('腳本模型照常逐字吐完', async () => {
    const model = new ScriptedChatModel({ turns: [{ content: '甲乙' }] });
    let text = '';
    for await (const chunk of model._streamResponseChunks([new HumanMessage('嗨')])) {
      text += chunk.text;
    }
    expect(text).toBe('甲乙');
  });
});
