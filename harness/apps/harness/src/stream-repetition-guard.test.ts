/**
 * 串流重複守衛（`withStreamRepetitionGuard`）：同一個字母類字元連續太多次就中斷上游，照斷線整次重打。
 *
 * 對手方是本機的假 SSE 端點，模型是**真的 `createLiveModel`**；位元組與切片的那幾格直接打守衛本身。
 */

import type { ServerResponse } from 'node:http';
import { MemorySaver } from '@langchain/langgraph';
import { retryModelCall, SessionLog } from '@nexus/core';
import type { SessionEventMap } from '@nexus/core';
import { emptyConversation, reduceConversation } from '@nexus/wire';
import type { AiEntry, Event } from '@nexus/wire';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNexusAgent } from './agent-factory.js';
import { listenHttp, sseChunk } from './fake-openai.testkit.js';
import {
  classifyTurnFailure,
  createLiveModel,
  DEFAULT_LIVE_MODEL_ENTRY,
  INBAND_WATCH_MAX_CHARS,
  LIVE_API_KEY_ENV,
  withStreamRepetitionGuard,
} from './live-model.js';
import { liveModelConfigSchema, streamRetryOptionsOf } from './live-model-config.js';
import { ThreadPump } from './thread-pump.js';

type Body = (response: ServerResponse, hit: number) => void;

const chunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
  sseChunk({ id: 'c1' }, { choices: [{ index: 0, delta, finish_reason: finish }] });
const DONE = 'data: [DONE]\n\n';

/** 每個字一則事件。 */
const each = (text: string, field = 'content'): string =>
  [...text].map((character) => chunk({ [field]: character })).join('');
const stream = (body: string): string =>
  chunk({ role: 'assistant', content: '' }) + body + chunk({}, 'stop') + DONE;

const reply =
  (text: string): Body =>
  (response) => {
    response.end(text);
  };

const CAP = 3_000;
/** 一次一個事件地重複吐「具」直到被掛斷；`sent` 記吐了幾個。撞不到守衛的話在上限以 `length` 收尾。 */
function repeating(sent: number[]): Body {
  return (response) => {
    let count = 0;
    response.write(chunk({ role: 'assistant', content: '請告知' }));
    const tick = (): void => {
      if (response.destroyed) return;
      if (count === CAP) {
        response.end(chunk({}, 'length') + DONE);
        return;
      }
      count += 1;
      response.write(chunk({ content: '具' }));
      setImmediate(tick);
    };
    response.on('close', () => sent.push(count));
    tick();
  };
}

let upstream: Awaited<ReturnType<typeof listenHttp>>;
let baseUrl: string;
let hits = 0;
let body: Body = () => undefined;
let savedKey: string | undefined;

beforeEach(async () => {
  hits = 0;
  savedKey = process.env[LIVE_API_KEY_ENV];
  process.env[LIVE_API_KEY_ENV] = 'fake-key-for-loopback';
  upstream = await listenHttp((request, response) => {
    hits += 1;
    request.resume();
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    body(response, hits);
  });
  baseUrl = upstream.baseUrl;
});

afterEach(async () => {
  if (savedKey === undefined) delete process.env[LIVE_API_KEY_ENV];
  else process.env[LIVE_API_KEY_ENV] = savedKey;
  await upstream.close({ closeAllConnections: true });
});

const config = (overrides: Record<string, unknown> = {}) =>
  liveModelConfigSchema.parse({ baseUrl, ...overrides });

async function once(model = createLiveModel(config())) {
  let text = '';
  let error: unknown;
  try {
    for await (const part of await model.stream('嗨')) {
      if (typeof part.content === 'string') text += part.content;
    }
  } catch (caught: unknown) {
    error = caught;
  }
  return { error, text };
}

const messageOf = (error: unknown): string => (error as Error | undefined)?.message ?? '';
const expectRepetition = (error: unknown, character: string): void => {
  expect(classifyTurnFailure(error).code).toBe('TRANSPORT');
  expect(messageOf(error)).toContain(`「${character}」`);
};

describe.each(['native', 'langgraph'] as const)('產品路徑（%s）', (agentLoop) => {
  async function runTurn() {
    const built = await createNexusAgent({
      model: createLiveModel(config()),
      checkpointer: new MemorySaver(),
      plugins: [],
      agentLoop,
      streamRetry: { maxRetries: 2, initialDelayMs: 20 },
    });
    const pump = new ThreadPump(built.agent, 'stream-repetition');
    const detach = built.attachSession(pump.sessions);
    const frames: Event[] = [];
    const line = new AbortController();
    const draining = (async () => {
      for await (const frame of pump.subscribe(['messages', 'lifecycle', 'custom'], line.signal))
        frames.push(frame);
    })();
    try {
      const thrown = await pump.submit({ kind: 'message', text: '說點什麼' }).then(
        () => undefined,
        (error: unknown) => error,
      );
      // 收尾的 frame 是非同步送到訂閱端的。
      await new Promise((resolve) => setTimeout(resolve, 50));
      let state = emptyConversation();
      for (const frame of frames) state = reduceConversation(state, frame);
      const replies = state.entries
        .filter((entry): entry is AiEntry => entry.kind === 'ai')
        .map((entry) => entry.text);
      return { thrown, state, replies, events: pump.sessions.root.events };
    } finally {
      line.abort();
      await draining;
      detach();
    }
  }

  it('第一次一直重複、第二次正常：掛斷第一條、重打一次、只剩第二次的回覆', async () => {
    const sent: number[] = [];
    const stuck = repeating(sent);
    body = (response, hit) =>
      hit === 1 ? stuck(response, hit) : reply(stream(each('丙丁')))(response, hit);

    const run = await runTurn();

    expect(run.thrown).toBeUndefined();
    expect(hits).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBeLessThan(CAP);
    expect(run.replies).toEqual(['丙丁']);
    const of = (type: string) => run.events.filter((event) => event.type === type);
    expect(of('llm/retry')).toHaveLength(1);
    expect(of('llm/retry')[0]?.data).toMatchObject({ failure: { code: 'TRANSPORT' } });
    expect(of('assistant/attempt')).toHaveLength(1);
    expect(JSON.stringify(of('assistant/attempt')[0]?.data)).toContain('請告知具具具');
    expect(of('assistant/message')).toHaveLength(1);
    expect(JSON.stringify(of('assistant/message')[0]?.data)).not.toContain('具');
  }, 30_000);

  it('每次都重複：打 1 + maxRetries 次，turn/failed 是 TRANSPORT，訊息指出那個字', async () => {
    body = repeating([]);

    const run = await runTurn();

    expect(hits).toBe(3);
    const failed = run.events.filter((event) => event.type === 'turn/failed');
    expect(failed).toHaveLength(1);
    expect((failed[0]?.data as SessionEventMap['turn/failed']).error?.code).toBe('TRANSPORT');
    expect(run.state.status).toBe('failed');
    expect(run.state.error).toContain('重複同一個字「具」');
  }, 30_000);
});

describe('判準', () => {
  it.each([
    ['正文', 'content'],
    ['reasoning_content', 'reasoning_content'],
    ['reasoning', 'reasoning'],
  ])('%s 連續 256 次就中斷', async (_label, field) => {
    body = reply(stream(each('具'.repeat(256), field)));
    expectRepetition((await once()).error, '具');
  });

  it('跨事件累計：一則事件帶多個字也照算', async () => {
    body = reply(
      stream(chunk({ content: '具'.repeat(200) }) + chunk({ content: '具'.repeat(56) })),
    );
    expectRepetition((await once()).error, '具');
  });

  it('增補平面的字以 code point 計', async () => {
    body = reply(stream(each('𠮷'.repeat(255))));
    expect((await once()).error).toBeUndefined();
    body = reply(stream(each('𠮷'.repeat(256))));
    expectRepetition((await once()).error, '𠮷');
  });

  it('推理欄位兩個都有時只算一份', async () => {
    body = reply(
      stream(chunk({ reasoning_content: '具', reasoning: '具' }).repeat(200) + each('好')),
    );
    expect((await once()).error).toBeUndefined();
  });

  it('正文與推理各數各的', async () => {
    body = reply(
      stream(each('具'.repeat(200), 'reasoning_content') + each('具'.repeat(200), 'content')),
    );
    const { error, text } = await once();
    expect(error).toBeUndefined();
    expect(text).toBe('具'.repeat(200));
  });

  it.each([
    ['255 次', '具'.repeat(255)],
    ['255 次、句號、再 255 次', `${'具'.repeat(255)}。${'具'.repeat(255)}`],
    ['255 次、換字、再 255 次', `${'a'.repeat(255)}b${'a'.repeat(255)}`],
    ['64 個 f', 'f'.repeat(64)],
    ['128 個 f', 'f'.repeat(128)],
    ['48 個 x', 'x'.repeat(48)],
    ['100 個 A', 'A'.repeat(100)],
    ['96 個零位元組的 base64', Buffer.alloc(96).toString('base64')],
    ['20 個哈', '哈'.repeat(20)],
    ['30 個啊', '啊'.repeat(30)],
    ['5000 個 -', '-'.repeat(5000)],
    ['5000 個 0', '0'.repeat(5000)],
    ['5000 個空白', ' '.repeat(5000)],
    ['5000 個 emoji', '😀'.repeat(5000)],
  ])('放行：%s', async (_label, content) => {
    const sse = stream(chunk({ content }));
    body = reply(sse);
    const { error, text } = await once();
    expect(error).toBeUndefined();
    expect(text).toBe(content);
    await expectUnchanged(sse);
  });

  it('放行：工具呼叫參數裡 5000 個 A', async () => {
    const sse =
      chunk({
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name: 'write_file', arguments: JSON.stringify({ a: 'A'.repeat(5000) }) },
          },
        ],
      }) +
      chunk({}, 'tool_calls') +
      DONE;
    body = reply(sse);
    expect((await once()).error).toBeUndefined();
    await expectUnchanged(sse);
  });

  it('reasoning_content 是空字串時改讀 reasoning', async () => {
    const fired = await guard(chunk({ reasoning_content: '', reasoning: '具' }).repeat(256), 7);
    expect((fired.error as Error | undefined)?.name).toBe('StreamRepetitionError');
  });

  it('型錄條目關掉完成檢查（supportsFinishReason: false）照樣中斷', async () => {
    body = reply(chunk({ role: 'assistant', content: '' }) + each('具'.repeat(256)) + DONE);
    const model = createLiveModel(
      config({
        modelId: 'no-finish',
        models: [
          {
            ...DEFAULT_LIVE_MODEL_ENTRY,
            id: 'no-finish',
            compat: { supportsFinishReason: false },
          },
        ],
      }),
    );
    expectRepetition((await once(model)).error, '具');
  });

  it('使用者在重複途中按停止：不算重複、不重打', async () => {
    body = (response) => {
      response.write(chunk({ role: 'assistant', content: '' }) + each('具'.repeat(100)));
    };
    const stop = new AbortController();
    const log = new SessionLog('r');
    const model = createLiveModel(config());
    const error = await retryModelCall(
      streamRetryOptionsOf(config().retryPolicy),
      { log, signal: stop.signal },
      async () => {
        let seen = 0;
        for await (const _part of await model.stream('嗨', { signal: stop.signal })) {
          seen += 1;
          if (seen === 50) stop.abort();
        }
        stop.signal.throwIfAborted();
      },
    ).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeDefined();
    expect(messageOf(error)).not.toContain('重複');
    expect(hits).toBe(1);
    expect(log.events.filter((event) => event.type === 'llm/retry')).toHaveLength(0);
  });
});

/** 把一段 SSE 切成每次 `size` 個位元組交給守衛，回它交出來的位元組與拋出來的錯。 */
async function guard(
  text: string | Uint8Array,
  size: number,
  init: { status?: number; type?: string } = {},
) {
  const bytes = typeof text === 'string' ? Buffer.from(text) : text;
  let offset = 0;
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (offset >= bytes.length) {
          controller.close();
          return;
        }
        controller.enqueue(bytes.subarray(offset, offset + size));
        offset += size;
      },
      cancel() {
        cancelled = true;
      },
    },
    // 水位 0：不預讀，來源不會在守衛取消它之前就自己收尾。
    { highWaterMark: 0 },
  );
  const guarded = withStreamRepetitionGuard(() =>
    Promise.resolve(
      new Response(source, {
        status: init.status ?? 200,
        headers: { 'content-type': init.type ?? 'text/event-stream' },
      }),
    ),
  );
  const response = await guarded('http://fake');
  const got: Uint8Array[] = [];
  let error: unknown;
  try {
    for await (const part of response.body!) got.push(part);
  } catch (caught: unknown) {
    error = caught;
  }
  return { got: Buffer.concat(got), error, cancelled, sent: bytes };
}

/** 沒觸發時守衛交出來的位元組跟上游的一模一樣。 */
async function expectUnchanged(text: string): Promise<void> {
  const passed = await guard(text, 1_000_000);
  expect(passed.error).toBeUndefined();
  expect(passed.got.equals(Buffer.from(passed.sent))).toBe(true);
}

/** 只數被讀與被取消的上游，包上守衛。 */
async function watched() {
  const upstreamCalls = { pulls: 0, cancels: 0 };
  const source = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        upstreamCalls.pulls += 1;
        controller.enqueue(Buffer.from(each('好')));
      },
      cancel() {
        upstreamCalls.cancels += 1;
      },
    },
    { highWaterMark: 0 },
  );
  const response = await withStreamRepetitionGuard(() =>
    Promise.resolve(new Response(source, { headers: { 'content-type': 'text/event-stream' } })),
  )('http://fake');
  return { response, upstreamCalls };
}

describe('位元組層', () => {
  it('沒有人讀就不向上游預讀', async () => {
    const { upstreamCalls } = await watched();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(upstreamCalls.pulls).toBe(0);
  });

  it('下游取消會往上游傳', async () => {
    const { response, upstreamCalls } = await watched();
    await response.body!.cancel();
    expect(upstreamCalls.cancels).toBe(1);
  });

  it.each([
    ['解不開的 JSON', 'data: {"delta" oops\n\n'],
    ['delta 是 null', 'data: {"choices":[{"delta":null}]}\n\n'],
  ])('%s：守衛不吭聲、位元組原樣', async (_label, event) => {
    await expectUnchanged(event + each('好'));
  });

  it.each([1, 2, 3, 7, 1_000_000])('每次 %i 個位元組：255 放行且位元組不變', async (size) => {
    const passed = await guard(stream(each(`${'具'.repeat(255)}。${'具'.repeat(255)}`)), size);
    expect(passed.error).toBeUndefined();
    expect(passed.got.equals(Buffer.from(passed.sent))).toBe(true);
  });

  it.each([1, 2, 3, 7, 1_000_000])('每次 %i 個位元組：256 中斷並取消上游', async (size) => {
    const head = chunk({ role: 'assistant', content: '' }) + each('具'.repeat(255));
    const last = chunk({ content: '具' });
    const fired = await guard(head + last + each('後面還有很多'), size);
    expect(messageOf(fired.error)).toContain('「具」');
    expect((fired.error as Error).name).toBe('StreamRepetitionError');
    expect(fired.cancelled).toBe(true);
    // 觸發那一則之前的完整事件照交；那一則的結尾沒有交出去。
    const passed = fired.got.toString('utf8');
    expect(passed.startsWith(head)).toBe(true);
    expect(passed.length).toBeLessThan(head.length + last.length);
  });

  it('單一事件超過監看上限就放棄監看：之後的重複也原樣放行', async () => {
    const huge = `: ${'x'.repeat(INBAND_WATCH_MAX_CHARS + 200_000)}\n\n`;
    const passed = await guard(huge + each('具'.repeat(256)), 65_536);
    expect(passed.error).toBeUndefined();
    expect(passed.got.equals(passed.sent)).toBe(true);
  });

  it('CRLF 分隔的事件照樣認得', async () => {
    const fired = await guard(each('具'.repeat(256)).replaceAll('\n', '\r\n'), 7);
    expect(messageOf(fired.error)).toContain('「具」');
  });

  it.each([
    ['JSON 回應', { type: 'application/json' }],
    ['非 2xx', { status: 500 }],
  ])('%s 原樣放行', async (_label, init) => {
    const passed = await guard(each('具'.repeat(300)), 1_000_000, init);
    expect(passed.error).toBeUndefined();
    expect(passed.got.equals(Buffer.from(passed.sent))).toBe(true);
  });
});
