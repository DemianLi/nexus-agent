/**
 * **帶圖附件的對話觸發摘要時，重播那次摘要呼叫送上線的內容。**
 *
 * 真的 `runServe --live`、出貨清單與出貨型錄、真的落盤，對手方是本機的假 Chat Completions 端點。`ScriptedChatModel`
 * 驗不到這一層：它不經過請求轉換，看不到日誌裡的附件參照最後變成什麼。
 *
 * 用型錄裡一次請求只收一張圖的模型，送兩張圖再壓低摘要門檻：舊的那張要換成一行說明，新的那張要是原圖。
 *
 * **零憑證、零外部連線。**
 */

import { writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { emptyConversation } from '@nexus/wire';
import type { PromptAttachment } from '@nexus/wire';
import { stringify } from 'yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { foldTurn, serveClient } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { JPEG_7X5, PNG_7X5 } from './image-fixtures.js';
import { projectKey } from './jsonl-session-store.js';
import { LIVE_API_KEY_ENV } from './live-model.js';
import {
  fakeEndpoint,
  isSummaryReplay,
  liveModelPatch,
  LOW_SUMMARIZATION,
  mainOnly,
  shippedLiveModelConfig,
} from './log-derived-history.fixture.js';
import type { Body } from './log-derived-history.fixture.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import { sessionEventsOf } from './session-files.fixture.js';

/** 出貨型錄裡宣告一次請求最多一張圖的模型。 */
const ONE_IMAGE_MODEL = 'meta/llama-3.2-90b-vision-instruct';
const MAX_IMAGES = 1;

const FIRST: PromptAttachment = {
  type: 'image',
  mediaType: 'image/jpeg',
  data: JPEG_7X5,
  name: 'first.jpg',
};
/** PNG 原樣送出，能直接比位元組；JPEG 會重新編碼。 */
const SECOND: PromptAttachment = {
  type: 'image',
  mediaType: 'image/png',
  data: PNG_7X5,
  name: 'second.png',
};

interface Block {
  readonly type: string;
  readonly text?: string;
  readonly image_url?: { readonly url: string };
}

/** 一個請求裡所有訊息的內容區塊；字串內容算一塊文字，沒有內容（只帶工具呼叫）的不算。 */
const blocksOf = (body: Body): Block[] =>
  body.messages.flatMap(({ content }) => {
    if (content === null || content === undefined) return [];
    return typeof content === 'string' ? [{ type: 'text', text: content }] : (content as Block[]);
  });

const imageUrlsOf = (body: Body): string[] =>
  blocksOf(body).flatMap((block) => (block.type === 'image_url' ? [block.image_url!.url] : []));

/** 開一台 serve 依序說完三句（兩句各帶一張圖，第三句長到過摘要門檻），回端點收到的請求與落盤的日誌。 */
async function runConversation() {
  const upstream = await fakeEndpoint(
    mainOnly(() => ({})),
    true,
  );
  const home = await mkdtemp(join(tmpdir(), 'nexus-sra-home-'));
  const logs = await mkdtemp(join(tmpdir(), 'nexus-sra-logs-'));
  const patch = join(home, 'patch.yml');
  const shipped = shippedLiveModelConfig();
  const oneImage = stringify([
    {
      id: 'live-model',
      config: {
        ...shipped,
        baseUrl: upstream.baseURL,
        modelId: ONE_IMAGE_MODEL,
        retryPolicy: { ...(shipped['retryPolicy'] as object), maxRetries: 0 },
      },
    },
  ]);
  writeFileSync(patch, liveModelPatch(upstream.baseURL, `${oneImage}${LOW_SUMMARIZATION}`), {
    mode: 0o600,
  });
  let running: RunningServe | undefined;
  try {
    running = (await runServe({
      argv: ['--port', '0', '--live', '--session-log', logs, '--patch', patch],
      log: () => undefined,
      env: { [HARNESS_HOME_ENV]: home },
    })) as RunningServe;
    const client = await serveClient(running);
    const events = await client.openEvents('alpha');
    let state = emptyConversation();
    const say = async (text: string, attachments?: PromptAttachment[]) => {
      const sent = await client.runStart(
        'alpha',
        text,
        attachments === undefined ? undefined : { attachments },
      );
      expect(sent).toMatchObject({ type: 'success' });
      state = await foldTurn(events, state);
    };
    await say('第一張圖', [FIRST]);
    await say('第二張圖', [SECOND]);
    await say('請記下這段長文字。'.repeat(1200));
    await events.return?.(undefined);
  } finally {
    await running?.close();
    await upstream.close();
  }
  return {
    bodies: upstream.bodies,
    events: await sessionEventsOf(join(logs, projectKey(process.cwd())), 'alpha'),
  };
}

beforeEach(() => {
  vi.stubEnv(LIVE_API_KEY_ENV, 'sk-loopback');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('帶圖附件的對話，重播的摘要呼叫', () => {
  it('附件投影成原圖或一行說明，圖數不超過模型的額度', async () => {
    const { bodies, events } = await runConversation();
    const summaries = bodies.filter(isSummaryReplay);

    // 前提：下面看的真的是重播的摘要請求，舊圖真的被省略、壓縮真的做成。
    expect(summaries.length).toBeGreaterThan(0);
    expect(events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['image/offload', 'compaction/summary']),
    );

    for (const body of summaries) {
      const blocks = blocksOf(body);
      expect(
        blocks.map((block) => block.type).filter((type) => !['text', 'image_url'].includes(type)),
      ).toEqual([]);
      expect(JSON.stringify(body.messages)).not.toContain('nexus-image');
      expect(imageUrlsOf(body).length).toBeLessThanOrEqual(MAX_IMAGES);
      // 第一張在每一次重播的前綴裡，換成認得出檔名的一行說明。
      expect(
        blocks.filter(
          (block) =>
            block.text?.startsWith('[image omitted to fit request image limits;') === true &&
            block.text.includes('first.jpg'),
        ),
      ).toHaveLength(1);
    }
    const sent = summaries.flatMap(imageUrlsOf);
    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent)).toEqual(new Set([`data:image/png;base64,${PNG_7X5}`]));
  });
});
