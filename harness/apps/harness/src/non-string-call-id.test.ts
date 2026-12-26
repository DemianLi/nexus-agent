/**
 * 呼叫 id 是數字、布林、`null` 的舊日誌：serve 續接打得開，歷史推導、網頁畫面、送給模型的請求三處都照樣成立。
 * 寫入那一側（供應商回非字串 id 時轉成字串）在 `base-chat-openai.test.ts`。
 *
 * 夾具是一次真的 serve 寫出的日誌，再把呼叫 id 換成非字串值。
 */

import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConversationEntry, ConversationState, WireClient } from '@nexus/wire';
import { emptyConversation, reduceAll } from '@nexus/wire';
import { replayConversation } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { afterEach, describe, expect, it } from 'vitest';

import { BaseChatOpenAI } from './base-chat-openai.js';
import { listenHttp, replyCompletion } from './fake-openai.testkit.js';
import { foldTurn, OPTIONAL_ROWS_PATCH, serveClient } from './fixtures.js';
import { sessionPathsIn } from './jsonl-session-store.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import { SERVE_TEST_TIMEOUT_MS } from './serve-under-test.fixture.js';
import { sessionEventsOf, sessionsUnder } from './session-files.fixture.js';
import { relationshipViolations } from './session-relationships.testkit.js';

let running: RunningServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

/** 開一台 serve、對一條 thread 做一件事、關掉。 */
async function withServe<T>(root: string, use: (client: WireClient) => Promise<T>): Promise<T> {
  running = (await runServe({
    argv: ['--port', '0', '--session-log', root, '--patch', OPTIONAL_ROWS_PATCH],
    log: () => undefined,
    env: {},
  })) as RunningServe;
  try {
    return await use(await serveClient(running));
  } finally {
    await running.close();
    running = undefined;
  }
}

/** 照 web：先開下行、拿歷史折進來，再說一句、折到這一輪收掉。回歷史那一段與整份畫面。 */
async function openAndSay(client: WireClient, threadId: string, prompt: string) {
  const events = await client.openEvents(threadId);
  const page = await client.threadHistory(threadId);
  if (page.kind !== 'ok') throw new Error(`歷史拿不到：${page.message}`);
  const history = reduceAll(emptyConversation(), page.result.events);
  await client.runStart(threadId, prompt);
  const after = await foldTurn(events, history);
  await events.return?.(undefined);
  return { history, after };
}

const toolCards = (state: ConversationState) =>
  state.entries.filter(
    (entry): entry is Extract<ConversationEntry, { kind: 'tool' }> => entry.kind === 'tool',
  );

/** 深層把等於 `from` 的字串換成 `to`。 */
function swap(value: unknown, from: string, to: unknown): unknown {
  if (value === from) return to;
  if (Array.isArray(value)) return value.map((each) => swap(each, from, to));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, swap(v, from, to)]));
}

/** 跑一次有工具呼叫的輪，再把它的呼叫 id 換成 `id`；`cut` 就停在第一顆 `tool/call` 之後。 */
async function seedLog(id: unknown, cut: boolean): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'nexus-call-id-'));
  await withServe(root, (client) => openAndSay(client, 'nu', '記住暗號是藍鯨'));
  const { directory } = (await sessionsUnder(root))[0]!;
  const path = sessionPathsIn(directory, 'nu').log;
  const [header, ...lines] = (await readFile(path, 'utf8')).trimEnd().split('\n');
  const events = lines.map((line) => JSON.parse(line) as SessionEvent);
  const at = events.findIndex((event) => event.type === 'tool/call');
  const original = (events[at]!.data as { callId: string }).callId;
  const kept = cut ? events.slice(0, at + 1) : events;
  await writeFile(
    path,
    `${[header, ...kept.map((event) => JSON.stringify(swap(event, original, id)))].join('\n')}\n`,
  );
  return root;
}

/** 從日誌推出對話、經 `BaseChatOpenAI` 送給回環端點，回請求裡的 `messages`。 */
async function requestMessages(events: readonly SessionEvent[]) {
  const replay = replayConversation(events);
  if (replay.kind !== 'replayed') throw new Error(`歷史推不出來：${replay.kind}`);
  let body = '';
  const server = await listenHttp((request, response) => {
    request.on('data', (part) => (body += String(part)));
    request.on('end', () => replyCompletion(response, { id: 'c1', content: '好' }));
  });
  try {
    await new BaseChatOpenAI({
      model: 'fake',
      apiKey: 'fake-key-for-loopback',
      configuration: { baseURL: server.baseUrl },
    }).invoke([...replay.messages]);
  } finally {
    await server.close();
  }
  return (JSON.parse(body) as { messages: Record<string, unknown>[] }).messages;
}

describe('呼叫 id 不是字串的舊日誌', () => {
  for (const id of [7, true, null]) {
    for (const cut of [true, false]) {
      it(
        `${JSON.stringify(id)}、${cut ? '停在 tool/call 之後' : '整輪收完'}：連開兩次都打得開`,
        { timeout: SERVE_TEST_TIMEOUT_MS },
        async () => {
          const root = await seedLog(id, cut);

          const first = await withServe(root, (client) => openAndSay(client, 'nu', '第二句'));
          const second = await withServe(root, (client) => openAndSay(client, 'nu', '第三句'));

          // 網頁畫面：舊呼叫那張卡在、收掉了；兩次開看到的是同一張。
          const [card] = toolCards(first.history);
          expect(card).toMatchObject({ name: 'echo', status: cut ? 'failed' : 'done' });
          expect(toolCards(second.history)[0]).toEqual(card);
          expect(second.after.status).toBe('idle');

          const events = await sessionEventsOf(root, 'nu');
          expect(relationshipViolations(events)).toEqual([]);

          // 歷史推導與再送給模型：呼叫與它的結果帶同一個字串 id，一顆不掉。
          const messages = await requestMessages(events);
          const calls = messages.flatMap(
            (message) => (message['tool_calls'] as { id?: unknown }[] | undefined) ?? [],
          );
          const results = messages.filter((message) => message['role'] === 'tool');
          expect(calls.length).toBeGreaterThan(0);
          expect(calls[0]!.id).toBe(JSON.stringify(id));
          expect(results[0]!['tool_call_id']).toBe(JSON.stringify(id));
          expect(results).toHaveLength(calls.length);
        },
      );
    }
  }
});
