/**
 * per-thread：宿主放棄重連一台 MCP server 之後，開著的對話再送一句會重新連一輪（#4603）。
 * 真的 `serve`、真的宿主、腳本模型；MCP server 是本機的舊協定假 server，能整台「壞掉」（每個 POST 回 404）。
 */

import { type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createWireClient } from '@nexus/wire';
import type { ConversationState, WireClient } from '@nexus/wire';
import { afterEach, describe, expect, it, onTestFailed, onTestFinished } from 'vitest';

import { startHttpFixture } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import { fetchWithCookie, foldTurn, loginToServe } from './fixtures.js';
import { freePort } from './free-port.fixture.js';
import { seedHomePatch } from './plugin-journal.fixture.js';
import { scriptedPatchText } from './scripted-serve.js';
import { spawnServe } from './spawn-serve.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const SUPERVISOR = process.env.NEXUS_SUPERVISOR_BIN;
const COMPOSITION = process.env.NEXUS_COMPOSITION_BIN;
const SERVE = fileURLToPath(new URL('./serve.ts', import.meta.url));
const TSX = import.meta.resolve('tsx');
const SOURCE_PATHS =
  process.env.TSX_TSCONFIG_PATH === undefined
    ? {}
    : { TSX_TSCONFIG_PATH: process.env.TSX_TSCONFIG_PATH };
const LISTENING_URL = /nexus-agent 在 (http:\/\/127\.0\.0\.1:\d+)\//u;
const TOOL = 'mcp__notes__echo';

const children: ChildProcess[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
    }
  }
});

/** 舊協定、有 session 的假 server。`broken` 時每個 POST 回 404：握著 session 的呼叫因此算掉線，重新握手也失敗。 */
async function startBreakable() {
  const state = { broken: false, sessions: 0, initializes: 0 };
  /** `?n=<台號>` 列在這裡的那幾台照常回，蓋過 `broken`。 */
  const healed = new Set<string>();
  const handle = (request: IncomingMessage, response: ServerResponse, body: unknown): void => {
    if (request.method !== 'POST') {
      response.writeHead(request.method === 'DELETE' ? 200 : 405).end();
      return;
    }
    const { id, method } = body as { id?: number; method?: string };
    if (method === 'initialize') state.initializes += 1;
    const server = new URL(request.url ?? '/', 'http://fixture').searchParams.get('n');
    if (state.broken && !healed.has(server ?? '')) {
      response.writeHead(404).end();
      return;
    }
    if (id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const reply = (payload: object, headers: Record<string, string> = {}): void => {
      response.writeHead(200, { 'content-type': 'application/json', ...headers });
      response.end(JSON.stringify({ jsonrpc: '2.0', id, ...payload }));
    };
    if (method === 'initialize') {
      state.sessions += 1;
      reply(
        {
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'breakable', version: '0' },
          },
        },
        { 'mcp-session-id': `session-${String(state.sessions)}` },
      );
    } else if (method === 'tools/list') {
      reply({ result: { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] } });
    } else if (method === 'tools/call') {
      reply({ result: { content: [{ type: 'text', text: '回來了' }] } });
    } else {
      reply({ error: { code: -32601, message: 'Method not found' } });
    }
  };
  const fixture = await startHttpFixture(
    (request, response, body) => {
      handle(request, response, body);
      return Promise.resolve();
    },
    () => Promise.resolve(),
  );
  return { url: fixture.url, close: () => fixture.close(), state, healed };
}

const CALL = { content: '', toolCalls: [{ name: TOOL, args: {} }] };
const DONE = { content: '收工' };
const EACH_TURN_CALLS = [CALL, DONE, CALL, DONE, CALL, DONE];
/** 第二輪的收尾講得很慢（約 8 秒），放棄與修好都發生在它講話的時候。 */
const SLOW_SECOND_TURN = [
  CALL,
  DONE,
  CALL,
  { content: '慢'.repeat(80), tokenDelayMs: 100 },
  CALL,
  DONE,
];

/** 第 `n` 台的工具名與那一列的 `serverName`；第 0 台是 `notes`。 */
const serverName = (n: number): string => (n === 0 ? 'notes' : `s${String(n)}`);

async function start(
  composition: boolean,
  url: string,
  script: Parameters<typeof scriptedPatchText>[0],
  servers = 1,
) {
  const dir = await mkdtemp(join(tmpdir(), 'nexus-per-thread-mcp-giveup-'));
  temps.trackTemp(dir);
  const patch = join(dir, 'script.patch.yml');
  const rows = [
    '- id: process-model',
    '  config:',
    '    mode: per-thread',
    `    supervisorBinary: ${SUPERVISOR!}`,
    ...(composition ? ['    composition: true'] : []),
    '',
  ].join('\n');
  await writeFile(patch, scriptedPatchText(script, rows), 'utf8');
  const home = join(dir, 'home');
  const harnessHome = join(home, 'harness-home');
  await mkdir(harnessHome, { recursive: true, mode: 0o700 });
  const rowsOfServers = Array.from({ length: servers }, (_, n) => {
    const config = {
      serverName: serverName(n),
      approval: { default: 'allow' },
      connection: { transport: 'http', url: servers === 1 ? url : `${url}?n=${String(n)}` },
      reconnect: { initialDelayMs: 50, maxDelayMs: 100, maxAttempts: 2 },
    };
    return [
      `    - id: mcp${String(n)}`,
      "      name: '@nexus/plugin-mcp'",
      `      config: ${JSON.stringify(config)}`,
    ].join('\n');
  });
  seedHomePatch(harnessHome, ['- insert:', ...rowsOfServers, ''].join('\n'));
  const port = await freePort();
  const child = spawnServe(['--import', TSX, SERVE, '--port', String(port), '--patch', patch], {
    cwd: dir,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: home,
      NEXUS_AGENT_HOME: harnessHome,
      ...SOURCE_PATHS,
    },
  });
  children.push(child);
  let log = '';
  const origin = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`60 秒內沒看到網址：\n${log}`)), 60_000);
    const onData = (chunk: Buffer): void => {
      log += chunk.toString('utf8');
      const found = LISTENING_URL.exec(log)?.[1];
      if (found === undefined) return;
      clearTimeout(timer);
      resolve(found);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`監督行程結束了（exit ${String(code)}）：\n${log}`));
    });
  });
  const cookie = await loginToServe({ url: origin, home: harnessHome }, { fresh: true });
  const client = createWireClient({ baseUrl: origin, fetch: fetchWithCookie(cookie) });
  return { client, log: () => log };
}

async function turn(client: WireClient, thread: string, text: string): Promise<ConversationState> {
  const events = await client.openEvents(thread);
  await client.runStart(thread, text);
  const state = await foldTurn(events);
  await events.return?.(undefined);
  return state;
}

/** 這一輪那一顆工具呼叫的狀態；紅的時候帶錯誤文字。 */
const lastTool = (state: ConversationState): string => {
  const entry = state.entries.filter((item) => item.kind === 'tool').at(-1);
  return entry === undefined
    ? '沒有工具呼叫'
    : `${entry.status} ${entry.error ?? entry.text ?? ''}`;
};

describe.skipIf(SUPERVISOR === undefined)('per-thread：放棄重連之後再送一句（#4603）', () => {
  it.each([
    ['組合模式關著', false],
    ['組合模式開著（出貨）', true],
  ])(
    '%s：server 恢復後，同一條對話的下一句就叫得動工具',
    async (_name, composition) => {
      if (composition && COMPOSITION === undefined) return;
      const server = await startBreakable();
      onTestFinished(() => server.close());
      const running = await start(composition, server.url, EACH_TURN_CALLS);
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });

      expect(lastTool(await turn(running.client, 'open-thread', '查'))).toMatch(/^done .*回來了/su);

      server.state.broken = true;
      expect(lastTool(await turn(running.client, 'open-thread', '再查'))).toMatch(/^failed /u);
      await expect
        .poll(() => running.log(), { timeout: 30_000 })
        .toContain('giving up after 2 consecutive failed reconnect attempts');

      server.state.broken = false;
      const before = server.state.initializes;
      // 放棄之後沒有人動，server 好了也不會自己連。
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(server.state.initializes).toBe(before);

      expect(lastTool(await turn(running.client, 'open-thread', '再試一次'))).toMatch(
        /^done .*回來了/su,
      );
      expect(server.state.initializes).toBe(before + 1);
    },
    240_000,
  );

  it.each([
    ['組合模式關著', false],
    ['組合模式開著（出貨）', true],
  ])(
    '%s：一輪跑著時插話，也重新連一輪',
    async (_name, composition) => {
      if (composition && COMPOSITION === undefined) return;
      const server = await startBreakable();
      onTestFinished(() => server.close());
      const running = await start(composition, server.url, SLOW_SECOND_TURN);
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const { client } = running;
      await turn(client, 'steered-thread', '查');

      server.state.broken = true;
      const events = await client.openEvents('steered-thread');
      const folded = foldTurn(events);
      await client.runStart('steered-thread', '再查');
      await expect
        .poll(() => running.log(), { timeout: 30_000 })
        .toContain('giving up after 2 consecutive failed reconnect attempts');
      server.state.broken = false;
      await client.runStart('steered-thread', '好了，再試一次', { mode: 'steer' });

      expect(lastTool(await folded)).toMatch(/^done .*回來了/su);
      await events.return?.(undefined);
    },
    240_000,
  );

  it.skipIf(COMPOSITION === undefined)(
    '組合模式開著：超過 16 台都放棄、只有最後一台修好，下一句它照樣連得上',
    async () => {
      const count = 20;
      const call = (ns: number[]) => ({
        content: '',
        toolCalls: ns.map((n) => ({ name: `mcp__${serverName(n)}__echo`, args: {} })),
      });
      const every = Array.from({ length: count }, (_, n) => n);
      const server = await startBreakable();
      onTestFinished(() => server.close());
      const script = [call(every), DONE, call(every), DONE, call([count - 1]), DONE];
      const running = await start(true, server.url, script, count);
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      await turn(running.client, 'many-thread', '查');

      server.state.broken = true;
      await turn(running.client, 'many-thread', '再查');
      await expect
        .poll(() => running.log().split('giving up after 2').length - 1, { timeout: 60_000 })
        .toBe(count);
      await new Promise((resolve) => setTimeout(resolve, 500));
      server.healed.add(String(count - 1));

      expect(lastTool(await turn(running.client, 'many-thread', '再試一次'))).toMatch(
        /^done .*回來了/su,
      );
    },
    240_000,
  );
});
