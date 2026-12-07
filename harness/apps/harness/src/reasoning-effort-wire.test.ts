/**
 * **推理等級送到線上的樣子**（#3796）：型錄宣告的等級在 loopback 假端點上看得到的請求本體。
 *
 * 第一組是**出廠那一筆的請求逐位元組不變**：主請求、標題、背景子代理（沒給等級、`off`）三條路，期望值是 #3796 動手前
 * （develop `32ca8ecf9`）錄下的原始位元組，寫死在這裡。出廠那一筆沒寫 `defaultEffort`，所以這幾條什麼都不該多送。
 *
 * **零憑證、零外部連線**：key 是假值，端點在 loopback。
 */

import { HumanMessage, SystemMessage } from '@langchain/core/messages';
import type { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { afterEach, describe, expect, it } from 'vitest';

import { liveSubagentModelFor } from './assembly-root.js';
import { ambientCredentials } from './credentials.js';
import { listenHttp, sseChunk, chatCompletionBody } from './fake-openai.testkit.js';
import { createLiveModel, LIVE_API_KEY_ENV } from './live-model.js';
import { liveModelConfigSchema } from './settings/live-model.js';
import type { LiveModelConfig } from './settings/live-model.js';

const credentials = ambientCredentials({ [LIVE_API_KEY_ENV]: 'nvapi-fake-for-loopback-only' });

/** 一個記下原始請求位元組的假端點：串流回 SSE、非串流回一份 completion，都是 `stop`。 */
async function recordingEndpoint() {
  const raw: string[] = [];
  const endpoint = await listenHttp((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      raw.push(text);
      const body = JSON.parse(text) as { stream?: boolean };
      if (body.stream !== true) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify(chatCompletionBody({ id: 'chatcmpl-1', content: '好' })));
        return;
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const envelope = { id: 'chatcmpl-1' };
      response.write(
        sseChunk(envelope, {
          choices: [{ index: 0, delta: { role: 'assistant', content: '好' }, finish_reason: null }],
        }),
      );
      response.write(
        sseChunk(envelope, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      );
      response.write(
        sseChunk(envelope, {
          choices: [],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      response.end('data: [DONE]\n\n');
    });
  });
  return { ...endpoint, raw };
}

let endpoint: Awaited<ReturnType<typeof recordingEndpoint>> | undefined;

afterEach(async () => {
  await endpoint?.close({ closeAllConnections: true });
  endpoint = undefined;
});

/** 跑一次模型、回端點收到的那一份原始位元組。 */
async function sentBody(model: BaseChatModel): Promise<string> {
  await model.invoke([new SystemMessage('sys'), new HumanMessage('hi')]);
  expect(endpoint!.raw).toHaveLength(1);
  return endpoint!.raw[0]!;
}

async function shippedConfig(): Promise<LiveModelConfig> {
  endpoint = await recordingEndpoint();
  return liveModelConfigSchema.parse({
    baseUrl: endpoint.baseUrl,
    retryPolicy: { mode: 'normal', maxRetries: 0 },
  });
}

const PREFIX =
  '{"model":"nvidia/nemotron-3.5-lightning-30b-a3b","temperature":1,"top_p":0.95,"stream":false,';
const MESSAGES = '"messages":[{"role":"system","content":"sys"},{"role":"user","content":"hi"}]}';
const SHIPPED_MAIN = `${PREFIX}"max_tokens":16384,${MESSAGES}`;
const SHIPPED_OFF = `${PREFIX}"chat_template_kwargs":{"enable_thinking":false},"max_tokens":16384,${MESSAGES}`;

describe('出廠那一筆（沒寫 defaultEffort）：請求本體與 #3796 之前逐位元組相同', () => {
  it('主請求', async () => {
    const config = await shippedConfig();
    expect(await sentBody(createLiveModel(config, undefined, credentials))).toBe(SHIPPED_MAIN);
  });

  it('標題', async () => {
    const config = await shippedConfig();
    const title = createLiveModel(config, 'session-title', credentials, { maxOutputTokens: 64 });
    expect(await sentBody(title)).toBe(
      `${PREFIX}"chat_template_kwargs":{"enable_thinking":false},"max_tokens":64,${MESSAGES}`,
    );
  });

  it('背景子代理指定了出廠那顆、沒給等級', async () => {
    const config = await shippedConfig();
    const model = liveSubagentModelFor(config, credentials, undefined)({ model: config.modelId });
    expect(await sentBody(model)).toBe(SHIPPED_MAIN);
  });

  it('背景子代理指定了 off', async () => {
    const config = await shippedConfig();
    const model = liveSubagentModelFor(
      config,
      credentials,
      undefined,
    )({ model: config.modelId, effort: 'off' });
    expect(await sentBody(model)).toBe(SHIPPED_OFF);
  });
});
