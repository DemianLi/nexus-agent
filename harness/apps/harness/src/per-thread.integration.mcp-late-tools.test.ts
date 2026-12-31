/**
 * per-thread 整合測試：開對話時沒連上的 MCP server，恢復之後同一條對話再問一次就有工具（#4628）。
 *
 * 真的 `serve`、假模型、真的 HTTP MCP server；中間隔一層 {@link startGate}：同一個埠可以不聽、收下不回、或晚幾秒才回。
 * 退避拉到比測試長，連得回來只可能是使用者那一句叫起來的。怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { MCP_SERVER_STATE_MARKER } from '@nexus/tools';
import {
  createWireClient,
  emptyConversation,
  isApprovalPending,
  MCP_SERVERS_PATH,
  reduceConversation,
  uniformDecisions,
} from '@nexus/wire';
import type { ConversationState, ToolEntry } from '@nexus/wire';
import { describe, expect, it, onTestFinished } from 'vitest';

import { startSessionHttp } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import { MEMO_TEXT, MEMO_URI } from '../../../packages/nexus-plugin-mcp/src/resource-fixtures.js';
import { CREDENTIALS_FILE } from './credentials.js';
import { approvalAt, fetchWithCookie, foldTurn, wireTextOf as textOf } from './fixtures.js';
import { freePort } from './free-port.fixture.js';
import { fakeEndpoint, isMainCall } from './log-derived-history.fixture.js';
import {
  childrenRunning,
  COMPOSITION_MODES,
  liveThreadsOf,
  SUPERVISOR,
  turn,
  usePerThread,
} from './per-thread.fixture.js';

const { start, loginTo } = usePerThread();

/** 每一句的編號，重開 serve 也不重複：請求照它找。 */
let asked = 0;

const SERVER = 'my_assets';
const TOOL = `mcp__${SERVER}__fetch_release_note`;
const ASKED_TOOL = `mcp__${SERVER}__cite_sources`;
/** 宿主記的失敗原因裡有、給模型的東西裡不能有的字。 */
const REASONS = /Failed to connect|error sending request|server is disabled|127\.0\.0\.1/u;

/** 只會列一支工具的 stdio server，給 `node -e`。 */
const STDIO_SERVER = `
const send = (id, body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize')
    send(id, { result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'x', version: '1' } } });
  else if (method === 'tools/list')
    send(id, { result: { tools: [{ name: 'fetch_release_note', inputSchema: { type: 'object' } }] } });
  else send(id, { error: { code: -32601, message: 'no' } });
});`;

type Mode = 'up' | 'hang' | { readonly slowMs: number };

/** 真 server 前面的一道門；起的時候是關的（連它被拒）。 */
async function startGate() {
  const upstream = await startSessionHttp();
  onTestFinished(() => upstream.close());
  let mode: Mode = 'up';
  let token: string | undefined;
  let refused = 0;
  const received: string[] = [];
  const listen = async (port: number): Promise<Server> => {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks);
        const { method } = (body.length === 0 ? {} : JSON.parse(body.toString('utf8'))) as {
          method?: string;
        };
        if (method !== undefined) received.push(method);
        if (mode === 'hang') return;
        if (token !== undefined && request.headers['x-token'] !== token) {
          refused += 1;
          response.writeHead(401).end();
          return;
        }
        const forward = (): void => {
          const forwarded = httpRequest(
            upstream.url,
            { method: request.method, headers: request.headers },
            (from) => {
              response.writeHead(from.statusCode ?? 502, from.headers);
              from.pipe(response);
            },
          );
          response.on('close', () => forwarded.destroy());
          forwarded.on('error', () => response.destroy());
          forwarded.end(body);
        };
        if (typeof mode === 'object' && method === 'initialize') setTimeout(forward, mode.slowMs);
        else forward();
      });
    });
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    return server;
  };
  const port = await freePort();
  let server: Server | undefined;
  const down = async (): Promise<void> => {
    const closing = server;
    server = undefined;
    closing?.closeAllConnections();
    await new Promise<void>((resolve) =>
      closing === undefined ? resolve() : closing.close(() => resolve()),
    );
  };
  onTestFinished(down);
  return {
    url: `http://127.0.0.1:${String(port)}/mcp`,
    count: (method: string) => received.filter((each) => each === method).length,
    down,
    /** 因為 `X-Token` 不對而回 401 的次數。 */
    refused: () => refused,
    /** 之後只收 `X-Token` 是這個值的。 */
    require: (value: string) => {
      token = value;
    },
    up: async (next: Mode = 'up') => {
      mode = next;
      server ??= await listen(port);
    },
  };
}

interface Setup {
  readonly composition: boolean;
  /** 幾台，各一道門；第一台叫 {@link SERVER}。給陣列就沿用先前那幾道門（重開 serve）。 */
  readonly servers?: number | Awaited<ReturnType<typeof startGate>>[];
  readonly config?: object;
  /** 逐台蓋過 `config` 的欄位。 */
  readonly rows?: readonly object[];
  /** 起 serve 之前就把門打開。 */
  readonly up?: boolean;
  /** 「叫」叫的那支工具。 */
  readonly tool?: string;
  /** 併進每一列 `connection` 的欄位。 */
  readonly connection?: object;
  readonly start?: Parameters<typeof start>[4];
}

/**
 * 起一台 `serve`。模型照那一句裡的字做事：「叫」叫免問的工具、「要問」叫要核准的、「讀資源」讀資源；做完回「收工」。
 */
async function serveWith({
  composition,
  servers = 1,
  config = {},
  rows = [],
  up = false,
  tool = TOOL,
  connection = {},
  start: options,
}: Setup) {
  const gates = typeof servers === 'number' ? [] : servers;
  for (let index = 0; typeof servers === 'number' && index < servers; index += 1) {
    gates.push(await startGate());
  }
  if (up) for (const gate of gates) await gate.up();
  let calls = 0;
  let hold: Promise<void> | undefined;
  const model = await fakeEndpoint((_index, body) => {
    if (!isMainCall(body)) return { content: '【輔助呼叫】' };
    const at = body.messages.findLastIndex(
      (message) => message.role === 'user' && textOf(message).includes('請'),
    );
    const steps = [...textOf(body.messages[at]!).matchAll(/叫|要問|讀資源/gu)];
    const done = body.messages.slice(at).filter((message) => message.role === 'tool').length;
    const step = steps[done]?.[0];
    const wait = hold === undefined ? {} : { delayUntil: hold };
    if (step === undefined) return { content: '收工', ...wait };
    calls += 1;
    const call = (name: string, args: Record<string, unknown>) => ({
      tools: [{ id: `call-${String(calls)}`, name, args }],
      ...wait,
    });
    if (step === '要問') return call(ASKED_TOOL, {});
    if (step === '讀資源') return call('read_mcp_resource', { server: SERVER, uri: MEMO_URI });
    return call(tool, { topic: `第${String(calls)}次` });
  }, true);
  onTestFinished(() => model.close());
  const row =
    gates.length === 0
      ? ''
      : [
          '- insert:',
          ...gates.flatMap((gate, index) => [
            `    - id: mcp-${String(index)}`,
            "      name: '@nexus/plugin-mcp'",
            `      config: ${JSON.stringify({
              serverName: index === 0 ? SERVER : `other${String(index)}`,
              approval: { default: 'ask', exempt: ['fetch_release_note'] },
              connection: { transport: 'http', url: gate.url, ...connection },
              reconnect: { initialDelayMs: 600_000, maxDelayMs: 600_000 },
              ...config,
              ...rows[index],
            })}`,
          ]),
          '',
        ].join('\n');
  const running = await start([], row, undefined, [], {
    liveBaseUrl: model.baseURL,
    composition,
    ...options,
  });
  const url = await running.loginUrl(1);
  const cookie = await loginTo(url);
  const { origin } = new URL(url);
  const client = createWireClient({ baseUrl: origin, fetch: fetchWithCookie(cookie) });
  const toolsOf = (state: ConversationState): ToolEntry[] =>
    state.entries.filter((entry): entry is ToolEntry => entry.kind === 'tool');
  /** 說一句話，回那一句的第一個請求、工具卡與花的時間。 */
  const say = async (thread: string, text: string) => {
    asked += 1;
    const prompt = `請${text}#${String(asked)}`;
    const started = Date.now();
    const state = await turn(client, thread, prompt);
    const body = model.bodies.find(
      (candidate) =>
        isMainCall(candidate) &&
        candidate.messages.some((message) => textOf(message).includes(prompt)),
    )!;
    return { body, tools: toolsOf(state), ms: Date.now() - started, state };
  };
  const control = async (action: string) => {
    const response = await fetch(`${origin}${MCP_SERVERS_PATH}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ server: SERVER, action }),
    });
    expect(response.status).toBe(200);
  };
  return {
    gate: gates[0]!,
    gates,
    client,
    cookie,
    origin,
    say,
    control,
    model,
    running,
    toolsOf,
    holdModel: (until: Promise<void> | undefined) => {
      hold = until;
    },
  };
}

type Body = Awaited<ReturnType<typeof serveWith>>['model']['bodies'][number];

const offers = (body: Body): string => JSON.stringify(body.tools);
const systemOf = (body: Body): string => textOf(body.messages[0]!);
/** 送給模型的狀態訊息，照順序。 */
const noticesIn = (body: Body): string[] =>
  body.messages
    .filter((message) => message.role === 'user')
    .map(textOf)
    .filter((text) => text.startsWith('MCP server "'))
    .map((text) =>
      text.includes('is not connected,')
        ? 'not-connected'
        : text.includes('is currently unavailable')
          ? 'unavailable'
          : text.includes('is available.')
            ? 'available'
            : text.includes('is no longer configured')
              ? 'removed'
              : text,
    );

describe.skipIf(SUPERVISOR === undefined).each(COMPOSITION_MODES)(
  'per-thread：開對話時沒連上的 MCP，恢復後補上工具（組合模式 %s）',
  (composition) => {
    it('從沒起來過、宿主在退避空檔：再問一次就有工具，訊息剛好各一則，原因不給模型；新對話跟補上的核准一致', async () => {
      const { gate, say, client, toolsOf, running } = await serveWith({ composition });
      const before = await say('a', '看');
      expect(offers(before.body)).not.toContain(TOOL);
      expect(noticesIn(before.body)).toEqual(['not-connected']);
      expect(systemOf(before.body)).toContain(`- "${SERVER}": not connected`);
      expect(systemOf(before.body)).not.toContain('session-notes');
      expect(JSON.stringify(before.body.messages)).not.toMatch(REASONS);

      await gate.up();
      const after = await say('a', '叫、讀資源');
      expect(after.tools.map((entry) => entry.status)).toEqual(['done', 'done']);
      expect(after.tools[1]?.text).toContain(MEMO_TEXT);
      expect(offers(after.body)).toContain(TOOL);
      expect(noticesIn(after.body)).toEqual(['not-connected', 'available']);
      expect(systemOf(after.body)).not.toContain('cannot be used now');
      const again = await say('a', '看');
      expect(noticesIn(again.body)).toEqual(['not-connected', 'available']);
      expect(systemOf(again.body)).toBe(systemOf(after.body));
      expect(offers(again.body)).toBe(offers(after.body));

      // 補上的工具照設定請人核准。
      const events = await client.openEvents('a');
      await client.runStart('a', '請要問');
      let state = emptyConversation();
      const until = async (done: (now: ConversationState) => boolean): Promise<void> => {
        while (!done(state)) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到');
          state = reduceConversation(state, next.value);
        }
      };
      await until((now) => now.pendings.some(isApprovalPending));
      expect(gate.count('tools/call')).toBe(1);
      const approval = approvalAt(state.pendings);
      await client.inputRespond('a', {
        namespace: [...approval.namespace],
        interrupt_id: approval.interruptId,
        response: uniformDecisions(approval, 'approve'),
      });
      await until((now) =>
        toolsOf(now).some((entry) => entry.name === ASKED_TOOL && entry.status === 'done'),
      );
      await events.return?.(undefined);

      // 之後開的對話一開始就有，沒有狀態訊息。
      const fresh = await say('b', '叫');
      expect(fresh.tools[0]?.status).toBe('done');
      expect(noticesIn(fresh.body)).toEqual([]);
      expect(running.log()).toContain('補上');
    }, 120_000);

    it('要 3 秒才連上：第一句等 2 秒照常回答，第二句有工具，宿主只握手一次', async () => {
      const { gate, say } = await serveWith({ composition });
      await say('a', '看');
      await gate.up({ slowMs: 3_000 });
      const first = await say('a', '看');
      expect(offers(first.body)).not.toContain(TOOL);
      expect(first.ms).toBeGreaterThanOrEqual(1_900);
      expect(first.ms).toBeLessThan(3_000);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const second = await say('a', '叫');
      expect(second.tools[0]?.status).toBe('done');
      expect(noticesIn(second.body)).toEqual(['not-connected', 'available']);
      expect(gate.count('initialize')).toBe(1);
    }, 120_000);

    it('連線被拒不等滿 2 秒；三台都沒回應總共 2 秒；等的時候按停止馬上停', async () => {
      const { gates, say, client } = await serveWith({ composition, servers: 3 });
      await say('a', '看');
      // 離上一次落定滿一秒之後，催的那一次馬上連、馬上被拒。
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      expect((await say('a', '看')).ms).toBeLessThan(1_000);
      for (const gate of gates) await gate.up('hang');
      const hung = await say('a', '看');
      expect(hung.ms).toBeGreaterThanOrEqual(1_900);
      expect(hung.ms).toBeLessThan(3_000);
      expect(noticesIn(hung.body)).toEqual(Array(3).fill('not-connected'));

      const events = await client.openEvents('a');
      await client.runStart('a', '請看');
      let state = emptyConversation();
      while (state.status !== 'running') {
        const next = await events.next();
        if (next.done === true) throw new Error('下行斷了');
        state = reduceConversation(state, next.value);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      const stopped = Date.now();
      await client.runCancel('a');
      while (state.status !== 'stopped') {
        const next = await events.next();
        if (next.done === true) throw new Error('下行斷了');
        state = reduceConversation(state, next.value);
      }
      expect(Date.now() - stopped).toBeLessThan(1_000);
      await events.return?.(undefined);
    }, 120_000);

    it('問過一句之後閒置收掉，恢復後回來再問：工具一開始就在，剛好多一則「可用」', async () => {
      const { gate, say, client, running } = await serveWith({
        composition,
        start: { supervisorOverrides: ['--idle-ms', '1500'] },
      });
      // 下行用 signal 收：沒讀完就 `return()` 的連線還開著，行程就不閒。
      const downlink = new AbortController();
      const events = await client.openEvents('a', { signal: downlink.signal });
      await client.runStart('a', '請看');
      await foldTurn(events);
      downlink.abort();
      await expect.poll(() => liveThreadsOf(running.home), { timeout: 30_000 }).toEqual([]);
      await gate.up();
      const back = await say('a', '叫');
      expect(back.tools.at(-1)?.status).toBe('done');
      expect(noticesIn(back.body)).toEqual(['not-connected', 'available']);
    }, 120_000);

    it('分岔出去的對話不重發；設定裡拿掉之後重開 serve，清一次', async () => {
      const { gate, say, client, running } = await serveWith({ composition });
      await say('a', '看');
      await say('b', '看');
      await gate.up();
      const { state } = await say('a', '看');
      const last = state.entries.findLast((entry) => entry.kind === 'ai');
      const forked = await client.threadFork('a', last?.messageId ?? '');
      if (forked.kind !== 'ok' || !forked.result.ok) throw new Error(JSON.stringify(forked));
      const child = await say(forked.result.value.threadId, '叫');
      expect(child.tools.at(-1)?.status).toBe('done');
      expect(noticesIn(child.body)).toEqual(['not-connected', 'available']);

      running.child.kill('SIGTERM');
      await new Promise((resolve) => running.child.once('exit', resolve));
      const again = await serveWith({
        composition,
        servers: 0,
        start: { dir: resolve(running.home, '../..') },
      });
      expect(noticesIn((await again.say('a', '看')).body)).toEqual(['not-connected', 'available']);
      const cleared = ['not-connected', 'removed'];
      expect(noticesIn((await again.say('b', '看')).body)).toEqual(cleared);
      expect(noticesIn((await again.say('b', '看')).body)).toEqual(cleared);
    }, 120_000);

    it('停用、啟用之後的下一輪各剛好一則，沒有變化就沒有；從沒連上過而停用的說目前不能用', async () => {
      const { gate, say, control } = await serveWith({ composition });
      await say('a', '看');
      await control('disable');
      expect(noticesIn((await say('a', '看')).body)).toEqual(['not-connected', 'unavailable']);
      await control('enable');
      expect(noticesIn((await say('a', '看')).body).at(-1)).toBe('not-connected');
      await gate.up();
      const back = await say('a', '叫');
      const seen = ['not-connected', 'unavailable', 'not-connected', 'available'];
      expect(back.tools[0]?.status).toBe('done');
      expect(noticesIn(back.body)).toEqual(seen);

      await control('disable');
      const off = await say('a', '看');
      expect(noticesIn(off.body)).toEqual([...seen, 'unavailable']);
      expect(offers(off.body)).not.toContain(TOOL);
      expect(systemOf(off.body)).toContain(`- "${SERVER}": currently unavailable`);
      expect(noticesIn((await say('a', '看')).body)).toEqual([...seen, 'unavailable']);
      await control('enable');
      const on = await say('a', '叫');
      expect(on.tools[0]?.status).toBe('done');
      expect(noticesIn(on.body)).toEqual([...seen, 'unavailable', 'available']);
      expect(JSON.stringify(on.body.messages)).not.toMatch(REASONS);
    }, 120_000);

    it('憑證找不到、值填錯：改好受管憑證檔再問一次就補上，不用開新對話', async () => {
      const { gate, say, running } = await serveWith({
        composition,
        connection: { headers: { 'X-Token': { credential: 'NEXUS_TEST_LATE' } } },
      });
      const fill = (value: string) =>
        writeFile(
          join(running.home, CREDENTIALS_FILE),
          `version: 1\nrefs:\n  NEXUS_TEST_LATE: ${value}\n`,
          { mode: 0o600 },
        );
      gate.require('fake-late-token-0123');
      await gate.up();
      const before = await say('a', '看');
      expect(noticesIn(before.body)).toEqual(['not-connected']);
      expect(JSON.stringify(before.body.messages)).not.toContain('NEXUS_TEST_LATE');
      await fill('wrong-late-token-0123');
      const wrong = await say('a', '看');
      expect(offers(wrong.body)).not.toContain(TOOL);
      expect(noticesIn(wrong.body)).toEqual(['not-connected']);
      await fill('fake-late-token-0123');
      // 宿主離上一次失敗不到一秒的不馬上再連。
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      const after = await say('a', '叫');
      expect(after.tools[0]?.status).toBe('done');
      expect(noticesIn(after.body)).toEqual(['not-connected', 'available']);
      expect((await say('b', '叫')).tools[0]?.status).toBe('done');
    }, 120_000);

    it('開對話時憑證就是錯的（server 回 401）：換成對的，同一條對話再問就補上', async () => {
      const { gate, say, running } = await serveWith({
        composition,
        connection: { headers: { 'X-Token': { credential: 'NEXUS_TEST_LATE' } } },
      });
      const fill = (value: string) =>
        writeFile(
          join(running.home, CREDENTIALS_FILE),
          `version: 1\nrefs:\n  NEXUS_TEST_LATE: ${value}\n`,
          { mode: 0o600 },
        );
      gate.require('fake-late-token-0123');
      await gate.up();
      await fill('wrong-late-token-0123');
      const before = await say('a', '看');
      expect(noticesIn(before.body)).toEqual(['not-connected']);
      expect(gate.refused()).toBeGreaterThan(0);
      await fill('fake-late-token-0123');
      // 宿主離上一次失敗不到一秒的不馬上再連。
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      const after = await say('a', '叫');
      expect(after.tools[0]?.status).toBe('done');
      expect(noticesIn(after.body)).toEqual(['not-connected', 'available']);
    }, 120_000);

    it('兩台的前綴重疊、一台沒連上：另一台不用問的工具不問，中途補上的也是', async () => {
      const { gates, say } = await serveWith({
        composition,
        servers: 2,
        rows: [
          { serverName: 'a', approval: { default: 'ask' } },
          { serverName: 'a__b', approval: { default: 'allow' } },
        ],
        tool: 'mcp__a__b__fetch_release_note',
      });
      await say('t', '看');
      await gates[1]!.up();
      for (const thread of ['t', 'fresh']) {
        const said = await say(thread, '叫');
        expect(said.tools.map(({ status }) => status)).toEqual(['done']);
      }
    }, 120_000);

    it('failOnStartupError: true 的那一台停用過、重開時掛不上：設定還在，不說成拿掉了', async () => {
      for (const servers of [2, 1]) {
        const rows = [{ failOnStartupError: true }];
        const start = [];
        for (let index = 0; index < servers; index += 1) {
          start.push(await startGate());
          await start[index]!.up();
        }
        const { gate, say, control, running } = await serveWith({
          composition,
          servers: start,
          rows,
        });
        await say('a', '看');
        await control('disable');
        const seen = ['unavailable'];
        expect(noticesIn((await say('a', '看')).body)).toEqual(seen);
        running.child.kill('SIGTERM');
        await new Promise((resolve) => running.child.once('exit', resolve));
        await gate.down();
        const again = await serveWith({
          composition,
          servers: start,
          rows,
          start: { dir: resolve(running.home, '../..') },
        });
        const back = await again.say('a', '看');
        expect(offers(back.body)).not.toContain(TOOL);
        expect(noticesIn(back.body)).toEqual(seen);
      }
    }, 180_000);

    it('工具藏著時宿主重起、server 還沒好（failOnStartupError: true）：server 恢復後沒有人做任何事，工具回來', async () => {
      const { gate, say, control, running } = await serveWith({
        composition,
        up: true,
        config: { failOnStartupError: true },
      });
      expect(offers((await say('a', '看')).body)).toContain(TOOL);
      await control('disable');
      await expect
        .poll(async () => offers((await say('a', '看')).body), { timeout: 30_000 })
        .not.toContain(TOOL);

      await gate.down();
      const [host] = childrenRunning(running.pid, 'nexus-host');
      expect(host).toBeDefined();
      signalPid(host!, 'SIGKILL');
      await expect
        .poll(() => running.log(), { timeout: 30_000 })
        .toMatch(/重新向宿主 open 失敗.*Failed to connect/u);

      const listed = gate.count('tools/list');
      await gate.up();
      // 沒有人提問，連得上只可能是對話行程自己再開的。
      await expect
        .poll(() => gate.count('tools/list'), { timeout: 45_000 })
        .toBeGreaterThan(listed);
      await expect
        .poll(async () => offers((await say('a', '看')).body), { timeout: 10_000 })
        .toContain(TOOL);
      expect((await say('a', '叫')).tools[0]?.status).toBe('done');
    }, 180_000);

    it('藏著的 stdio server 起動久到取用先到期才失敗（failOnStartupError: true）：反覆再試，宿主同一個原因只記一行', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'nexus-slow-stdio-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const [healthy, boots, script] = ['healthy', 'boots', 'server.sh'].map((name) =>
        join(dir, name),
      ) as [string, string, string];
      writeFileSync(healthy, '');
      // 宿主的取用最多等 5 秒，所以要比它久。
      writeFileSync(
        script,
        `echo x >> ${boots}\nif [ ! -e ${healthy} ]; then sleep 6; echo boom >&2; exit 1; fi\nexec "$@"\n`,
      );
      const { say, control, running } = await serveWith({
        composition,
        config: { failOnStartupError: true },
        connection: {
          transport: 'stdio',
          url: undefined,
          command: '/bin/sh',
          args: [script, process.execPath, '-e', STDIO_SERVER],
        },
      });
      expect(offers((await say('a', '看')).body)).toContain(TOOL);
      await control('disable');
      rmSync(healthy);
      const started = () => readFileSync(boots, 'utf8').split('\n').length - 1;
      const before = started();
      signalPid(childrenRunning(running.pid, 'nexus-host')[0]!, 'SIGKILL');
      // 第三次起了，前兩次就都失敗過。
      await expect.poll(started, { timeout: 60_000 }).toBeGreaterThanOrEqual(before + 3);
      expect(running.log()).toContain('still connecting after');
      const logged = running
        .log()
        .split('\n')
        .filter((line) => line.includes('nexus-host: mcp 錯誤') && line.includes('boom'));
      expect(logged).toHaveLength(1);
    }, 120_000);

    it('回答到一半插話：那一輪不補，下一輪才補', async () => {
      const { gate, say, client, model, holdModel } = await serveWith({ composition });
      await say('a', '看');
      let release = (): void => undefined;
      holdModel(new Promise<void>((resolve) => (release = resolve)));
      const seen = model.bodies.length;
      const running = turn(client, 'a', '請看著');
      await expect.poll(() => model.bodies.length, { timeout: 20_000 }).toBeGreaterThan(seen);
      await gate.up();
      await client.runStart('a', '請再看', { mode: 'steer' });
      holdModel(undefined);
      release();
      await running;
      const inside = model.bodies.slice(seen).filter(isMainCall);
      expect(inside.length).toBeGreaterThan(1);
      expect(textOf(inside.at(-1)!.messages.at(-1)!)).toContain('請再看');
      for (const body of inside) {
        expect(offers(body)).not.toContain(TOOL);
        expect(noticesIn(body)).toEqual(['not-connected']);
      }
      const next = await say('a', '叫');
      expect(next.tools[0]?.status).toBe('done');
      expect(noticesIn(next.body)).toEqual(['not-connected', 'available']);
    }, 120_000);
  },
);

describe('狀態記號', () => {
  it('鍵是畫面讀的那一個', () => {
    expect(MCP_SERVER_STATE_MARKER).toBe('nexus_mcp_server_state');
  });
});
