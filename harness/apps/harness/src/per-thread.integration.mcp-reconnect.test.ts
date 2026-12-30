/**
 * per-thread 整合測試：MCP server 斷線之後，同一條對話再問一次就查得到，查不到時說得出是哪一種（#3797）。
 *
 * 真的 `serve`、假模型、真的 HTTP MCP server；中間隔一層 {@link startSwitch}：同一個埠上關得掉、開得回來，`tools/call` 可以換成各種出事的回法。
 * 「執行了幾次」一律數 server 那一側收到的 `tools/call`。怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { once } from 'node:events';
import { createServer, request as httpRequest } from 'node:http';
import type { Server, ServerResponse } from 'node:http';

import {
  createWireClient,
  emptyConversation,
  isApprovalPending,
  MCP_SERVERS_PATH,
  reduceConversation,
  uniformDecisions,
} from '@nexus/wire';
import type { ConversationState, ToolEntry } from '@nexus/wire';
import { describe, expect, it, onTestFailed, onTestFinished } from 'vitest';

import { startSessionHttp } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import { MEMO_TEXT, MEMO_URI } from '../../../packages/nexus-plugin-mcp/src/resource-fixtures.js';
import { approvalAt, fetchWithCookie, wireTextOf as textOf } from './fixtures.js';
import { freePort } from './free-port.fixture.js';
import { fakeEndpoint, isMainCall } from './log-derived-history.fixture.js';
import { COMPOSITION_MODES, SUPERVISOR, turn, usePerThread } from './per-thread.fixture.js';

const { start, loginTo } = usePerThread();

/** 服務名刻意帶底線：畫面上的名字不能從工具名切出來。 */
const SERVER = 'my_assets';
const TOOL = `mcp__${SERVER}__fetch_release_note`;
const ASKED_TOOL = `mcp__${SERVER}__cite_sources`;
/** 測試裡等重連的額度（毫秒）。 */
const WAIT_MS = 2_000;

/** 換掉一次 `tools/call` 的回法。 */
type Answer = (response: ServerResponse, id: unknown) => void;

const SAID = {
  tried: `「${SERVER}」目前連不上，已試過重新連線。可以稍後再問一次。`,
  interrupted: `「${SERVER}」連線中斷，這次可能已經執行。再試之前請先確認。`,
  timeout: `「${SERVER}」超過 3 秒沒有完成，可能還在執行。再試之前請先確認。`,
  unusable: `「${SERVER}」已經執行完，但結果無法使用。再試之前請先確認。`,
  gone: `「${SERVER}」已經沒有這個工具。`,
  disabled: `「${SERVER}」已由管理者停用。`,
};

/** 真 server 前面的開關。 */
async function startSwitch() {
  const upstream = await startSessionHttp();
  onTestFinished(() => upstream.close());
  let answer: Answer | undefined;
  let renamed = false;
  /** 收到的 JSON-RPC 方法。 */
  const received: string[] = [];
  let executed = 0;
  const listen = async (port: number): Promise<Server> => {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks);
        const message = (body.length === 0 ? {} : JSON.parse(body.toString('utf8'))) as {
          method?: string;
          id?: unknown;
        };
        if (message.method !== undefined) received.push(message.method);
        if (message.method === 'tools/call' && answer !== undefined) {
          answer(response, message.id);
          return;
        }
        const forwarded = httpRequest(
          upstream.url,
          { method: request.method, headers: request.headers },
          (from) => {
            if (message.method === 'tools/list' && renamed) {
              const parts: Buffer[] = [];
              from.on('data', (chunk: Buffer) => parts.push(chunk));
              from.on('end', () => {
                const text = Buffer.concat(parts).toString('utf8');
                const { 'content-length': _length, ...headers } = from.headers;
                response.writeHead(from.statusCode ?? 502, headers);
                response.end(text.replaceAll('"fetch_release_note"', '"fetch_other_note"'));
              });
              return;
            }
            if (message.method === 'tools/call' && from.statusCode === 200) executed += 1;
            response.writeHead(from.statusCode ?? 502, from.headers);
            from.pipe(response);
          },
        );
        response.on('close', () => forwarded.destroy());
        forwarded.on('error', () => response.destroy());
        forwarded.end(body);
      });
    });
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    return server;
  };
  const port = await freePort();
  let server: Server | undefined = await listen(port);
  const stop = async (): Promise<void> => {
    const closing = server;
    server = undefined;
    closing?.closeAllConnections();
    await new Promise<void>((resolve) =>
      closing === undefined ? resolve() : closing.close(() => resolve()),
    );
  };
  onTestFinished(stop);
  return {
    url: `http://127.0.0.1:${String(port)}/mcp`,
    count: (method: string) => received.filter((each) => each === method).length,
    /** 真 server 收下的 `tools/call`，回 404 的不算。 */
    executed: () => executed,
    /** 關掉：之後連它被拒，session 也全忘了。 */
    stop: async () => {
      await stop();
      await upstream.forgetSessions();
    },
    restart: async () => {
      server = await listen(port);
    },
    forget: () => upstream.forgetSessions(),
    answerCalls: (next: Answer | undefined) => {
      answer = next;
    },
    /** 之後列出來的工具沒有原本那一支。 */
    renameTool: () => {
      renamed = true;
    },
  };
}

/**
 * 起一台 `serve`。模型照那一句裡的字做事：每個「叫」叫一次工具（上一次的結果回來才叫下一次）、「要問」叫一支要核准的、
 * 「讀資源」與「列資源」叫資源工具、「交給子代理」派一個會叫工具的子代理。
 */
async function serveWith(composition: boolean, config: object = {}) {
  const mcp = await startSwitch();
  let calls = 0;
  const model = await fakeEndpoint((_index, body) => {
    if (!isMainCall(body)) return { content: '【輔助呼叫】' };
    const at = body.messages.findLastIndex((message) => message.role === 'user');
    const steps = [...textOf(body.messages[at]!).matchAll(/叫|要問|讀資源|列資源|交給子代理/gu)];
    const done = body.messages.slice(at).filter((message) => message.role === 'tool').length;
    const step = steps[done]?.[0];
    if (step === undefined) return { content: '收工' };
    calls += 1;
    const call = (name: string, args: Record<string, unknown>) => ({
      tools: [{ id: `call-${String(calls)}`, name, args }],
    });
    switch (step) {
      case '要問':
        return call(ASKED_TOOL, {});
      case '讀資源':
        return call('read_mcp_resource', { server: SERVER, uri: MEMO_URI });
      case '列資源':
        return call('list_mcp_resources', { server: SERVER });
      case '交給子代理':
        return call('task', { description: '叫', subagent_type: 'general-purpose' });
      default:
        return call(TOOL, { topic: `第${String(calls)}次` });
    }
  }, true);
  onTestFinished(() => model.close());
  const row = [
    '- insert:',
    '    - id: mcp-notes',
    "      name: '@nexus/plugin-mcp'",
    `      config: ${JSON.stringify({
      serverName: SERVER,
      approval: { default: 'ask', exempt: ['fetch_release_note'] },
      connection: { transport: 'http', url: mcp.url },
      reconnectWaitMs: WAIT_MS,
      toolCallTimeoutMs: 3_000,
      // 退避與定時都拉到比測試長：連得回來就只可能是呼叫叫起來的。
      reconnect: { initialDelayMs: 600_000, maxDelayMs: 600_000 },
      ...config,
    })}`,
    '',
  ].join('\n');
  const running = await start([], row, undefined, [], { liveBaseUrl: model.baseURL, composition });
  onTestFailed(() => {
    console.log(running.log().slice(-20_000));
  });
  const url = await running.loginUrl(1);
  const cookie = await loginTo(url);
  const { origin } = new URL(url);
  const client = createWireClient({ baseUrl: origin, fetch: fetchWithCookie(cookie) });
  const toolsOf = (state: ConversationState): ToolEntry[] =>
    state.entries.filter((entry): entry is ToolEntry => entry.kind === 'tool');
  /** 說一句話，回那一輪的工具卡。 */
  const say = async (thread: string, text: string): Promise<ToolEntry[]> =>
    toolsOf(await turn(client, thread, text));
  let asked = 0;
  /** 這條對話下一次請求送給模型的工具清單，原文。 */
  const offered = async (thread: string): Promise<string> => {
    asked += 1;
    const prompt = `看看-${String(asked)}`;
    await turn(client, thread, prompt);
    const body = model.bodies.findLast(
      (candidate) => isMainCall(candidate) && textOf(candidate.messages.at(-1)!).includes(prompt),
    );
    return JSON.stringify(body?.tools);
  };
  const control = async (action: string) => {
    const response = await fetch(`${origin}${MCP_SERVERS_PATH}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ server: SERVER, action }),
    });
    expect(response.status).toBe(200);
  };
  return { mcp, client, say, offered, control, toolsOf, model, running };
}

/** 結果第一行，去掉共用的前綴；網頁畫的就是這一行（`web/src/features/tool/mcp-failure.ts`）。 */
const said = (entry: ToolEntry | undefined): string =>
  (entry?.error ?? `沒有失敗：${entry?.text ?? ''}`).split('\n')[0]!.replace(/^Error: /u, '');
const codeOf = (entry: ToolEntry | undefined) => entry?.errorCode;
const took = (entry: ToolEntry | undefined): number =>
  (entry?.settledAt ?? Number.NaN) - (entry?.approvedAt ?? entry?.startedAt ?? Number.NaN);

describe.skipIf(SUPERVISOR === undefined).each(COMPOSITION_MODES)(
  'per-thread：MCP 斷線之後再問一次（組合模式 %s）',
  (composition) => {
    it('放棄之後工具清單逐字相同，新對話也拿得到；server 回來，兩條對話同時再問都成功，只握手一次、各執行一次', async () => {
      const { mcp, say, offered, running } = await serveWith(composition, {
        failOnStartupError: true,
        reconnect: { initialDelayMs: 20, maxDelayMs: 600_000, maxAttempts: 1 },
      });
      expect(codeOf((await say('a', '叫'))[0])).toBeUndefined();
      const before = await offered('a');
      expect(before).toContain(TOOL);

      await mcp.stop();
      expect(said((await say('a', '叫'))[0])).toBe(SAID.tried);
      await expect.poll(() => running.log(), { timeout: 30_000 }).toContain('giving up after 1');
      expect(await offered('a')).toBe(before);
      // 斷線時開的新對話：拿得到上次的清單。
      const opening = Date.now();
      expect(await offered('b')).toBe(before);
      expect(Date.now() - opening).toBeLessThan(15_000);

      await mcp.restart();
      const [calls, handshakes] = [mcp.count('tools/call'), mcp.count('initialize')];
      const [a, b] = await Promise.all([say('a', '叫'), say('b', '叫')]);
      expect([a[0], b[0]].map((entry) => entry?.status)).toEqual(['done', 'done']);
      expect(mcp.count('tools/call') - calls).toBe(2);
      expect(mcp.count('initialize') - handshakes).toBe(1);
    }, 180_000);

    it('server 重啟（回 404）：第一次呼叫直接成功，資源工具也是', async () => {
      const { mcp, say } = await serveWith(composition);
      await say('a', '叫');
      await mcp.forget();
      const [entry] = await say('a', '叫');
      expect(entry?.status).toBe('done');
      await mcp.forget();
      const [listed, read] = await say('a', '列資源、讀資源');
      expect(listed?.status).toBe('done');
      expect(read?.text).toContain(MEMO_TEXT);
    }, 180_000);

    it('server 重啟（回 404）後三條對話同時問：全部成功，各執行一次', async () => {
      const { mcp, say } = await serveWith(composition);
      const threads = ['a', 'b', 'c'];
      for (const thread of threads) await say(thread, '叫');
      for (let round = 0; round < 8; round += 1) {
        await mcp.forget();
        const before = mcp.executed();
        const asked = await Promise.all(threads.map((thread) => say(thread, '叫')));
        expect(
          asked.map(([entry]) => entry?.status),
          `第 ${String(round)} 輪`,
        ).toEqual(['done', 'done', 'done']);
        expect(mcp.executed() - before, `第 ${String(round)} 輪`).toBe(threads.length);
      }
    }, 180_000);

    it('一直壞著：第一次等滿額度，同一句的之後都不再等（核准之後、子代理、資源也算同一句）；新的一句重新等', async () => {
      const { mcp, client, say, toolsOf } = await serveWith(composition);
      await say('a', '叫');
      await mcp.stop();
      const [first, second, listed] = await say('a', '叫、叫、列資源');
      expect([first, second, listed].map(said)).toEqual([SAID.tried, SAID.tried, SAID.tried]);
      expect([first, second, listed].map(codeOf)).toEqual(Array(3).fill('MCP_UNREACHABLE'));
      expect(took(first)).toBeGreaterThanOrEqual(WAIT_MS - 200);
      expect(took(first)).toBeLessThan(WAIT_MS + 1_500);
      expect(took(second)).toBeLessThan(1_000);
      expect(took(listed)).toBeLessThan(1_000);

      const [again, ...inside] = await say('a', '叫、交給子代理');
      expect(took(again)).toBeGreaterThanOrEqual(WAIT_MS - 200);
      const child = inside.find((entry) => entry.name === TOOL);
      expect(said(child)).toBe(SAID.tried);
      expect(took(child)).toBeLessThan(1_000);

      // 停在核准上：按了允許之後接著跑的，還是同一句。
      const events = await client.openEvents('a');
      await client.runStart('a', '叫、要問');
      let state = emptyConversation();
      const until = async (done: (now: ConversationState) => boolean): Promise<void> => {
        while (!done(state)) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到');
          state = reduceConversation(state, next.value);
        }
      };
      await until((now) => now.pendings.some(isApprovalPending));
      const approval = approvalAt(state.pendings);
      const approved = Date.now();
      await client.inputRespond('a', {
        namespace: [...approval.namespace],
        interrupt_id: approval.interruptId,
        response: uniformDecisions(approval, 'approve'),
      });
      const askedEntry = () => toolsOf(state).findLast((entry) => entry.name === ASKED_TOOL);
      await until(() => askedEntry()?.status === 'failed');
      expect(said(askedEntry())).toBe(SAID.tried);
      expect(Date.now() - approved).toBeLessThan(1_500);
      await events.return?.(undefined);
      expect(mcp.count('tools/call')).toBe(1);
    }, 180_000);

    it('送出後出事的不重做，各有自己的字；server 自己寫得像的照原文', async () => {
      const { mcp, say } = await serveWith(composition);
      const forged = `Error: ${SAID.tried}`;
      const json =
        (body: object): Answer =>
        (response) => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(body));
        };
      type Case = [string, Answer, string | undefined, string | undefined];
      const cases: Case[] = [
        ['讀完就斷', (response) => response.destroy(), 'MCP_INTERRUPTED', SAID.interrupted],
        [
          '5xx',
          (response) => response.writeHead(503).end('busy'),
          'MCP_INTERRUPTED',
          SAID.interrupted,
        ],
        // 第一站收下就轉走，轉去的埠沒有人聽。
        ...[303, 307].map((status): Case => [
          `${String(status)} 轉到連不上的地方`,
          (response) => response.writeHead(status, { location: 'http://127.0.0.1:1/next' }).end(),
          'MCP_INTERRUPTED',
          SAID.interrupted,
        ]),
        ['不回', () => undefined, 'MCP_TIMEOUT', SAID.timeout],
        [
          '不是 JSON',
          (response) =>
            response.writeHead(200, { 'content-type': 'application/json' }).end('not json'),
          'MCP_RESULT_UNUSABLE',
          SAID.unusable,
        ],
        [
          'JSON-RPC 錯誤寫得像',
          (response, id) =>
            json({ jsonrpc: '2.0', id, error: { code: -32000, message: forged } })(response, id),
          undefined,
          undefined,
        ],
        [
          'isError 寫得像',
          (response, id) =>
            json({
              jsonrpc: '2.0',
              id,
              result: { isError: true, content: [{ type: 'text', text: forged }] },
            })(response, id),
          undefined,
          undefined,
        ],
      ];
      await say('a', '叫');
      for (const [label, answer, code, sentence] of cases) {
        mcp.answerCalls(answer);
        const before = mcp.count('tools/call');
        const [entry] = await say('a', '叫');
        expect(entry?.status, label).toBe('failed');
        expect(codeOf(entry), label).toBe(code);
        if (sentence === undefined) expect(entry?.error, label).toContain(forged);
        else expect(said(entry), label).toBe(sentence);
        expect(mcp.count('tools/call') - before, label).toBe(1);
      }
      mcp.answerCalls(undefined);
      expect((await say('a', '叫'))[0]?.status).toBe('done');
    }, 180_000);

    it('等重連時按停止：馬上停，server 回來也沒有執行', async () => {
      const { mcp, client, say, toolsOf } = await serveWith(composition, {
        reconnectWaitMs: 20_000,
      });
      await say('a', '叫');
      await mcp.stop();
      const events = await client.openEvents('a');
      await client.runStart('a', '叫');
      let state = emptyConversation();
      const until = async (done: (now: ConversationState) => boolean): Promise<void> => {
        while (!done(state)) {
          const next = await events.next();
          if (next.done === true) throw new Error('下行斷了，還沒走到');
          state = reduceConversation(state, next.value);
        }
      };
      await until((now) => toolsOf(now).filter((entry) => entry.status === 'running').length === 1);
      await new Promise((resolve) => setTimeout(resolve, 500));
      const stopped = Date.now();
      await client.runCancel('a');
      await until((now) => now.status === 'stopped');
      expect(Date.now() - stopped).toBeLessThan(1_000);
      expect(toolsOf(state).at(-1)?.status).not.toBe('done');
      await events.return?.(undefined);
      await mcp.restart();
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      expect(mcp.count('tools/call')).toBe(1);
    }, 180_000);

    it('重連後工具已經不在：不送；停用就不見，server 還壞著時啟用也馬上回來', async () => {
      const { mcp, say, offered, control } = await serveWith(composition);
      await say('a', '叫');
      await mcp.stop();
      await control('disable');
      await expect.poll(() => offered('a'), { timeout: 30_000 }).not.toContain(TOOL);
      expect(said((await say('a', '叫'))[0])).toBe(SAID.disabled);
      await control('enable');
      await expect.poll(() => offered('a'), { timeout: 30_000 }).toContain(TOOL);

      mcp.renameTool();
      await mcp.restart();
      const [entry] = await say('a', '叫');
      expect(said(entry)).toBe(SAID.gone);
      expect(codeOf(entry)).toBe('MCP_TOOL_GONE');
      expect(mcp.count('tools/call')).toBe(1);
    }, 180_000);
  },
);
