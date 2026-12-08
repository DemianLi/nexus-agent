import type { IncomingMessage } from 'node:http';

import { AIMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { toLoggedMessage } from '@nexus/core';
import { collectModelStream } from '@nexus/model';
import { describeModelPortContract } from '@nexus/model/src/contract.js';
import type { PortHarness, PortScript } from '@nexus/model/src/contract.js';
import type { ModelStreamChunk } from '@nexus/model';

import { LIVE_API_KEY_ENV, liveModelConfigSchema } from '@nexus/model';
import { liveModelServices } from '@nexus/plugin-model-live';
import { scriptModelConfigSchema, scriptModelProvider } from '@nexus/plugin-model-script';

import { AttachmentChatOpenAI } from './attachment-chat-openai.js';
import { ambientCredentials } from './credentials.js';
import { GatedChatOpenAI } from './gated-chat-openai.js';
import { GuardedChatOpenAI } from './guarded-chat-openai.js';
import { listenHttp } from './fake-openai.testkit.js';
import { ReplayChatModel } from './llm-replay.js';
import { LoopingChatModel } from './looping-model.js';
import { createLiveModel } from './live-model.js';
import { RequestGate } from './request-gate.js';
import { ScriptedChatModel } from './scripted-model.js';

function sseReply(script: PortScript): string {
  const chunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
    `data: ${JSON.stringify({
      id: 'r',
      object: 'chat.completion.chunk',
      created: 0,
      model: 'fake',
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  const lines = [chunk({ role: 'assistant', content: script.text })];
  if (script.toolCall !== undefined) {
    lines.push(
      chunk({
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: {
              name: script.toolCall.name,
              arguments: JSON.stringify(script.toolCall.args),
            },
          },
        ],
      }),
    );
  }
  lines.push(chunk({}, script.toolCall === undefined ? 'stop' : 'tool_calls'));
  lines.push(
    `data: ${JSON.stringify({ id: 'r', object: 'chat.completion.chunk', created: 0, model: 'fake', choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })}\n\n`,
  );
  lines.push('data: [DONE]\n\n');
  return lines.join('');
}

async function loopback(script: PortScript, hold?: Promise<void>) {
  const bodies: string[] = [];
  const server = await listenHttp((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', (part: Buffer) => (body += part.toString()));
    req.on('end', () => {
      bodies.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const reply = sseReply(script);
      if (hold === undefined) {
        res.end(reply);
        return;
      }
      const [head, ...rest] = reply.split('\n\n');
      res.write(`${head ?? ''}\n\n`);
      void hold.then(() => res.end(rest.join('\n\n')));
    });
  });
  return { server, bodies };
}

const realHarness: PortHarness = {
  name: '真模型（三層類別疊起來，loopback）',
  async make(script) {
    const { server, bodies } = await loopback(script);
    const port = new AttachmentChatOpenAI(
      {
        model: 'fake',
        apiKey: 'sk-loopback',
        maxRetries: 0,
        configuration: { baseURL: server.baseUrl },
      },
      (messages) => Promise.resolve(messages),
    );
    return {
      port,
      requestsSent: () => bodies.length,
      dispose: () => server.close({ closeAllConnections: true }),
    };
  },
};

const scriptedHarness: PortHarness = {
  name: 'ScriptedChatModel',
  make(script) {
    const model = new ScriptedChatModel({
      turns: [
        {
          content: script.text,
          ...(script.toolCall === undefined
            ? {}
            : { toolCalls: [{ name: script.toolCall.name, args: script.toolCall.args }] }),
        },
      ],
    });
    return Promise.resolve({ port: model, requestsSent: () => model.prompts.length });
  },
};

const replayHarness: PortHarness = {
  name: 'ReplayChatModel',
  make(script) {
    const message = new AIMessage({
      content: script.text,
      ...(script.toolCall === undefined
        ? {}
        : {
            tool_calls: [
              {
                id: 'call_1',
                name: script.toolCall.name,
                args: script.toolCall.args,
                type: 'tool_call' as const,
              },
            ],
          }),
    });
    const model = new ReplayChatModel({ script: [toLoggedMessage(message)] });
    return Promise.resolve({ port: model, requestsSent: () => model.consumed });
  },
};

const loopingHarness: PortHarness = {
  name: 'LoopingChatModel',
  fixed: { text: '再來一次。', toolCall: { name: 'echo', args: { message: 'x' } } },
  make() {
    const model = new LoopingChatModel();
    return Promise.resolve({ port: model, requestsSent: () => model.calls });
  },
};

/** `live-model` 那一列（`@nexus/plugin-model-live`）的 `model.provider@1` 交出的那一顆，接宿主的建構函式，打 loopback。 */
const liveProviderHarness: PortHarness = {
  name: '@nexus/plugin-model-live 的 model.provider（loopback）',
  async make(script) {
    const { server, bodies } = await loopback(script);
    const config = liveModelConfigSchema.parse({
      baseUrl: server.baseUrl,
      retryPolicy: { mode: 'normal', maxRetries: 0 },
    });
    const credentials = ambientCredentials({ [LIVE_API_KEY_ENV]: 'sk-loopback' });
    const port = liveModelServices(config).provider.create({
      build: (bound) => createLiveModel(bound, undefined, credentials),
      extra: undefined,
    });
    return {
      port,
      requestsSent: () => bodies.length,
      dispose: () => server.close({ closeAllConnections: true }),
    };
  },
};

/** 腳本列（`@nexus/plugin-model-script`）的 `model.provider@1` 交出的那一顆，接宿主的 `ScriptedChatModel`。 */
const scriptProviderHarness: PortHarness = {
  name: '@nexus/plugin-model-script 的 model.provider',
  make(script) {
    const config = scriptModelConfigSchema.parse({
      turns: [
        {
          content: script.text,
          ...(script.toolCall === undefined
            ? {}
            : { toolCalls: [{ name: script.toolCall.name, args: script.toolCall.args }] }),
        },
      ],
    });
    let model: ScriptedChatModel | undefined;
    const port = scriptModelProvider(config).create({
      build: (turns) => (model = new ScriptedChatModel({ turns: [...turns] })),
    });
    return Promise.resolve({ port, requestsSent: () => model?.prompts.length ?? 0 });
  },
};

describeModelPortContract(realHarness);
describeModelPortContract(scriptedHarness);
describeModelPortContract(liveProviderHarness);
describeModelPortContract(scriptProviderHarness);
describeModelPortContract(replayHarness);
describeModelPortContract(loopingHarness);

const echo = tool(() => 'ok', {
  name: 'echo',
  description: '回聲',
  schema: z.object({ message: z.string() }),
});

const open: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((server) => server.close()));
});

async function started(script: PortScript, hold?: Promise<void>) {
  const { server, bodies } = await loopback(script, hold);
  open.push({ close: () => server.close({ closeAllConnections: true }) });
  return { server, bodies };
}

describe('真模型：經 ModelPort 送出的請求跟今天逐位元組相同', () => {
  it('同一份訊息與工具：streamChunks 與 bindTools(...).stream() 的請求本文一字不差', async () => {
    const { server, bodies } = await started({ text: '好' });
    const model = new GuardedChatOpenAI({
      model: 'fake',
      apiKey: 'sk-loopback',
      maxRetries: 0,
      temperature: 0.2,
      configuration: { baseURL: server.baseUrl },
    });
    const messages = [new HumanMessage('你好')];
    const bound = model.bindTools([echo], { tool_choice: 'auto' });
    for await (const _ of await bound.stream(messages)) continue;
    await collectModelStream(
      model.streamChunks({ messages, tools: [echo], params: { tool_choice: 'auto' } }),
    );
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    const sent = JSON.parse(bodies[1] ?? '') as { stream?: boolean; stream_options?: unknown };
    expect(sent.stream).toBe(true);
    expect(sent.stream_options).toEqual({ include_usage: true });
  });

  it('沒有工具、沒有供應端參數時也一樣', async () => {
    const { server, bodies } = await started({ text: '好' });
    const model = new GuardedChatOpenAI({
      model: 'fake',
      apiKey: 'sk-loopback',
      maxRetries: 0,
      configuration: { baseURL: server.baseUrl },
    });
    const messages = [new HumanMessage('你好')];
    for await (const _ of await model.stream(messages)) continue;
    await collectModelStream(model.streamChunks({ messages }));
    expect(bodies[1]).toBe(bodies[0]);
  });

  it('疊起來的附件那層：圖片額度超額照樣先拋、不送；沒超額時請求本文跟 stream() 相同', async () => {
    const { server, bodies } = await started({ text: '好' });
    const model = new AttachmentChatOpenAI(
      {
        model: 'fake',
        apiKey: 'sk-loopback',
        maxRetries: 0,
        configuration: { baseURL: server.baseUrl },
      },
      (messages) => Promise.resolve(messages),
      { maxImages: 0 },
    );
    const withImage = [
      new HumanMessage({
        content: [
          {
            type: 'nexus-image',
            attachment: {
              attachmentId: `sha256:${'d'.repeat(64)}`,
              mediaType: 'image/png',
              bytes: 75,
              width: 7,
              height: 5,
            },
          },
        ] as never,
      }),
    ];
    await expect(
      collectModelStream(model.streamChunks({ messages: withImage })),
    ).rejects.toMatchObject({ code: 'IMAGE_OFFLOAD_REQUIRED' });
    expect(bodies).toHaveLength(0);
    const plain = [new HumanMessage('你好')];
    for await (const _ of await model.stream(plain)) continue;
    await collectModelStream(model.streamChunks({ messages: plain }));
    expect(bodies[1]).toBe(bodies[0]);
  });
});

describe('真模型：描述面與參數預覽', () => {
  it('describeModel 交出模型名、路由、顯示名與圖片額度', () => {
    const model = new AttachmentChatOpenAI(
      { model: 'm-1', apiKey: 'sk-loopback', maxRetries: 0 },
      (messages) => Promise.resolve(messages),
      { maxImages: 2 },
    );
    expect(model.describeModel()).toEqual({
      model: 'm-1',
      route: { model: 'm-1' },
      displayName: 'openai',
      imageBudget: { maxImages: 2 },
    });
  });

  it('previewParams 回請求會送的供應端參數，不送請求', async () => {
    const { server, bodies } = await started({ text: '好' });
    const model = new GuardedChatOpenAI({
      model: 'fake',
      apiKey: 'sk-loopback',
      maxRetries: 0,
      configuration: { baseURL: server.baseUrl },
    });
    const params = model.previewParams({ tools: [echo], params: { seed: 7 } });
    expect(params).toMatchObject({ model: 'fake', seed: 7, stream: true });
    expect((params['tools'] as unknown[]).length).toBe(1);
    expect(bodies).toHaveLength(0);
  });
});

describe('真模型：失敗翻譯與並行閘', () => {
  it('translateFailure 也翻 streamChunks 拋出來的錯', async () => {
    const model = new GuardedChatOpenAI({
      model: 'fake',
      apiKey: 'sk-loopback',
      maxRetries: 0,
      configuration: { baseURL: 'http://127.0.0.1:1/v1' },
      translateFailure: () => new Error('翻過了'),
    });
    await expect(
      collectModelStream(model.streamChunks({ messages: [new HumanMessage('你好')] })),
    ).rejects.toThrow('翻過了');
  });

  it('消費者 break 與 throw 都還名額', async () => {
    let release: () => void = () => undefined;
    const hold = new Promise<void>((resolve) => (release = resolve));
    const { server } = await started({ text: '好' }, hold);
    const gate = new RequestGate({ maxConcurrent: 1, maxWaitMs: 5_000 });
    const model = new GatedChatOpenAI(
      {
        model: 'fake',
        apiKey: 'sk-loopback',
        maxRetries: 0,
        configuration: { baseURL: server.baseUrl },
      },
      gate,
    );
    const seen: ModelStreamChunk[] = [];
    for await (const chunk of model.streamChunks({ messages: [new HumanMessage('一')] })) {
      seen.push(chunk);
      expect(gate.active).toBe(1);
      break;
    }
    expect(seen).toHaveLength(1);
    expect(gate.active).toBe(0);

    const second = model
      .streamChunks({ messages: [new HumanMessage('二')] })
      [Symbol.asyncIterator]();
    await second.next();
    expect(gate.active).toBe(1);
    await expect(second.throw?.(new Error('停'))).rejects.toThrow('停');
    expect(gate.active).toBe(0);
    release();
  });

  it('中止訊號舉起來：名額在那一刻還', async () => {
    const hold = new Promise<void>(() => undefined);
    const { server } = await started({ text: '好' }, hold);
    const gate = new RequestGate({ maxConcurrent: 1, maxWaitMs: 5_000 });
    const model = new GatedChatOpenAI(
      {
        model: 'fake',
        apiKey: 'sk-loopback',
        maxRetries: 0,
        configuration: { baseURL: server.baseUrl },
      },
      gate,
    );
    const controller = new AbortController();
    const iterator = model
      .streamChunks({ messages: [new HumanMessage('一')], signal: controller.signal })
      [Symbol.asyncIterator]();
    await iterator.next();
    expect(gate.active).toBe(1);
    controller.abort();
    expect(gate.active).toBe(0);
  });
});
