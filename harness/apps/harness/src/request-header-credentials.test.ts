/**
 * 會話日誌可以整份下載給管理員（#3946），所以日誌裡不能有供應商憑證：`request/header` 的 `config.extra` 收的是
 * 供應商層的呼叫參數（`invocation_params`），這一檔鎖住那裡（與其他任何一筆事件）不會帶進金鑰。
 *
 * 真的 `createLiveModel`（金鑰從 `LIVE_API_KEY_ENV` 每次請求前才解析）與直接帶 `apiKey` 的 `ChatOpenAI` 各跑一輪，兩條 loop 都跑，
 * 打本機假端點。**零外部連線**。
 */

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { MemorySaver } from '@langchain/langgraph';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { ChatOpenAI } from '@langchain/openai';
import { SessionRegistry } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';

import { createNexusAgent } from './agent-factory.js';
import { runRepl } from './cli.js';
import { ContainedFilesystemBackend } from './contained-backend.js';
import { createLiveModel, LIVE_API_KEY_ENV } from './live-model.js';
import { liveModelConfigSchema } from './live-model-config.js';
import { fakeEndpoint } from './log-derived-history.fixture.js';

const SECRET = 'sk-3946-provider-secret-must-not-be-logged';
const previousKey = process.env[LIVE_API_KEY_ENV];

afterEach(() => {
  if (previousKey === undefined) delete process.env[LIVE_API_KEY_ENV];
  else process.env[LIVE_API_KEY_ENV] = previousKey;
});

const MODELS: readonly (readonly [string, (baseURL: string) => BaseChatModel])[] = [
  [
    'createLiveModel',
    (baseURL) => {
      process.env[LIVE_API_KEY_ENV] = SECRET;
      return createLiveModel(
        liveModelConfigSchema.parse({ baseUrl: baseURL }),
      ) as unknown as BaseChatModel;
    },
  ],
  [
    'ChatOpenAI 帶 apiKey',
    (baseURL) =>
      new ChatOpenAI({
        model: 'fake',
        apiKey: SECRET,
        maxRetries: 0,
        configuration: { baseURL },
      }),
  ],
];

async function oneTurn(
  loop: 'langgraph' | 'native',
  model: (baseURL: string) => BaseChatModel,
): Promise<SessionEvent[]> {
  const upstream = await fakeEndpoint(() => ({ content: '好。', id: 'chatcmpl-1' }), false);
  const root = await mkdtemp(join(tmpdir(), 'nexus-header-cred-'));
  const { agent, commands, attachSession, dispose } = await createNexusAgent({
    model: model(upstream.baseURL),
    backend: new ContainedFilesystemBackend({ rootDir: root }),
    systemPrompt: '你是測試助手。',
    plugins: [],
    checkpointer: new MemorySaver(),
    agentLoop: loop,
    historySource: 'log',
  });
  const sessions = new SessionRegistry('header-credentials');
  const detach = attachSession(sessions);
  const input = new PassThrough();
  input.end('一\n/exit\n');
  try {
    await runRepl(
      agent,
      { input, output: new PassThrough() },
      { log: () => {}, error: () => {} },
      sessions.root,
      commands,
    );
  } finally {
    detach();
    await dispose();
    await upstream.close();
  }
  expect(upstream.bodies).toHaveLength(1);
  return [...sessions.root.events];
}

describe('request/header 的 config.extra 不帶供應商憑證', () => {
  for (const loop of ['langgraph', 'native'] as const) {
    for (const [name, model] of MODELS) {
      it(`${loop}，${name}：金鑰不出現在 request/header 與任何一筆事件裡`, async () => {
        const events = await oneTurn(loop, model);
        const header = events.find((event) => event.type === 'request/header');
        expect(header).toBeDefined();
        expect(JSON.stringify(header?.data)).not.toContain(SECRET);
        expect(JSON.stringify(events)).not.toContain(SECRET);
      });
    }
  }
});
