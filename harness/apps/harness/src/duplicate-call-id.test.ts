/**
 * 供應商在同一步回兩個同編號的工具呼叫：真的 serve 對假 HTTP 端點。每次呼叫各跑一次、各有結果與卡片，不能同時跑的照順序跑，
 * 關掉再打開對話完整。換編號本身在 `base-chat-openai.test.ts`。
 */

import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConversationEntry, ConversationState, WireClient } from '@nexus/wire';
import { appendDecision, emptyConversation, reduceAll } from '@nexus/wire';
import type { SessionEvent } from '@nexus/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { listenHttp, sseChunk } from './fake-openai.testkit.js';
import { approvalAt, foldTurn, serveClient } from './fixtures.js';
import { LIVE_API_KEY_ENV } from './live-model.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import { SERVE_TEST_TIMEOUT_MS } from './serve-under-test.fixture.js';
import { sessionEventsOf } from './session-files.fixture.js';
import { relationshipViolations } from './session-relationships.testkit.js';

interface Call {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

interface WireMessage {
  readonly role: string;
  readonly content?: unknown;
  readonly tool_calls?: { id: string; function: { name: string } }[];
  readonly tool_call_id?: string;
}

/** 假端點：帶工具的請求裡最後一則是使用者的話就回 `calls`，其餘回一句話。記下每一次請求的 `messages`。 */
async function startEndpoint(calls: () => readonly Call[]) {
  const requests: WireMessage[][] = [];
  let next = 0;
  const server = await listenHttp((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        model: string;
        messages: WireMessage[];
        tools?: unknown[];
      };
      // 起標題那一類不帶工具的呼叫不算對話請求。
      if (body.tools !== undefined) requests.push(body.messages);
      next += 1;
      const ask = body.tools !== undefined && body.messages.at(-1)?.role === 'user';
      const frame = (delta: unknown, finish_reason: string | null) =>
        sseChunk(
          { id: `c${String(next)}`, model: body.model },
          { choices: [{ index: 0, delta, finish_reason }] },
        );
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const delta = ask
        ? {
            role: 'assistant',
            content: null,
            tool_calls: calls().map((call, index) => ({
              index,
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.args) },
            })),
          }
        : { role: 'assistant', content: '好' };
      response.write(frame(delta, null));
      response.write(frame({}, ask ? 'tool_calls' : 'stop'));
      response.end('data: [DONE]\n\n');
    });
  });
  return { server, requests };
}

let calls: readonly Call[] = [];
let endpoint: Awaited<ReturnType<typeof startEndpoint>>;
let running: RunningServe | undefined;
let root: string;
let workspace: string;

beforeEach(async () => {
  vi.stubEnv(LIVE_API_KEY_ENV, 'sk-fake-duplicate-call-id');
  endpoint = await startEndpoint(() => calls);
  root = await mkdtemp(join(tmpdir(), 'nexus-dup-id-log-'));
  workspace = await mkdtemp(join(tmpdir(), 'nexus-dup-id-ws-'));
});

afterEach(async () => {
  await running?.close();
  running = undefined;
  await endpoint.server.close();
  vi.unstubAllEnvs();
});

/** 開一台 serve、對它做一件事、關掉。 */
async function withServe<T>(
  loop: string,
  use: (client: WireClient) => Promise<T>,
  extraRows = '',
): Promise<T> {
  const patch = join(root, 'live-model.patch.yml');
  await writeFile(
    patch,
    `- id: live-model\n  config:\n    baseUrl: '${endpoint.server.baseUrl}'\n${extraRows}`,
    'utf8',
  );
  running = (await runServe({
    argv: [
      '--port',
      '0',
      '--live',
      '--patch',
      patch,
      '--session-log',
      root,
      '--workspace',
      workspace,
      '--agent-loop',
      loop,
    ],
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

/** 開下行、拿歷史折進來、說一句、折到這一輪收掉；停在核准點就照 `decisions` 依序回答，直到收掉。 */
async function say(client: WireClient, prompt: string, decisions: ('approve' | 'reject')[] = []) {
  const events = await client.openEvents('dup');
  const page = await client.threadHistory('dup');
  if (page.kind !== 'ok') throw new Error(page.message);
  const history = reduceAll(emptyConversation(), page.result.events);
  await client.runStart('dup', prompt);
  let state = await foldTurn(events, history);
  const left = [...decisions];
  while (state.pendings.length > 0) {
    const pending = approvalAt(state.pendings);
    const answers = pending.actions.map(() => left.shift() ?? 'approve');
    await client.inputRespond('dup', {
      namespace: [...pending.namespace],
      interrupt_id: pending.interruptId,
      response: { decisions: answers.map((type) => ({ type })) },
    });
    state = await foldTurn(events, appendDecision(state, pending.interruptId, answers[0]!));
  }
  await events.return?.(undefined);
  return { history, state };
}

const toolCards = (state: ConversationState) =>
  state.entries.filter(
    (entry): entry is Extract<ConversationEntry, { kind: 'tool' }> => entry.kind === 'tool',
  );

const toolLines = (events: readonly SessionEvent[]) =>
  events.flatMap((event) =>
    event.type === 'tool/call' || event.type === 'tool/result'
      ? [`${event.type}:${(event.data as { callId: string }).callId}`]
      : [],
  );

const write = (id: string, file: string): Call => ({
  id,
  name: 'write_file',
  args: { file_path: `/${file}.txt`, content: `內容 ${file}` },
});
const read = (id: string, file: string): Call => ({
  id,
  name: 'read_file',
  args: { file_path: `/${file}.txt` },
});

const order = (id: string, item: string): Call => ({
  id,
  name: 'mcp__crm__record_order',
  args: { item },
});

const MCP_SERVER = fileURLToPath(new URL('./mcp-fixture-server.ts', import.meta.url));

/** 一列每支工具都要問的 stdio MCP；server 每收到一次呼叫往 `callLog` 記一行。 */
const askingMcp = (callLog: string): string =>
  [
    '- insert:',
    '    - id: mcp-crm',
    "      name: '@nexus/plugin-mcp'",
    '      config:',
    '        serverName: crm',
    '        approval: { default: ask }',
    '        connection:',
    '          transport: stdio',
    `          command: ${JSON.stringify(process.execPath)}`,
    `          args: ['--import', 'tsx', ${JSON.stringify(MCP_SERVER)}]`,
    `          env: { FIXTURE_CALL_LOG: ${JSON.stringify(callLog)} }`,
    '',
  ].join('\n');

/** 請求裡呼叫與結果的編號成對、各不相同，第 n 個結果講的是第 n 支的檔。 */
function expectPaired(messages: readonly WireMessage[], files: readonly string[]) {
  const ids = messages.flatMap((message) => message.tool_calls?.map((call) => call.id) ?? []);
  const results = messages.filter((message) => message.role === 'tool');
  expect(new Set(ids).size).toBe(files.length);
  expect(results.map((message) => message.tool_call_id)).toEqual(ids);
  results.forEach((message, at) => expect(JSON.stringify(message.content)).toContain(files[at]!));
}

describe.each(['langgraph', 'native'])('同一步兩個一樣的呼叫編號（%s）', (loop) => {
  for (const [title, batch] of [
    ['c, c', [write('c', 'alpha'), write('c', 'beta')]],
    ['c, c, x', [write('c', 'alpha'), write('c', 'beta'), write('x', 'gamma')]],
  ] as const) {
    it(
      `${title}：各跑一次、照順序，關掉再打開兩次對話完整`,
      { timeout: SERVE_TEST_TIMEOUT_MS },
      async () => {
        const files = batch.map((call) => String(call.args['file_path']).slice(1, -4));
        calls = batch;
        const first = await withServe(loop, (client) => say(client, '寫檔'));
        expect(first.state.status).toBe('idle');
        expect(toolCards(first.state).map((card) => card.status)).toEqual(files.map(() => 'done'));

        const events = await sessionEventsOf(root, 'dup');
        const ids = events.flatMap((event) =>
          event.type === 'tool/call' ? [(event.data as { callId: string }).callId] : [],
        );
        expect(ids[0]).toBe('c');
        expect(ids).toHaveLength(files.length);
        expect(new Set(ids).size).toBe(files.length);
        expect(relationshipViolations(events)).toEqual([]);
        expectPaired(endpoint.requests.at(-1)!, files);

        calls = [];
        for (const prompt of ['第二句', '第三句']) {
          const again = await withServe(loop, (client) => say(client, prompt));
          expect(toolCards(again.history).map((card) => card.status)).toEqual(
            files.map(() => 'done'),
          );
          expect(again.state.status).toBe('idle');
        }
      },
    );
  }

  it('不能同時跑的做完才換下一支', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    // 一支寫、一支讀同一個檔：同時跑的話，讀的看不到寫的留下的檔。
    calls = [write('c', 'same'), read('c', 'same')];
    await withServe(loop, (client) => say(client, '寫了再讀'));
    const lines = toolLines(await sessionEventsOf(root, 'dup'));
    expect(lines.map((line) => line.split(':')[0])).toEqual([
      'tool/call',
      'tool/result',
      'tool/call',
      'tool/result',
    ]);
    expect(JSON.stringify(endpoint.requests.at(-1)!.at(-1)?.content)).toContain('內容 same');
  });

  it('兩支都要核准，准一支拒一支：只有准的那支跑', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    const callLog = join(root, 'mcp-calls.log');
    calls = [order('c', 'alpha'), order('c', 'beta')];
    const { state } = await withServe(
      loop,
      (client) => say(client, '下單', ['approve', 'reject']),
      askingMcp(callLog),
    );
    expect(state.status).toBe('idle');
    const events = await sessionEventsOf(root, 'dup');
    expect(relationshipViolations(events)).toEqual([]);
    // MCP server 那一側只收到一次呼叫。
    expect(await readFile(callLog, 'utf8')).toBe('record_order\n');
    const results = endpoint.requests.at(-1)!.filter((message) => message.role === 'tool');
    expect(JSON.stringify(results[0]!.content)).toContain('已登記：alpha');
    expect(JSON.stringify(results[1]!.content)).not.toContain('已登記');
    expect(toolCards(state).map((card) => card.status)).toEqual(['done', 'failed']);
  });
});
