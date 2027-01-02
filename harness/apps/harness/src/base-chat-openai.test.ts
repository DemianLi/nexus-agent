/**
 * `BaseChatOpenAI` 對 `@langchain/openai@1.5.10` 的 `ChatOpenAI` 的差分測試。
 *
 * 兩顆用 `createLiveModel` 組出來的**同一份欄位**（同一疊 fetch、同一個 `onFailedAttempt`），輪流打同一個 loopback 假端點、
 * 收同一份腳本回應。比兩樣：端點收到的請求（本文逐位元組、標頭）相同；模型交出來的東西（callback 收到的每一則、回傳值或拋出的錯）
 * 相同。換錯（`translateFailure`）在子類上、不在這兩顆裡，所以錯誤比的是轉接器自己交出來的那一顆。
 *
 * @module
 */

import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from '@langchain/core/messages';
import type { AIMessageChunk, BaseMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { EventBus, LLM_STREAM_CONFIG_KEY, SessionLog, toLoggedMessage } from '@nexus/core';
import type { ModelStreamAround, ModelStreamChunk } from '@nexus/core';
import { openModelCall, reportedAttemptUsage } from '@nexus/core/src/model-call-scope.js';
import { publicToolName } from '@nexus/plugin-mcp';
import { ChatOpenAI } from '@langchain/openai';
import type { ChatOpenAIFields } from '@langchain/openai';
import type { ChatCompletionChunk } from 'openai/resources/chat/completions';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it } from 'vitest';
import { z } from 'zod';

import { BaseChatOpenAI, toCompletionsMessages, toCompletionsTool } from './base-chat-openai.js';
import { GatedChatOpenAI } from './gated-chat-openai.js';
import { ReplayChatModel } from './llm-replay.js';
import { ScriptedChatModel } from './scripted-model.js';
import { RequestGate } from './request-gate.js';
import type { BaseChatOpenAIFields } from './base-chat-openai.js';
import { classifyTurnFailure, createLiveModel, LIVE_API_KEY_ENV } from './live-model.js';
import { MEASURED_MODELS } from './eval/tiers.js';
import { liveModelConfigSchema } from './live-model-config.js';
import { listenHttp } from './fake-openai.testkit.js';

type Script = (response: ServerResponse) => void;

interface Received {
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

let server: Awaited<ReturnType<typeof listenHttp>>;
let baseUrl: string;
let received: Received[] = [];
let script: Script = (response) => response.end();
let savedKey: string | undefined;

beforeEach(async () => {
  received = [];
  savedKey = process.env[LIVE_API_KEY_ENV];
  process.env[LIVE_API_KEY_ENV] = 'fake-key-for-loopback';
  server = await listenHttp((request, response) => {
    const parts: Buffer[] = [];
    request.on('data', (part: Buffer) => parts.push(part));
    request.on('end', () => {
      received.push({ headers: request.headers, body: Buffer.concat(parts).toString('utf8') });
      script(response);
    });
  });
  baseUrl = server.baseUrl;
});

afterEach(async () => {
  if (savedKey === undefined) delete process.env[LIVE_API_KEY_ENV];
  else process.env[LIVE_API_KEY_ENV] = savedKey;
  await server.close({ closeAllConnections: true });
});

const sse = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
const chunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
  sse({
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'fake',
    system_fingerprint: 'fp',
    service_tier: 'default',
    choices: [{ index: 0, delta, finish_reason: finish }],
  });
const usage = sse({
  id: 'c1',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'fake',
  choices: [],
  usage: {
    prompt_tokens: 11,
    completion_tokens: 7,
    total_tokens: 18,
    prompt_tokens_details: { cached_tokens: 4 },
    completion_tokens_details: { reasoning_tokens: 3 },
  },
});
const DONE = 'data: [DONE]\n\n';

const streamOf =
  (...frames: string[]): Script =>
  (response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const frame of frames) response.write(frame);
    response.end();
  };

const jsonOf =
  (status: number, body: unknown): Script =>
  (response) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(body));
  };

const TEXT_STREAM = streamOf(
  chunk({ role: 'assistant', content: '', reasoning_content: '先想' }),
  chunk({ reasoning_content: '一下' }),
  chunk({ content: '報表要' }),
  chunk({ content: '按部門' }, 'stop'),
  usage,
  DONE,
);

const TOOL_STREAM = streamOf(
  chunk({
    role: 'assistant',
    content: null,
    tool_calls: [
      { index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '' } },
    ],
  }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '"/a.txt"}' } }] }),
  chunk({
    tool_calls: [
      { index: 1, id: 'call_2', type: 'function', function: { name: 'ls', arguments: '{}' } },
    ],
  }),
  chunk({}, 'tool_calls'),
  usage,
  DONE,
);

const readFile = tool(async () => '', {
  name: 'read_file',
  description: '讀檔',
  schema: z.object({ path: z.string().describe('路徑'), limit: z.number().optional() }),
});
const LS_TOOL = {
  type: 'function',
  function: { name: 'ls', description: '列目錄', parameters: { type: 'object', properties: {} } },
} as const;

const HISTORY: BaseMessage[] = [
  new SystemMessage('你是助理。'),
  new HumanMessage('幫我看 /a.txt'),
  new AIMessage({
    content: [
      { type: 'reasoning', reasoning: '要讀檔' },
      { type: 'text', text: '我先讀。' },
    ],
    tool_calls: [{ id: 'call_0', name: 'read_file', args: { path: '/a.txt' }, type: 'tool_call' }],
    additional_kwargs: { reasoning_content: '要讀檔' },
  }),
  new ToolMessage({ tool_call_id: 'call_0', content: '內容' }),
  new AIMessage({ content: '', tool_calls: [{ id: 'call_9', name: 'ls', args: {} }] }),
  new ToolMessage({ tool_call_id: 'call_9', content: [] }),
  new AIMessage({
    content: [{ type: 'text', text: 'v1 那一則' }],
    response_metadata: { output_version: 'v1' },
  }),
  new HumanMessage({
    content: [
      { type: 'text', text: '看這些附件' },
      { type: 'image', source_type: 'base64', mime_type: 'image/png', data: 'iVBORw0KGgo=' },
      { type: 'image', source_type: 'url', url: 'https://example.invalid/a.png' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'low' } },
      {
        type: 'file',
        source_type: 'base64',
        mime_type: 'application/pdf',
        data: 'JVBERi0=',
        metadata: { filename: '報告.pdf' },
      },
      {
        type: 'file',
        source_type: 'url',
        url: 'data:text/plain;base64,5aSn',
        metadata: { name: '說明.txt' },
      },
      { type: 'audio', source_type: 'base64', mime_type: 'audio/wav', data: 'UklGRg==' },
    ],
  }),
];

/** 收下 callback 交給 handler 的每一則；帶 `lc_prefer_chat_model_stream_events` 時 core 走 `_streamChatModelEvents`。 */
class Recorder extends BaseCallbackHandler {
  name = 'differential-recorder';
  readonly calls: unknown[] = [];
  lc_prefer_chat_model_stream_events: boolean;
  lc_prefer_streaming: boolean;

  constructor(mode: 'events' | 'tokens' | 'none') {
    super();
    this.lc_prefer_chat_model_stream_events = mode === 'events';
    this.lc_prefer_streaming = mode === 'tokens';
  }

  override handleChatModelStart(...args: unknown[]): void {
    this.calls.push(['start', ...args]);
  }

  handleChatModelStreamEvent(event: unknown): void {
    this.calls.push(['event', event]);
  }

  override handleLLMNewToken(...args: unknown[]): void {
    this.calls.push(['token', ...args]);
  }

  override handleLLMEnd(...args: unknown[]): void {
    this.calls.push(['end', ...args]);
  }

  override handleLLMError(error: unknown): void {
    this.calls.push(['error', errorShape(error)]);
  }
}

function errorShape(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const fields = error as Error & Record<string, unknown>;
  return {
    constructor: error.constructor.name,
    name: error.name,
    message: error.message,
    lc_error_code: fields['lc_error_code'],
    status: fields['status'],
    code: classifyTurnFailure(error).code,
    cause: errorShape(fields['cause']),
  };
}

/** JSON 來回一次：比的是 handler 與線上看得到的東西，類別實例照它們自己的 `toJSON`。 */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null));

interface Outcome {
  readonly requests: readonly {
    readonly headers: Record<string, unknown>;
    readonly body: string;
  }[];
  readonly calls: unknown;
  /** fetch 層回報給這次呼叫範圍的用量（`withStreamUsageReport`）。 */
  readonly usage: unknown;
  readonly result: unknown;
  readonly thrown: unknown;
}

type Call = (model: BaseChatModel, config: Record<string, unknown>) => Promise<unknown>;

async function outcomeOf(
  model: BaseChatModel,
  call: Call,
  mode: 'events' | 'tokens' | 'none',
  runId: string,
): Promise<Outcome> {
  received = [];
  const recorder = new Recorder(mode);
  let result: unknown;
  let thrown: unknown;
  let usage: unknown;
  // 包在一次模型呼叫的範圍裡，fetch 層的用量回報才有地方交（範圍外 `beginAttemptReport` 回 `undefined`、整條不走）。
  const log = new SessionLog('differential');
  await openModelCall(log, () => 1).run(async () => {
    try {
      result = await call(model, { callbacks: [recorder], runId });
    } catch (error: unknown) {
      thrown = errorShape(error);
    }
    usage = reportedAttemptUsage(log);
  });
  return {
    requests: received.map(({ headers, body }) => ({
      headers: { ...headers, host: undefined },
      body,
    })),
    calls: plain(recorder.calls),
    usage: plain(usage),
    result: plain(result),
    thrown,
  };
}

/**
 * 比對前一律剝掉的一格：`ChatOpenAI` 在 callback 的 `metadata.versions` 記了 `@langchain/openai` 的版號，`BaseChatOpenAI` 不經那個套件、不記。
 * repo 裡沒有程式讀它；選用的 LangSmith tracer（`tracing.ts` 開的）會把 metadata 整包送出。剝掉之前先確定它真的在，免得這一格靜靜變成別的差異。
 */
function withoutOpenAIVersion(outcome: Outcome): Outcome {
  const calls = outcome.calls as unknown[][];
  for (const call of calls) {
    if (call[0] !== 'start') continue;
    const versions = (call[7] as { versions?: Record<string, unknown> } | undefined)?.versions;
    expect(versions?.['@langchain/openai']).toBe('1.5.10');
    delete versions!['@langchain/openai'];
  }
  return outcome;
}

function withoutNoise(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutNoise);
  if (typeof node !== 'object' || node === null) return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(
        ([key, value]) => key !== '$schema' && !(key === 'additionalProperties' && value === false),
      )
      .map(([key, value]) => [key, withoutNoise(value)]),
  );
}

function slimToolDefinitions(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(slimToolDefinitions);
  if (typeof node !== 'object' || node === null) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => {
      const fn = value as { parameters?: unknown; strict?: unknown } | null;
      if (key !== 'function' || fn?.parameters === undefined || fn.strict === true)
        return [key, slimToolDefinitions(value)];
      return [key, { ...fn, parameters: withoutNoise(fn.parameters) }];
    }),
  );
}

/**
 * 比對前把 `ChatOpenAI` 那一側的工具定義換成我們送的形狀（已知的差異「工具的參數 schema」）：請求本文、`content-length`，
 * 以及 callback 收到的呼叫參數。
 */
function withSlimmedTools(outcome: Outcome): Outcome {
  const requests = outcome.requests.map(({ headers, body }) => {
    const slimmed = JSON.stringify(slimToolDefinitions(JSON.parse(body)));
    if (slimmed === body) return { headers, body };
    const length = String(Buffer.byteLength(slimmed));
    return { headers: { ...headers, 'content-length': length }, body: slimmed };
  });
  return { ...outcome, requests, calls: slimToolDefinitions(outcome.calls) };
}

/** 用 `createLiveModel` 組出來的欄位建兩顆，跑同一個呼叫，回兩邊的結果。 */
async function both(
  call: Call,
  mode: 'events' | 'tokens' | 'none',
  tweak: (fields: BaseChatOpenAIFields) => BaseChatOpenAIFields = (fields) => fields,
  config: Record<string, unknown> = {},
): Promise<{ readonly next: Outcome; readonly old: Outcome }> {
  const fields = tweak(createLiveModel(liveModelConfigSchema.parse({ baseUrl, ...config })).fields);
  const runId = randomUUID();
  const next = await outcomeOf(new BaseChatOpenAI(fields), call, mode, runId);
  const old = await outcomeOf(
    new ChatOpenAI(fields as ChatOpenAIFields) as never,
    call,
    mode,
    runId,
  );
  return { next, old: withSlimmedTools(withoutOpenAIVersion(old)) };
}

const invoke =
  (messages: BaseMessage[], options: Record<string, unknown> = {}): Call =>
  (model, config) =>
    model.invoke(messages, { ...options, ...config });

const invokeWithTools =
  (messages: BaseMessage[], options: Record<string, unknown> = {}): Call =>
  (model, config) =>
    model.bindTools!([readFile, LS_TOOL], { tool_choice: 'auto', ...options }).invoke(
      messages,
      config,
    );

const MODES = ['events', 'tokens', 'none'] as const;

const HTTP_FAILURES = [
  [
    400,
    {
      error: {
        message: "This model's maximum context length is 1000 tokens.",
        type: 'BadRequestError',
      },
    },
  ],
  [
    400,
    {
      error: {
        message: 'max_tokens must be at least 1, got -5. (parameter=max_tokens, value=-5)',
        param: 'max_tokens',
      },
    },
  ],
  [
    400,
    {
      error: {
        message: 'messages with role tool must follow tool_calls',
        type: 'invalid_request_error',
      },
    },
  ],
  [401, { error: { message: 'bad key', type: 'authentication_error' } }],
  [404, { error: { message: 'no such model' } }],
  [410, { error: { message: 'model gone' } }],
  [429, { error: { message: 'slow down' } }],
  [500, { error: { message: 'boom' } }],
] as const;

/** 串流回應的那幾條：文字、工具呼叫、附件、串流內錯誤、閒置逾時、沒有結束原因。 */
function defineStreamCases(mode: 'events' | 'tokens'): void {
  it('文字串流（含推理與用量）', async () => {
    script = TEXT_STREAM;
    const { next, old } = await both(invoke([new HumanMessage('嗨')]), mode);
    expect(next.requests).toHaveLength(1);
    expect(next.thrown).toBeUndefined();
    expect(next.usage).toMatchObject({ inputTokens: 11, cacheReadTokens: 4 });
    expect(next).toEqual(old);
  });

  it('工具呼叫：bindTools、分段的參數、兩顆並行', async () => {
    script = TOOL_STREAM;
    const { next, old } = await both(invokeWithTools(HISTORY), mode);
    expect(next.requests).toHaveLength(1);
    expect(next.thrown).toBeUndefined();
    expect(next).toEqual(old);
  });

  it('歷史裡的工具結果、v1 訊息與各種附件區塊', async () => {
    script = TEXT_STREAM;
    const { next, old } = await both(invoke(HISTORY, { stop: ['。'] }), mode);
    expect(next.requests).toHaveLength(1);
    expect(next).toEqual(old);
  });

  it('串流內的錯誤信封（第一則就是）', async () => {
    script = streamOf(sse({ error: { message: '上游忙', code: 503 } }));
    const { next, old } = await both(invoke([new HumanMessage('嗨')]), mode);
    expect(next.thrown).toBeDefined();
    expect(next).toEqual(old);
  });

  it('串流內的錯誤信封（吐了內容之後）', async () => {
    script = streamOf(
      chunk({ role: 'assistant', content: '報表' }),
      sse({ error: { message: '上游忙', code: 503 } }),
    );
    const { next, old } = await both(invoke([new HumanMessage('嗨')]), mode);
    expect(next.thrown).toBeDefined();
    expect(next).toEqual(old);
  });

  it('第一則之後停住：閒置逾時', async () => {
    script = (response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ role: 'assistant', content: '報表' }));
    };
    const { next, old } = await both(invoke([new HumanMessage('嗨')]), mode, undefined, {
      streamIdleTimeoutMs: 300,
    });
    expect(next.thrown).toBeDefined();
    expect(next).toEqual(old);
  });

  it('沒有 finish_reason 就 EOF', async () => {
    script = streamOf(chunk({ role: 'assistant', content: '報表' }));
    const { next, old } = await both(invoke([new HumanMessage('嗨')]), mode);
    expect(next.thrown).toBeDefined();
    expect(next).toEqual(old);
  });
}

describe('BaseChatOpenAI 跟 ChatOpenAI 送出與交出的東西逐一相同', () => {
  for (const mode of MODES) {
    describe(`callback 模式：${mode}`, () => {
      // 沒有偏好串流的 handler 時 core 走 `_generate`，送的是非串流請求；串流回應那幾條只在兩種串流模式跑，非串流另有一條。
      if (mode !== 'none') defineStreamCases(mode);

      for (const [status, body] of HTTP_FAILURES) {
        it(`HTTP ${status}：${body.error.message.slice(0, 24)}`, async () => {
          script = jsonOf(status, body);
          const { next, old } = await both(invoke([new HumanMessage('嗨')]), mode);
          expect(next.thrown).toBeDefined();
          expect(next).toEqual(old);
        });
      }
    });
  }

  it('非串流的回應（沒有偏好串流的 handler：走 _generate）', async () => {
    script = jsonOf(200, {
      id: 'c1',
      object: 'chat.completion',
      created: 0,
      model: 'fake',
      system_fingerprint: 'fp',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '我來讀',
            reasoning_content: '想',
            tool_calls: [
              {
                id: 'call_1',
                type: 'function',
                function: { name: 'read_file', arguments: '{"path":"/a"}' },
              },
              { id: 'call_2', type: 'function', function: { name: 'ls', arguments: '{壞' } },
            ],
          },
        },
      ],
      usage: {
        prompt_tokens: 11,
        completion_tokens: 7,
        total_tokens: 18,
        prompt_tokens_details: { cached_tokens: 4 },
        completion_tokens_details: { reasoning_tokens: 3 },
      },
    });
    const { next, old } = await both(invokeWithTools(HISTORY), 'none');
    expect(next.requests).toHaveLength(1);
    expect(next.thrown).toBeUndefined();
    expect(next).toEqual(old);
  });

  it('modelKwargs（標題那一顆的關推理）與推理模型的參數', async () => {
    script = TEXT_STREAM;
    const { next, old } = await both(
      invoke([new SystemMessage('系統'), new HumanMessage('嗨')], { reasoning: { effort: 'low' } }),
      'events',
      (fields) => ({
        ...fields,
        model: 'o3-mini',
        modelKwargs: { chat_template_kwargs: { thinking: false } },
      }),
    );
    expect(next.requests).toHaveLength(1);
    expect(next).toEqual(old);
  });

  it('withConfig 帶的預設與 tool_choice 指名', async () => {
    script = TOOL_STREAM;
    const call: Call = (model, config) =>
      model.bindTools!([readFile], { tool_choice: 'read_file', strict: true } as never)
        .withConfig({ stop: ['停'] })
        .invoke([new HumanMessage('讀')], config);
    const { next, old } = await both(call, 'events');
    expect(next.requests).toHaveLength(1);
    expect(next).toEqual(old);
  });

  it('stream()：消費者拿到的片段相同', async () => {
    script = TOOL_STREAM;
    const call: Call = async (model, config) => {
      const parts: unknown[] = [];
      for await (const part of await model.bindTools!([readFile, LS_TOOL]).stream(
        [new HumanMessage('讀')],
        config,
      ))
        parts.push(part);
      return parts;
    };
    const { next, old } = await both(call, 'none');
    expect(next.requests).toHaveLength(1);
    expect(next).toEqual(old);
  });

  it('呼叫前就中止', async () => {
    script = TEXT_STREAM;
    const call: Call = (model, config) =>
      model.invoke([new HumanMessage('嗨')], { ...config, signal: AbortSignal.abort() });
    const { next, old } = await both(call, 'events');
    expect(next.thrown).toBeDefined();
    expect(next).toEqual(old);
  });

  it('設了 OPENAI_ORGANIZATION：兩邊都送 OpenAI-Organization，序列化也相同', async () => {
    const saved = process.env['OPENAI_ORGANIZATION'];
    process.env['OPENAI_ORGANIZATION'] = 'org-loopback';
    try {
      script = TEXT_STREAM;
      const { next, old } = await both(invoke([new HumanMessage('嗨')]), 'events');
      expect(next.requests[0]?.headers['openai-organization']).toBe('org-loopback');
      expect(next).toEqual(old);
    } finally {
      if (saved === undefined) delete process.env['OPENAI_ORGANIZATION'];
      else process.env['OPENAI_ORGANIZATION'] = saved;
    }
  });

  it('模型物件上被讀的那幾格：出貨型錄與量過的每一顆都相同', () => {
    const shipped = liveModelConfigSchema.parse({ baseUrl }).models.map((entry) => entry.id);
    for (const id of new Set([...shipped, ...MEASURED_MODELS.map((tier) => tier.modelId)])) {
      const fields = {
        ...createLiveModel(liveModelConfigSchema.parse({ baseUrl })).fields,
        model: id,
      };
      const surface = (model: BaseChatModel) => ({
        profile: model.profile,
        llmType: model._llmType(),
        name: model.getName(),
        id: model.toJSON().id,
        model: (model as unknown as { model: unknown }).model,
      });
      expect(surface(new BaseChatOpenAI(fields))).toEqual(
        surface(new ChatOpenAI(fields as ChatOpenAIFields) as never),
      );
    }
  });
});

/** `BaseChatOpenAI` 刻意跟 `ChatOpenAI` 不同的地方：每一格先確認 `ChatOpenAI` 那邊真的是那樣，免得它靜靜變成別的差異。 */
describe('已知的差異', () => {
  it('工具的參數 schema：舊的帶 `$schema` 與 `additionalProperties: false`，新殼不送', async () => {
    script = TOOL_STREAM;
    const fields = createLiveModel(liveModelConfigSchema.parse({ baseUrl })).fields;
    const parametersOf = async (model: BaseChatModel): Promise<unknown> => {
      const outcome = await outcomeOf(model, invokeWithTools(HISTORY), 'none', randomUUID());
      const body = JSON.parse(outcome.requests[0]!.body) as {
        tools: { function: { parameters: unknown } }[];
      };
      return body.tools[0]!.function.parameters;
    };
    const old = await parametersOf(new ChatOpenAI(fields as ChatOpenAIFields) as never);
    expect(old).toHaveProperty(['$schema']);
    expect(old).toHaveProperty('additionalProperties', false);
    const next = await parametersOf(new BaseChatOpenAI(fields));
    expect(next).toEqual(withoutNoise(old));
  });

  it('工具的參數 schema：只拿掉 schema 位置上的，同名的參數、資料值與 `strict` 工具原樣', () => {
    const parameters = {
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      type: 'object',
      properties: {
        $schema: { type: 'string', default: { additionalProperties: false } },
        rows: {
          type: 'array',
          items: { type: 'object', properties: {}, additionalProperties: false },
        },
        free: { type: 'object', additionalProperties: { type: 'string' } },
      },
      additionalProperties: false,
    };
    const tool = { type: 'function', function: { name: 'x', parameters } };
    const sent = toCompletionsTool(tool, {}) as typeof tool;
    expect(sent.function.parameters).toEqual({
      type: 'object',
      properties: {
        $schema: { type: 'string', default: { additionalProperties: false } },
        rows: { type: 'array', items: { type: 'object', properties: {} } },
        free: { type: 'object', additionalProperties: { type: 'string' } },
      },
    });
    const strict = toCompletionsTool(tool, { strict: true }) as typeof tool;
    expect(strict.function.parameters).toEqual(parameters);
  });

  const MAX = Number.MAX_SAFE_INTEGER;
  /** 每種寫法各一格；`keep` 開頭的是不該動的那一邊。 */
  const defaulted = () => ({
    type: 'object',
    properties: {
      flag: { type: 'boolean', default: false },
      typed: { type: ['string', 'null'], default: null, description: 'd' },
      wide: { type: ['string', 'number', 'null'], default: null },
      any: { anyOf: [{ type: 'integer', maximum: MAX }, { type: 'null' }], default: null },
      anyWide: { anyOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }], default: null },
      int: { type: 'integer', minimum: -MAX, maximum: MAX },
      keepBounds: { type: 'integer', minimum: 0, maximum: 10 },
      keepNullable: { type: ['string', 'null'] },
      keepAnyNullable: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      keepNotNullable: { type: 'string', default: null },
      keepNoNullType: { type: ['string', 'number'], default: null },
      keepNoNullBranch: { anyOf: [{ type: 'string' }, { type: 'number' }], default: null },
      keepOnlyNull: { type: ['null'], default: null },
      keepOnlyNullBranch: { anyOf: [{ type: 'null' }], default: null },
      keepNoType: { default: null },
      nested: {
        type: 'array',
        items: {
          type: 'object',
          properties: { inner: { type: 'string', default: 'x' } },
          required: ['inner'],
        },
      },
      keepEmpty: { type: 'object', properties: {}, required: [] },
      plain: { type: 'string' },
    },
    required: ['flag', 'typed', 'any', 'plain', 'nested', 'ghost'],
    anyOf: [{ required: ['flag'] }],
  });

  it('非 MCP 工具：有 `default` 的不列必填，拿掉安全整數上下限與「預設 null 又可為 null」', () => {
    const tool = { type: 'function', function: { name: 'x', parameters: defaulted() } };
    const sent = toCompletionsTool(tool, {}) as typeof tool;
    const expected = {
      type: 'object',
      properties: {
        flag: { type: 'boolean', default: false },
        typed: { type: 'string', description: 'd' },
        wide: { type: ['string', 'number'] },
        any: { type: 'integer' },
        anyWide: { anyOf: [{ type: 'string' }, { type: 'number' }] },
        int: { type: 'integer' },
        keepBounds: { type: 'integer', minimum: 0, maximum: 10 },
        keepNullable: { type: ['string', 'null'] },
        keepAnyNullable: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        keepNotNullable: { type: 'string', default: null },
        keepNoNullType: { type: ['string', 'number'], default: null },
        keepNoNullBranch: { anyOf: [{ type: 'string' }, { type: 'number' }], default: null },
        keepOnlyNull: { type: ['null'], default: null },
        keepOnlyNullBranch: { anyOf: [{ type: 'null' }], default: null },
        keepNoType: { default: null },
        nested: {
          type: 'array',
          items: { type: 'object', properties: { inner: { type: 'string', default: 'x' } } },
        },
        keepEmpty: { type: 'object', properties: {}, required: [] },
        plain: { type: 'string' },
      },
      required: ['plain', 'nested', 'ghost'],
      anyOf: [{ required: ['flag'] }],
    };
    expect(sent.function.parameters).toEqual(expected);
    // `bindTools` 轉過一次，送請求前再轉一次。
    expect((toCompletionsTool(sent, {}) as typeof tool).function.parameters).toEqual(expected);
  });

  it.each(['x', 'mcpx', 'a_mcp__b'])(
    '名字不是 `mcp__` 開頭、沒寫 `type`、`strict: false` 的 %s 照樣精簡',
    (name) => {
      const parameters = {
        type: 'object',
        properties: { n: { type: 'number', default: 1 } },
        required: ['n'],
      };
      const bare = { function: { name, parameters } };
      const typed = { type: 'function', function: { name, parameters, strict: false } };
      for (const tool of [bare, typed]) {
        const sent = toCompletionsTool(tool, {}) as typeof bare;
        expect(sent.function.parameters).not.toHaveProperty('required');
      }
    },
  );

  it('沒有 `function` 的形狀原樣交回', () => {
    const tool = { name: 'x', input_schema: { type: 'object' } };
    expect(toCompletionsTool(tool, {})).toEqual({ name: 'x', input_schema: { type: 'object' } });
  });

  it('MCP 工具與 `strict` 工具：同樣的寫法原樣送', () => {
    const name = publicToolName('s', 'x');
    const mcp = { type: 'function', function: { name, parameters: defaulted() } };
    expect((toCompletionsTool(mcp, {}) as typeof mcp).function.parameters).toEqual(defaulted());
    const own = { type: 'function', function: { name: 'x', parameters: defaulted() } };
    const sent = toCompletionsTool(own, { strict: true }) as typeof own;
    expect(sent.function.parameters).toEqual(defaulted());
  });

  it('拿 JSON Schema 驗參數的工具：少填會被擋，所以轉幾次 `required` 都照宣告的送', async () => {
    const schema = {
      type: 'object' as const,
      properties: { n: { type: 'number', default: 1 } },
      required: ['n'],
    };
    const raw = tool(async () => 'ok', { name: 'p', description: 'd', schema });
    await expect(raw.invoke({} as never)).rejects.toThrow();
    const sent = toCompletionsTool(raw, {}) as { function: { parameters: unknown } };
    const again = toCompletionsTool(sent, { strict: false }) as typeof sent;
    expect(sent.function.parameters).toEqual(schema);
    expect(again.function.parameters).toEqual(schema);
    expect(JSON.stringify(again)).not.toContain('validated');
  });

  const RESPONSES_ONLY: readonly [string, Record<string, unknown>][] = [
    ['previous_response_id', { previous_response_id: 'resp_1' }],
    ['text', { text: { format: { type: 'text' } } }],
    ['truncation', { truncation: 'auto' }],
    ['include', { include: ['reasoning.encrypted_content'] }],
    ['reasoning.summary', { reasoning: { summary: 'auto' } }],
  ];
  for (const [name, options] of RESPONSES_ONLY) {
    it(`只有 Responses 收的呼叫選項（${name}）：舊的改打 Responses，新殼拋、不送`, async () => {
      script = jsonOf(400, { error: { message: 'loopback', type: 'invalid_request_error' } });
      const { next, old } = await both(invoke([new HumanMessage('嗨')], options), 'none');
      expect(Object.keys(JSON.parse(old.requests[0]!.body) as object)).toContain('input');
      expect(next.requests).toHaveLength(0);
      expect((next.thrown as { message: string }).message).toContain(name);
    });
  }

  it('json_schema 的 response_format：舊的改走 chat.completions.parse，新殼拋、不送', async () => {
    script = jsonOf(400, { error: { message: 'loopback', type: 'invalid_request_error' } });
    const responseFormat = {
      type: 'json_schema',
      json_schema: { name: 'answer', schema: { type: 'object', properties: {} } },
    };
    const { next, old } = await both(
      invoke([new HumanMessage('嗨')], { response_format: responseFormat }),
      'none',
    );
    expect(old.requests[0]!.headers['x-stainless-helper-method']).toBe('chat.completions.parse');
    expect(next.requests).toHaveLength(0);
    expect((next.thrown as { message: string }).message).toContain('json_schema');
  });

  it('型號名偏好 Responses（含 codex、gpt-5.x-pro）：舊的改打 Responses，新殼照打 Chat Completions', async () => {
    for (const model of ['gpt-5.5-pro', 'my-codex']) {
      script = TEXT_STREAM;
      const { next, old } = await both(invoke([new HumanMessage('嗨')]), 'events', (fields) => ({
        ...fields,
        model,
      }));
      expect(Object.keys(JSON.parse(old.requests[0]!.body) as object)).toContain('input');
      expect(Object.keys(JSON.parse(next.requests[0]!.body) as object)).toContain('messages');
    }
  });

  it('generate() 合併的 llmOutput：舊的有 tokenUsage，新殼沒有', async () => {
    const fields = createLiveModel(liveModelConfigSchema.parse({ baseUrl })).fields;
    const llmOutputOf = async (model: BaseChatModel) => {
      script = jsonOf(200, {
        id: 'c1',
        object: 'chat.completion',
        created: 0,
        model: 'fake',
        choices: [
          { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '好' } },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      });
      return (await model.generate([[new HumanMessage('嗨')]])).llmOutput;
    };
    expect(await llmOutputOf(new ChatOpenAI(fields as ChatOpenAIFields) as never)).toEqual({
      tokenUsage: { promptTokens: 3, completionTokens: 1, totalTokens: 4 },
    });
    expect(await llmOutputOf(new BaseChatOpenAI(fields))).toBeUndefined();
  });

  it('profile：OpenAI 自家型號舊的查得到 maxInputTokens，新殼是 {}', () => {
    const fields = {
      ...createLiveModel(liveModelConfigSchema.parse({ baseUrl })).fields,
      model: 'gpt-4o',
    };
    expect(
      (new ChatOpenAI(fields as ChatOpenAIFields) as unknown as BaseChatModel).profile
        .maxInputTokens,
    ).toBeTypeOf('number');
    expect(new BaseChatOpenAI(fields).profile).toEqual({});
  });
});

/** 帶 `llm/stream` 環繞函式的 config，同 `model-node.ts` 放的位置。 */
const aroundConfig = (around: ModelStreamAround, config: Record<string, unknown> = {}) => ({
  ...config,
  configurable: {
    ...(config['configurable'] as object | undefined),
    [LLM_STREAM_CONFIG_KEY]: around,
  },
});

/** 轉交的環繞函式：記下每一顆 chunk 與被叫了幾次。 */
function passThrough(): { around: ModelStreamAround; chunks: ModelStreamChunk[]; calls: number } {
  const seen = { chunks: [] as ModelStreamChunk[], calls: 0 };
  const around: ModelStreamAround = (next) => {
    seen.calls += 1;
    return (async function* () {
      for await (const part of next()) {
        seen.chunks.push(part);
        yield part;
      }
    })();
  };
  return Object.assign(seen, { around });
}

/** 深度走訪：找得到那顆函式或內部鍵就回真。 */
function holdsAround(value: unknown, around: unknown, seen = new Set<object>()): boolean {
  if (value === around) return true;
  if (typeof value === 'string') return value === LLM_STREAM_CONFIG_KEY;
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  return Reflect.ownKeys(value).some(
    (key) =>
      key === LLM_STREAM_CONFIG_KEY ||
      holdsAround((value as Record<PropertyKey, unknown>)[key], around, seen),
  );
}

const liveFields = (config: Record<string, unknown> = {}) =>
  createLiveModel(liveModelConfigSchema.parse({ baseUrl, ...config })).fields;

/** 跑一次、收 callback 原物件（不經 JSON），回 recorder 與結果。 */
async function runRaw(
  model: BaseChatModel,
  call: Call,
  mode: 'events' | 'tokens' | 'none',
): Promise<{ recorder: Recorder; result: unknown; thrown: unknown }> {
  const recorder = new Recorder(mode);
  let result: unknown;
  let thrown: unknown;
  const log = new SessionLog('around');
  await openModelCall(log, () => 1).run(async () => {
    try {
      result = await call(model, { callbacks: [recorder] });
    } catch (error: unknown) {
      thrown = error;
    }
  });
  return { recorder, result, thrown };
}

const framesOf = (...frames: string[]): unknown[] =>
  frames
    .filter((frame) => frame !== DONE)
    .map((frame) => JSON.parse(frame.slice('data: '.length)) as unknown);

const TEXT_FRAMES = [
  chunk({ role: 'assistant', content: '', reasoning_content: '先想' }),
  chunk({ reasoning_content: '一下' }),
  chunk({ content: '報表要' }),
  chunk({ content: '按部門' }, 'stop'),
  usage,
];

describe('llm/stream 的環繞函式（native 經 configurable 交進來）', () => {
  for (const mode of MODES) {
    for (const [label, respond] of [
      ['成功', TEXT_STREAM],
      ['失敗', jsonOf(500, { error: { message: 'boom' } })],
    ] as const) {
      it(`callback 收到的參數裡找不到環繞函式與內部鍵（${mode}，${label}）`, async () => {
        script = respond;
        const { around } = passThrough();
        const { recorder, thrown } = await runRaw(
          new BaseChatOpenAI(liveFields()),
          (model, config) => model.invoke([new HumanMessage('嗨')], aroundConfig(around, config)),
          mode,
        );
        expect(thrown === undefined).toBe(label === '成功');
        const kinds = recorder.calls.map((call) => (call as unknown[])[0]);
        expect(kinds).toContain('start');
        expect(kinds).toContain(label === '成功' ? 'end' : 'error');
        if (label === '成功' && mode === 'tokens') expect(kinds).toContain('token');
        expect(holdsAround(recorder.calls, around)).toBe(false);
      });
    }
  }

  it('三條路各打一次，環繞函式各被叫一次', async () => {
    script = TEXT_STREAM;
    const paths: [string, 'events' | 'tokens' | 'none', Call][] = [
      ['invoke → _generate', 'none', invoke([new HumanMessage('嗨')])],
      ['invoke → _streamChatModelEvents', 'events', invoke([new HumanMessage('嗨')])],
      [
        'stream() → _streamResponseChunks',
        'none',
        async (model, config) => {
          for await (const _ of await model.stream([new HumanMessage('嗨')], config)) continue;
        },
      ],
    ];
    for (const [label, mode, call] of paths) {
      received = [];
      const seen = passThrough();
      const { thrown } = await runRaw(
        new BaseChatOpenAI(liveFields()),
        (model, config) => call(model, aroundConfig(seen.around, config)),
        mode,
      );
      expect(thrown, label).toBeUndefined();
      expect(seen.calls, label).toBe(1);
      expect(received, label).toHaveLength(1);
    }
  });

  it('環繞函式拿到的就是 SDK 的原始 chunk，跟端點送的逐顆相等', async () => {
    script = TEXT_STREAM;
    const seen = passThrough();
    await runRaw(
      new BaseChatOpenAI(liveFields()),
      invoke([new HumanMessage('嗨')], aroundConfig(seen.around)),
      'events',
    );
    expect(plain(seen.chunks)).toEqual(framesOf(...TEXT_FRAMES));
  });

  it('監聽者短路（不叫 next、自己 yield）：端點收到 0 個請求，回覆來自監聽者', async () => {
    script = TEXT_STREAM;
    const around: ModelStreamAround = () =>
      (async function* () {
        yield { choices: [{ index: 0, delta: { role: 'assistant', content: '快取的' } }] };
        yield { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
      })();
    for (const mode of MODES) {
      received = [];
      // 數 fetch 的呼叫，再等一個 macrotask 才看端點：沒等到的請求（例如沒人等它的那一次）也算得到。
      const fields = liveFields();
      const inner = fields.configuration?.fetch ?? fetch;
      let fetched = 0;
      const counted: typeof fetch = (...args) => {
        fetched += 1;
        return inner(...args);
      };
      const { result, thrown } = await runRaw(
        new BaseChatOpenAI({
          ...fields,
          configuration: { ...fields.configuration, fetch: counted },
        }),
        invoke([new HumanMessage('嗨')], aroundConfig(around)),
        mode,
      );
      await new Promise((settled) => setTimeout(settled, 50));
      expect(thrown, mode).toBeUndefined();
      expect(fetched, mode).toBe(0);
      expect(received, mode).toHaveLength(0);
      expect((result as AIMessage).text, mode).toBe('快取的');
    }
  });

  it('逐顆轉交的監聽者：callback 收到的與結果跟沒有監聽者時相同', async () => {
    // `none` 沒有監聽者時打非串流，跟帶監聽者的比法見「native 一律打串流請求」那幾條。
    for (const mode of ['events', 'tokens'] as const) {
      for (const respond of [TEXT_STREAM, TOOL_STREAM]) {
        script = respond;
        const runId = randomUUID();
        const fields = liveFields();
        const without = await outcomeOf(
          new BaseChatOpenAI(fields),
          invokeWithTools(HISTORY),
          mode,
          runId,
        );
        const { around } = passThrough();
        const withAround = await outcomeOf(
          new BaseChatOpenAI(fields),
          (model, config) => invokeWithTools(HISTORY)(model, aroundConfig(around, config)),
          mode,
          runId,
        );
        expect(withAround, mode).toEqual(without);
      }
    }
  });

  it('內部鍵不出現在 toJSON() 與 invocationParams()', () => {
    const { around } = passThrough();
    const model = new BaseChatOpenAI(liveFields());
    const options = { [LLM_STREAM_CONFIG_KEY]: around } as never;
    expect(holdsAround(model.toJSON(), around)).toBe(false);
    expect(holdsAround(model.invocationParams(options), around)).toBe(false);
    expect(holdsAround(model._getCallOptionsForTracing(options, {} as never), around)).toBe(false);
  });

  type StreamListener = (
    payload: unknown,
    next: () => AsyncIterable<ModelStreamChunk>,
  ) => AsyncIterable<ModelStreamChunk>;

  /** 回 Promise 的 `async` 監聽者：型別不允許，JS 寫的插件照樣寫得出來。 */
  const promiseListener = (async (
    _payload: unknown,
    next: () => AsyncIterable<ModelStreamChunk>,
  ) => {
    await Promise.resolve();
    return next();
  }) as unknown as StreamListener;

  /**
   * 用真的 `EventBus` 派 `llm/stream`，跟 native agent 的接法相同。
   * @param listeners - 由外到內的監聽者。
   */
  const viaBus = (...listeners: StreamListener[]): ModelStreamAround => {
    const bus = new EventBus();
    for (const listener of listeners) bus.on('llm/stream', listener);
    return (next) => bus.waterfall('llm/stream', {} as never, next);
  };

  it('監聽者是回 Promise 的 async 函式：拋 TypeError、講明要怎麼寫', async () => {
    script = TEXT_STREAM;
    const { thrown } = await runRaw(
      new BaseChatOpenAI(liveFields()),
      invoke([new HumanMessage('嗨')], aroundConfig(viaBus(promiseListener))),
      'none',
    );
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toContain('回 Promise 的 async 函式不行');
  });

  it('回 Promise 的監聽者之後拋錯：只有這次呼叫拋 TypeError，不留下未處理的 rejection', async () => {
    script = TEXT_STREAM;
    const rejecting = (async () => {
      await Promise.resolve();
      throw new Error('監聽者自己的錯');
    }) as unknown as StreamListener;
    const { thrown } = await runRaw(
      new BaseChatOpenAI(liveFields()),
      invoke([new HumanMessage('嗨')], aroundConfig(viaBus(rejecting))),
      'none',
    );
    // 未處理的 rejection 由 vitest 報成這個檔失敗，這裡只看拋出的是哪一個。
    await new Promise((settled) => setTimeout(settled, 0));
    expect(thrown).toBeInstanceOf(TypeError);
  });

  it('兩位監聽者、內層回 Promise：外層原樣轉交時同一個 TypeError', async () => {
    script = TEXT_STREAM;
    const { thrown } = await runRaw(
      new BaseChatOpenAI(liveFields()),
      invoke(
        [new HumanMessage('嗨')],
        aroundConfig(viaBus((_payload, next) => next(), promiseListener)),
      ),
      'none',
    );
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toContain('回 Promise 的 async 函式不行');
  });

  it('兩位監聽者、內層回 Promise：外層迭代 next() 時拋 JS 自己的 TypeError，模型那一層等 Promise 也救不回', async () => {
    script = TEXT_STREAM;
    const { thrown } = await runRaw(
      new BaseChatOpenAI(liveFields()),
      invoke(
        [new HumanMessage('嗨')],
        aroundConfig(
          viaBus(async function* (_payload, next) {
            yield* next();
          }, promiseListener),
        ),
      ),
      'none',
    );
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).not.toContain('llm/stream');
  });

  it('監聽者回的不是串流：拋 TypeError、講明要回什麼', async () => {
    script = TEXT_STREAM;
    const around = (() => ({ content: '整則' })) as unknown as ModelStreamAround;
    const { thrown } = await runRaw(
      new BaseChatOpenAI(liveFields()),
      invoke([new HumanMessage('嗨')], aroundConfig(around)),
      'none',
    );
    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as Error).message).toContain('AsyncIterable');
  });

  it('呼叫前就中止：拋中止、不送請求、不叫環繞函式', async () => {
    script = TEXT_STREAM;
    const seen = passThrough();
    const { thrown } = await runRaw(
      new BaseChatOpenAI(liveFields()),
      (model, config) =>
        model.invoke([new HumanMessage('嗨')], {
          ...aroundConfig(seen.around, config),
          signal: AbortSignal.abort(),
        }),
      'none',
    );
    expect(thrown).toBeDefined();
    expect(received).toHaveLength(0);
    expect(seen.calls).toBe(0);
  });

  it('帶閘的子類：_generate 改走串流也只取一次名額（上限 1 不會自己等自己）', async () => {
    script = TEXT_STREAM;
    const seen = passThrough();
    const gate = new RequestGate({ maxConcurrent: 1, maxWaitMs: 200 });
    const { result, thrown } = await runRaw(
      new GatedChatOpenAI(liveFields(), gate),
      invoke([new HumanMessage('嗨')], aroundConfig(seen.around)),
      'none',
    );
    expect(thrown).toBeUndefined();
    expect((result as AIMessage).text).toBe('報表要按部門');
    expect(seen.calls).toBe(1);
  });

  describe('native 一律打串流請求', () => {
    for (const [label, call] of [
      ['純文字', invoke([new HumanMessage('嗨')])],
      ['工具', invokeWithTools(HISTORY)],
    ] as const) {
      it(`請求本文只多 stream 與 stream_options（${label}）`, async () => {
        script = jsonOf(500, { error: { message: 'boom' } });
        const plainRun = await runRaw(new BaseChatOpenAI(liveFields()), call, 'none');
        expect(plainRun.thrown).toBeDefined();
        const before = JSON.parse(received[0]!.body) as Record<string, unknown>;
        received = [];
        const { around } = passThrough();
        await runRaw(
          new BaseChatOpenAI(liveFields()),
          (model, config) => call(model, aroundConfig(around, config)),
          'none',
        );
        const after = JSON.parse(received[0]!.body) as Record<string, unknown>;
        expect(before['stream']).toBe(false);
        expect(after).toEqual({ ...before, stream: true, stream_options: { include_usage: true } });
        const { stream: _s, stream_options: _o, ...restAfter } = after;
        const { stream: _b, ...restBefore } = before;
        expect(JSON.stringify(restAfter)).toBe(JSON.stringify(restBefore));
      });
    }

    it('聚合出來的訊息跟 serve（stream-event handler 走事件）逐格相同', async () => {
      for (const respond of [TEXT_STREAM, TOOL_STREAM]) {
        script = respond;
        const runId = randomUUID();
        const serve = await outcomeOf(
          new BaseChatOpenAI(liveFields()),
          invokeWithTools(HISTORY),
          'events',
          runId,
        );
        const { around } = passThrough();
        const cli = await outcomeOf(
          new BaseChatOpenAI(liveFields()),
          (model, config) => invokeWithTools(HISTORY)(model, aroundConfig(around, config)),
          'none',
          runId,
        );
        expect(cli.result).toEqual(serve.result);
        expect(cli.usage).toEqual(serve.usage);
      }
    });

    it('usage_metadata 三條路相同，取自最後一顆 chunk', async () => {
      const usages: unknown[] = [];
      for (const mode of ['none', 'events'] as const) {
        script = TEXT_STREAM;
        const { around } = passThrough();
        const { result } = await runRaw(
          new BaseChatOpenAI(liveFields()),
          invoke([new HumanMessage('嗨')], aroundConfig(around)),
          mode,
        );
        usages.push(plain((result as AIMessage).usage_metadata));
      }
      script = TEXT_STREAM;
      const { around } = passThrough();
      const { result } = await runRaw(
        new BaseChatOpenAI(liveFields()),
        async (model, config) => {
          let total: AIMessage | undefined;
          for await (const part of await model.stream(
            [new HumanMessage('嗨')],
            aroundConfig(around, config),
          ))
            total =
              total === undefined
                ? (part as never)
                : (total as never as { concat(p: unknown): AIMessage }).concat(part);
          return total;
        },
        'none',
      );
      usages.push(plain((result as AIMessage).usage_metadata));
      expect(usages[0]).toMatchObject({ input_tokens: 11, output_tokens: 7, total_tokens: 18 });
      expect(usages[1]).toEqual(usages[0]);
      expect(usages[2]).toEqual(usages[0]);
    });
  });
});

describe('ModelStreamChunk 跟 SDK 的 ChatCompletionChunk', () => {
  it('SDK 的 chunk 指派得給 core 的型別（core 不加 openai 相依）', () => {
    expectTypeOf<ChatCompletionChunk>().toExtend<ModelStreamChunk>();
  });

  it('reasoning_content 不在 SDK 型別裡：core 寫成選填，SDK 的 chunk 才指派得過去', () => {
    type Delta = NonNullable<ModelStreamChunk['choices'][number]['delta']>;
    expectTypeOf<Delta>().toHaveProperty('reasoning_content');
    expectTypeOf<undefined>().toExtend<Delta['reasoning_content']>();
  });

  it('反例：把一格改成 SDK 沒有的型別，指派就失敗', () => {
    type Choice = ModelStreamChunk['choices'][number];
    type Broken = Omit<ModelStreamChunk, 'choices'> & {
      readonly choices: readonly (Omit<Choice, 'finish_reason'> & {
        readonly finish_reason?: number;
      })[];
    };
    expectTypeOf<ChatCompletionChunk>().not.toExtend<Broken>();
    const sdk = {} as ChatCompletionChunk;
    // @ts-expect-error finish_reason 是字串，不是 number
    const broken: Broken = sdk;
    void broken;
  });
});

describe('不打端點的模型（腳本、重放）接上 llm/stream', () => {
  const SCRIPTED = '腳本這一輪';
  const models: [string, () => BaseChatModel][] = [
    ['ScriptedChatModel', () => new ScriptedChatModel({ turns: [{ content: SCRIPTED }] })],
    [
      'ReplayChatModel',
      () =>
        new ReplayChatModel({
          script: [toLoggedMessage(new AIMessage({ content: SCRIPTED, id: 'r1' }))],
        }),
    ],
  ];
  for (const [name, build] of models) {
    for (const mode of MODES) {
      it(`${name}（${mode}）：環繞函式拿到這一輪的 chunk，監聽者短路也照樣吐腳本那一輪`, async () => {
        const seen: ModelStreamChunk[] = [];
        let calls = 0;
        const around: ModelStreamAround = (next) => {
          calls += 1;
          return (async function* () {
            for await (const part of next()) seen.push(part);
            yield {
              choices: [{ index: 0, delta: { content: '監聽者的' }, finish_reason: 'stop' }],
            };
          })();
        };
        const { result, thrown, recorder } = await runRaw(
          build(),
          invoke([new HumanMessage('嗨')], aroundConfig(around)),
          mode,
        );
        expect(thrown).toBeUndefined();
        expect(calls).toBe(1);
        expect(seen.map((part) => part.choices[0]?.delta?.content)).toEqual([SCRIPTED]);
        expect((result as AIMessage).text).toBe(SCRIPTED);
        expect(holdsAround(recorder.calls, around)).toBe(false);
      });
    }
  }
});

describe('供應商回的工具呼叫 id 不是字串', () => {
  const RAW_IDS: readonly unknown[] = [7, true, { a: 1 }, [2], 'call_s', ''];
  const NEW_ID = /^call_[0-9a-f]{32}$/;
  const WIRE_IDS = ['7', 'true', '{"a":1}', '[2]', 'call_s', expect.stringMatching(NEW_ID)];
  const rawCall = (id: unknown, index: number) => ({
    index,
    id,
    type: 'function',
    function: { name: 'ls', arguments: '' },
  });
  // 每顆呼叫先給 id，參數分在後一段、那一段的 id 是 `null`：「這一段沒有 id」不能被轉成字串蓋掉前一段的。
  const STREAM = streamOf(
    chunk({ role: 'assistant', content: null, tool_calls: RAW_IDS.map(rawCall) }),
    chunk({
      tool_calls: RAW_IDS.map((_, index) => ({ index, id: null, function: { arguments: '{}' } })),
    }),
    chunk({}, 'tool_calls'),
    DONE,
  );
  const COMPLETION = jsonOf(200, {
    id: 'c1',
    object: 'chat.completion',
    created: 0,
    model: 'fake',
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: '',
          tool_calls: RAW_IDS.map((id, index) => ({
            ...rawCall(id, index),
            function: { name: 'ls', arguments: '{}' },
          })),
        },
      },
    ],
  });

  const entries: readonly {
    readonly name: string;
    readonly script: Script;
    readonly reply: (model: BaseChatOpenAI) => Promise<AIMessage>;
  }[] = [
    {
      name: '串流事件',
      script: STREAM,
      reply: async (model) =>
        (await model.streamEvents('列目錄', { version: 'v3' } as never)) as unknown as AIMessage,
    },
    { name: '非串流', script: COMPLETION, reply: (model) => model.invoke('列目錄') },
    {
      name: '串流 chunk',
      script: STREAM,
      reply: async (model) => {
        let whole: AIMessageChunk | undefined;
        for await (const part of await model.stream('列目錄')) {
          whole = whole === undefined ? part : whole.concat(part);
        }
        return whole!;
      },
    },
  ];

  for (const entry of entries) {
    it(`${entry.name}：回覆裡是字串，送回供應商的同一次呼叫兩處一致`, async () => {
      script = entry.script;
      const model = new BaseChatOpenAI(liveFields());
      const reply = await entry.reply(model);
      expect(reply.tool_calls?.map((call) => call.id)).toEqual(WIRE_IDS);
      const ids = reply.tool_calls!.map((call) => call.id);

      const results = reply.tool_calls!.map(
        (call) => new ToolMessage({ content: '好', tool_call_id: call.id! }),
      );
      script = COMPLETION;
      await model.invoke([new HumanMessage('列目錄'), reply, ...results]);
      const { messages } = JSON.parse(received.at(-1)!.body) as {
        messages: { tool_calls?: { id: unknown }[]; tool_call_id?: unknown }[];
      };
      expect(messages[1]?.tool_calls?.map((call) => call.id)).toEqual(ids);
      expect(messages.slice(2).map((message) => message.tool_call_id)).toEqual(ids);
    });
  }

  it('ModelPort 的 streamChunks 交出的也是字串', async () => {
    script = STREAM;
    const seen: unknown[] = [];
    for await (const part of new BaseChatOpenAI(liveFields()).streamChunks({
      messages: [new HumanMessage('列目錄')],
    })) {
      for (const call of part.choices?.[0]?.delta?.tool_calls ?? []) seen.push(call.id);
    }
    expect(seen).toEqual([...WIRE_IDS, ...RAW_IDS.map(() => null)]);
  });

  const NULL_CALLS = [rawCall(null, 0), rawCall(null, 1)];
  // 第一段明給 `null`；後面的段有 `null` 也有遲到的 id。
  const NULL_STREAM = streamOf(
    chunk({ role: 'assistant', content: null, tool_calls: NULL_CALLS }),
    chunk({
      tool_calls: [
        { index: 0, id: null, function: { arguments: '{}' } },
        { index: 1, id: 'late', function: { arguments: '{}' } },
      ],
    }),
    chunk({}, 'tool_calls'),
    DONE,
  );
  const NULL_COMPLETION = jsonOf(200, {
    id: 'c1',
    object: 'chat.completion',
    created: 0,
    model: 'fake',
    choices: [
      {
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: '',
          tool_calls: NULL_CALLS.map((call) => ({
            ...call,
            function: { name: 'ls', arguments: '{}' },
          })),
        },
      },
    ],
  });

  for (const entry of entries) {
    it(`${entry.name}：整顆呼叫明給 null 的，每顆配一個不同的字串`, async () => {
      script = entry.name === '非串流' ? NULL_COMPLETION : NULL_STREAM;
      const reply = await entry.reply(new BaseChatOpenAI(liveFields()));
      const ids = reply.tool_calls!.map((call) => call.id);
      expect(ids).toEqual([expect.stringMatching(NEW_ID), expect.stringMatching(NEW_ID)]);
      expect(ids[0]).not.toBe(ids[1]);
    });
  }

  for (const entry of entries.filter((each) => each.name !== '非串流')) {
    it(`${entry.name}：第一段沒有 id 欄位、後面才到的供應商 id 留著`, async () => {
      script = streamOf(
        chunk({
          role: 'assistant',
          content: null,
          tool_calls: [{ index: 0, type: 'function', function: { name: 'ls', arguments: '' } }],
        }),
        chunk({ tool_calls: [{ index: 0, id: 'real', function: { arguments: '{}' } }] }),
        chunk({}, 'tool_calls'),
        DONE,
      );
      const reply = await entry.reply(new BaseChatOpenAI(liveFields()));
      expect(reply.tool_calls?.map((call) => call.id)).toEqual(['real']);
    });
  }

  /** 一段呼叫：`[index, id, 參數字串]`；id 是 `undefined` 就不帶那一格。 */
  type Segment = readonly [index: number, id: unknown, args: string];
  const segment = ([index, id, args]: Segment) => ({
    index,
    ...(id === undefined ? {} : { id }),
    type: 'function',
    function: { name: 'ls', arguments: args },
  });
  const segments = (...rounds: readonly (readonly Segment[])[]) =>
    streamOf(
      ...rounds.map((round, at) =>
        chunk({
          ...(at === 0 ? { role: 'assistant', content: null } : {}),
          tool_calls: round.map(segment),
        }),
      ),
      chunk({}, 'tool_calls'),
      DONE,
    );
  /** 非串流回覆：呼叫不帶 `index`。 */
  const completionOf = (ids: readonly unknown[]) =>
    jsonOf(200, {
      id: 'c1',
      object: 'chat.completion',
      created: 0,
      model: 'fake',
      choices: [
        {
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: ids.map((id, at) => ({
              id,
              type: 'function',
              function: { name: 'ls', arguments: `{"path":"/${at}"}` },
            })),
          },
        },
      ],
    });
  const fresh = expect.stringMatching(NEW_ID);

  const REPEATS: readonly {
    readonly title: string;
    /** 每顆呼叫原本的 id，與照順序該拿到的。 */
    readonly raw: readonly unknown[];
    readonly ids: readonly unknown[];
  }[] = [
    { title: '兩顆一樣', raw: ['c', 'c'], ids: ['c', fresh] },
    { title: '三顆一樣', raw: ['c', 'c', 'c'], ids: ['c', fresh, fresh] },
    { title: '`1` 與 `"1"`', raw: [1, '1'], ids: ['1', fresh] },
    { title: '兩顆空字串', raw: ['', ''], ids: [fresh, fresh] },
    { title: '本來就不同', raw: ['c', 'd'], ids: ['c', 'd'] },
  ];

  for (const { title, raw, ids } of REPEATS) {
    const shapes = {
      同一段給齊: segments(raw.map((id, at) => [at, id, `{"path":"/${at}"}`] as const)),
      每段重送編號: segments(
        raw.map((id, at) => [at, id, '{"path":'] as const),
        raw.map((id, at) => [at, id, `"/${at}"}`] as const),
      ),
      編號後面才到: segments(
        raw.map((_, at) => [at, undefined, '{"path":'] as const),
        raw.map((id, at) => [at, id, `"/${at}"}`] as const),
      ),
    };
    const cases = [
      ...Object.entries(shapes).flatMap(([shape, script_]) =>
        entries
          .filter((each) => each.name !== '非串流')
          .map((entry) => ({ name: `${entry.name}、${shape}`, entry, script_ })),
      ),
      { name: '非串流', entry: entries[1]!, script_: completionOf(raw) },
    ];
    for (const { name, entry, script_ } of cases) {
      it(`${title}（${name}）：每顆的 id 不同，參數沒有混在一起`, async () => {
        script = script_;
        const reply = await entry.reply(new BaseChatOpenAI(liveFields()));
        expect(reply.tool_calls?.map((call) => call.id)).toEqual(ids);
        expect(new Set(reply.tool_calls!.map((call) => call.id)).size).toBe(raw.length);
        expect(reply.tool_calls?.map((call) => call.args)).toEqual(
          raw.map((_, at) => ({ path: `/${at}` })),
        );
      });
    }
  }

  it('ModelPort 的 streamChunks 交出的重複 id 也換過', async () => {
    script = segments([
      [0, 'c', '{}'],
      [1, 'c', '{}'],
    ]);
    const seen: unknown[] = [];
    for await (const part of new BaseChatOpenAI(liveFields()).streamChunks({
      messages: [new HumanMessage('列目錄')],
    })) {
      for (const call of part.choices?.[0]?.delta?.tool_calls ?? []) seen.push(call.id);
    }
    expect(seen).toEqual(['c', fresh]);
  });

  for (const entry of entries.filter((each) => each.name !== '非串流')) {
    for (const ids of [['c'], ['c', 'd']]) {
      it(`${entry.name}、${ids.length} 顆：後續分段帶空字串 id，留著原本的`, async () => {
        script = segments(
          ids.map((id, at) => [at, id, '{"path":'] as const),
          ids.map((_, at) => [at, '', `"/${at}"}`] as const),
        );
        const reply = await entry.reply(new BaseChatOpenAI(liveFields()));
        expect(reply.tool_calls?.map((call) => call.id)).toEqual(ids);
        expect(reply.tool_calls?.map((call) => call.args)).toEqual(
          ids.map((_, at) => ({ path: `/${at}` })),
        );
      });
    }

    it(`${entry.name}：第一段是空字串，配一個新的，後面的空字串不蓋掉它`, async () => {
      script = segments([[0, '', '{"path":']], [[0, '', '"/0"}']]);
      const reply = await entry.reply(new BaseChatOpenAI(liveFields()));
      expect(reply.tool_calls?.map((call) => call.id)).toEqual([fresh]);
      expect(reply.tool_calls?.map((call) => call.args)).toEqual([{ path: '/0' }]);
    });
  }

  it('另一則回覆可以用同一個 id', async () => {
    script = completionOf(['c']);
    const model = new BaseChatOpenAI(liveFields());
    const replies = [await model.invoke('列目錄'), await model.invoke('列目錄')];
    expect(replies.map((reply) => reply.tool_calls?.[0]?.id)).toEqual(['c', 'c']);
  });

  it('沒有 id 欄位的呼叫不配 id', async () => {
    script = streamOf(
      chunk({
        role: 'assistant',
        content: null,
        tool_calls: [{ index: 0, type: 'function', function: { name: 'ls', arguments: '{}' } }],
      }),
      chunk({}, 'tool_calls'),
      DONE,
    );
    const seen: unknown[] = [];
    for await (const part of new BaseChatOpenAI(liveFields()).streamChunks({
      messages: [new HumanMessage('列目錄')],
    })) {
      for (const call of part.choices?.[0]?.delta?.tool_calls ?? []) seen.push(call.id);
    }
    expect(seen).toEqual([undefined]);
  });

  it('只有一邊是 null 的照原樣，兩邊都是 null 的那一組才換', () => {
    const ai = (): AIMessage =>
      new AIMessage({
        content: '',
        tool_calls: [{ name: 'ls', args: {}, id: null as never }],
      });
    const result = (id: unknown): ToolMessage =>
      new ToolMessage({ content: '好', tool_call_id: id as string });
    const sent = toCompletionsMessages(
      [ai(), result(''), ai(), result(null), new HumanMessage('嗨'), ai()],
      'fake',
    ) as { tool_calls?: { id: unknown }[]; tool_call_id?: unknown }[];
    expect(
      sent.map((param) =>
        param.tool_calls === undefined ? param.tool_call_id : param.tool_calls[0]?.id,
      ),
    ).toEqual([null, '', 'null', 'null', undefined, null]);
  });

  it('呼叫有 id、結果是 null 的不換', () => {
    const [, result] = toCompletionsMessages(
      [
        new AIMessage({ content: '', tool_calls: [{ name: 'ls', args: {}, id: 'x' }] }),
        new ToolMessage({ content: '好', tool_call_id: null as never }),
      ],
      'fake',
    ) as { tool_call_id?: unknown }[];
    expect(result?.tool_call_id).toBeUndefined();
  });

  it('沒給 id 的那一輪：請求裡呼叫那一側照原樣', () => {
    const [ai, result] = toCompletionsMessages(
      [
        new AIMessage({
          content: '',
          tool_calls: [{ name: 'ls', args: {}, id: null as never }],
        }),
        new ToolMessage({ content: '好', tool_call_id: '' }),
      ],
      'fake',
    ) as { tool_calls?: { id: unknown }[]; tool_call_id?: unknown }[];
    expect(ai?.tool_calls?.[0]?.id).toBeNull();
    expect(result?.tool_call_id).toBe('');
  });
});
