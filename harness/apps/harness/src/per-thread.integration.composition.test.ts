/**
 * per-thread 整合測試：一對（組合行程加葉子），與 serve 的 composition 開關。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';

import { describe, expect, it, onTestFailed, onTestFinished } from 'vitest';

import {
  startLegacyHttp,
  startMeasureHttp,
  startModernHttp,
} from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import type { RecordedRequest } from '../../../packages/nexus-plugin-mcp/src/http-fixtures.js';
import { CREDENTIALS_FILE } from './credentials.js';
import { foldTurn, wireTextOf as textOf } from './fixtures.js';
import { fakeEndpoint, isMainCall } from './log-derived-history.fixture.js';
import { freePort } from './free-port.fixture.js';
import {
  childrenRunning,
  COMPOSITION,
  percentile,
  replies,
  SUPERVISOR,
  turn,
  usePerThread,
} from './per-thread.fixture.js';

const { start, clientOf } = usePerThread();

/**
 * 一台接了連線、卻不回 `initialize` 的 HTTP MCP server。`recover` 之後送到的照回；已經卡住的，`answerLate` 是 `false` 時永遠不回。
 * `initializes` 是收到過幾次。
 */
async function hangingMcpServer(
  tool: string,
  answerLate = true,
): Promise<{
  url: string;
  initializes: () => number;
  recover: () => void;
  close: () => Promise<void>;
}> {
  let release: (() => void) | undefined;
  let answering = false;
  let initializes = 0;
  const recovered = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = createHttpServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (request.method !== 'POST') {
        response.writeHead(request.method === 'DELETE' ? 200 : 405).end();
        return;
      }
      const message = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        id?: number | string;
        method: string;
      };
      const reply = (body: Record<string, unknown>): void => {
        response
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...body }));
      };
      if (message.id === undefined) {
        response.writeHead(202).end();
      } else if (message.method === 'initialize') {
        initializes += 1;
        if (!answering && !answerLate) return;
        void recovered.then(() => {
          reply({
            result: {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'hang', version: '0' },
            },
          });
        });
      } else if (message.method === 'tools/list') {
        reply({ result: { tools: [{ name: tool, inputSchema: { type: 'object' } }] } });
      } else {
        reply({ error: { code: -32601, message: 'Method not found' } });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`,
    initializes: () => initializes,
    recover: () => {
      answering = true;
      release?.();
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：一對（組合行程加葉子，#2769）',
  () => {
    it('前台的請求經組合行程轉到葉子，這一輪照常答；葉子帶 --pair-socket，組合行程在監督行程底下', async () => {
      const running = await start([{ content: '經橋綁上的回覆。' }], '', undefined, [
        '--composition',
        COMPOSITION!,
      ]);
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));

      expect(replies(await turn(client, 'thread-pair', '你好'))).toEqual(['經橋綁上的回覆。']);

      const leaves = childrenRunning(supervisor, 'conversation-process');
      expect(leaves.length).toBeGreaterThan(0);
      for (const pid of leaves) {
        expect(readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0')).toContain(
          '--pair-socket',
        );
      }
      expect(childrenRunning(supervisor, 'nexus-composition').length).toBeGreaterThan(0);
    }, 180_000);
  },
);

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：serve 的 composition 開關（#3419）',
  () => {
    const argvOf = (pid: number): string[] =>
      readFileSync(`/proc/${String(pid)}/cmdline`, 'utf8').split('\0');

    it('開關開：serve 自己帶 --composition 起組合行程，葉子接上，一輪對話完成', async () => {
      expect(dirname(COMPOSITION!)).toBe(dirname(SUPERVISOR!));
      const running = await start([{ content: '開關開的回覆。' }], '', undefined, [], {
        composition: true,
      });
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));

      expect(replies(await turn(client, 'thread-switch-on', '你好'))).toEqual(['開關開的回覆。']);

      expect(childrenRunning(supervisor, 'nexus-composition').length).toBeGreaterThan(0);
      const leaves = childrenRunning(supervisor, 'conversation-process');
      expect(leaves.length).toBeGreaterThan(0);
      for (const pid of leaves) {
        expect(argvOf(pid)).toContain('--pair-socket');
      }
    }, 180_000);

    const withoutLogPrefix = (log: string): string[] =>
      log.split('\n').map((line) => line.replace(/^.*? \[[A-Z]\] \S+ /u, ''));
    const startupRowLines = (log: string, id: string): string[] =>
      withoutLogPrefix(log).filter((line) => line.startsWith(`  ${id}（`));

    it('開關開：前台開始聽之後經宿主試連報一次，名字與原因句同開關關，開兩條 thread 不再報（#3814）', async () => {
      const port = await freePort();
      const down = [
        '- insert:',
        '    - id: mcp',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'down',
          connection: { transport: 'http', url: `http://127.0.0.1:${String(port)}/mcp` },
        })}`,
        '',
      ].join('\n');
      const plain = await start([{ content: '好' }], down);
      await clientOf(await plain.loginUrl(1));
      await expect
        .poll(() => startupRowLines(plain.log(), 'mcp').length, { timeout: 30_000 })
        .toBe(1);
      const expected = startupRowLines(plain.log(), 'mcp');
      expect(expected[0]).toContain('MCP 伺服器 "down"');

      const running = await start([{ content: '好' }, { content: '好' }], down, undefined, [], {
        composition: true,
      });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      await expect
        .poll(() => startupRowLines(running.log(), 'mcp').length, { timeout: 30_000 })
        .toBe(1);
      const lines = withoutLogPrefix(running.log());
      const at = lines.findIndex((line) => line.startsWith('  mcp（'));
      expect(lines[at - 1]).toMatch(/^警告：\d+ 則外掛掛上時交出的話：$/u);
      expect(startupRowLines(running.log(), 'mcp')).toEqual(expected);
      expect(running.log()).not.toContain('[MCP] 起動後經宿主試連 MCP server 失敗');
      expect(running.log()).not.toContain('v2 的列 id 要等於插件 id');

      expect(replies(await turn(client, 'thread-c1', '你好'))).toEqual(['好']);
      expect(replies(await turn(client, 'thread-c2', '你好'))).toEqual(['好']);
      expect(startupRowLines(running.log(), 'mcp')).toHaveLength(1);
    }, 180_000);

    const NO_WARM = '- id: thread-capacity\n  config:\n    warmProcesses: 0\n';

    const mcpRow = (id: string, config: Record<string, unknown>): string =>
      [
        '- insert:',
        `    - id: ${id}`,
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify(config)}`,
        '',
      ].join('\n');

    it('開關開、預熱池是 0、沒有人開對話：連不上的 HTTP 與 stdio server 各報一次，組合行程一個都沒起（#4259）', async () => {
      const port = await freePort();
      const rows =
        NO_WARM +
        mcpRow('mcp-http', {
          serverName: 'down-http',
          connection: { transport: 'http', url: `http://127.0.0.1:${String(port)}/mcp` },
        }) +
        mcpRow('mcp-stdio', {
          serverName: 'down-stdio',
          connection: {
            transport: 'stdio',
            command: process.execPath,
            args: ['-e', 'process.exit(3)'],
          },
        });
      const running = await start([{ content: '好' }], rows, undefined, [], { composition: true });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      await running.loginUrl(1);
      await expect
        .poll(() => startupRowLines(running.log(), 'mcp-stdio').length, { timeout: 30_000 })
        .toBe(1);
      expect(startupRowLines(running.log(), 'mcp-http')).toHaveLength(1);
      expect(startupRowLines(running.log(), 'mcp-http')[0]).toContain('MCP 伺服器 "down-http"');
      expect(startupRowLines(running.log(), 'mcp-stdio')[0]).toContain('MCP 伺服器 "down-stdio"');
      expect(childrenRunning(running.pid, 'nexus-composition')).toHaveLength(0);
      expect(childrenRunning(running.pid, 'conversation-process')).toHaveLength(0);
    }, 180_000);

    for (const failOnStartupError of [false, true]) {
      it(`開關開，握手卡住的 HTTP server（failOnStartupError: ${String(failOnStartupError)}）：起動照印網址、報告與第一條對話在上限內回來，server 恢復後下一條新對話有工具（#4259）`, async () => {
        const hanging = await hangingMcpServer('quorzz_probe');
        onTestFinished(() => hanging.close());
        const model = await fakeEndpoint(() => ({ content: '收工' }), true);
        onTestFinished(() => model.close());
        const port = await freePort();
        const rows =
          NO_WARM +
          mcpRow('mcp-hang', {
            serverName: 'hang',
            failOnStartupError,
            connection: { transport: 'http', url: hanging.url },
          }) +
          mcpRow('mcp-down', {
            serverName: 'down',
            connection: { transport: 'http', url: `http://127.0.0.1:${String(port)}/mcp` },
          });
        const running = await start([], rows, undefined, [], {
          composition: true,
          liveBaseUrl: model.baseURL,
        });
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const client = await clientOf(await running.loginUrl(1));
        const listening = Date.now();
        const offered = async (thread: string): Promise<{ took: number; tool: boolean }> => {
          const started = Date.now();
          await turn(client, thread, `看看-${thread}`);
          const took = Date.now() - started;
          const body = model.bodies.findLast(
            (candidate) =>
              isMainCall(candidate) &&
              // 最後一則可能是「沒連上」的狀態訊息，接在使用者那一句後面。
              candidate.messages.some((message) => textOf(message).includes(`看看-${thread}`)),
          );
          if (body === undefined) throw new Error(`模型沒收到「看看-${thread}」那一次`);
          return { took, tool: JSON.stringify(body.tools ?? []).includes('quorzz_probe') };
        };

        // 報告與第一條對話同時量：對話開著的時候試連還在跑。
        const reporting = expect
          .poll(() => running.log().includes('still connecting after 5000ms'), { timeout: 30_000 })
          .toBe(true)
          .then(() => Date.now() - listening);
        const during = await offered('thread-during');
        const reported = await reporting;
        await expect
          .poll(() => startupRowLines(running.log(), 'mcp-down').length, { timeout: 30_000 })
          .toBe(1);
        const after = await offered('thread-after');
        hanging.recover();
        const recovered = await offered('thread-recovered');
        console.log(
          `#4259 failOnStartupError=${String(failOnStartupError)}：新對話（試連在跑）${String(during.took)} ms、（已結束）${String(after.took)} ms、恢復後 ${String(recovered.took)} ms；印出網址到報告 ${String(reported)} ms`,
        );
        expect([during.tool, after.tool, recovered.tool]).toEqual([false, false, true]);
        // 網址先印、報告後到：起動沒有等這一台。
        expect(reported).toBeGreaterThan(3_000);
        // 寫了 failOnStartupError 的是整列不掛，沒寫的是掛上時交一則話；兩種都只報一次。
        expect(
          withoutLogPrefix(running.log()).filter((l) => l === '警告：1 列沒有掛上，其餘照樣起來：'),
        ).toHaveLength(failOnStartupError ? 1 : 0);
        // 上限是 5 秒；寬到含起對話行程的時間，仍遠小於沒有上限（不回）。
        expect(during.took).toBeLessThan(30_000);
        expect(after.took).toBeLessThan(30_000);
        expect(reported).toBeLessThan(30_000);
      }, 180_000);
    }

    it('開關開，舊的 initialize 永遠不回的 HTTP server：恢復後新對話第一句就有工具，舊對話下一句補上，都不必按重連（#4259）', async () => {
      const hanging = await hangingMcpServer('quorzz_probe', false);
      onTestFinished(() => hanging.close());
      const model = await fakeEndpoint(() => ({ content: '收工' }), true);
      onTestFinished(() => model.close());
      const rows =
        NO_WARM +
        mcpRow('mcp-hang', {
          serverName: 'hang',
          connectTimeoutMs: 8_000,
          connection: { transport: 'http', url: hanging.url },
        });
      const running = await start([], rows, undefined, [], {
        composition: true,
        liveBaseUrl: model.baseURL,
      });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      const offered = async (thread: string, text: string): Promise<boolean> => {
        await turn(client, thread, text);
        const body = model.bodies.find(
          (candidate) =>
            isMainCall(candidate) &&
            candidate.messages.some((message) => textOf(message).includes(text)),
        );
        if (body === undefined) throw new Error(`模型沒收到「${text}」那一次`);
        return JSON.stringify(body.tools ?? []).includes('quorzz_probe');
      };

      expect(await offered('thread-old', '第一句')).toBe(false);
      const stuck = hanging.initializes();
      hanging.recover();
      await expect.poll(() => hanging.initializes(), { timeout: 30_000 }).toBeGreaterThan(stuck);
      expect(await offered('thread-new', '新對話第一句')).toBe(true);
      expect(await offered('thread-old', '舊對話第二句')).toBe(true);
    }, 180_000);

    it('開關開，stdio 的列連不上：名字與原因句同開關關（宿主照表包守衛起 server），thread 組裝時照樣記', async () => {
      const down = [
        '- insert:',
        '    - id: mcp',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'down',
          connection: {
            transport: 'stdio',
            command: process.execPath,
            args: ['-e', 'process.exit(3)'],
          },
        })}`,
        '',
      ].join('\n');
      const reason = 'Failed to connect to stdio server "down" in auto mode: ';
      const running = await start([{ content: '好' }], down, undefined, [], {
        composition: true,
      });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      await expect
        .poll(() => startupRowLines(running.log(), 'mcp').length, { timeout: 30_000 })
        .toBe(1);
      const [startup] = startupRowLines(running.log(), 'mcp');
      expect(startup).toContain('MCP 伺服器 "down"');
      expect(startup).toContain(reason);

      expect(replies(await turn(client, 'thread-mcp-comp', '你好'))).toEqual(['好']);
      const assemblyWarnings = (): string[] =>
        running
          .log()
          .split('\n')
          .filter((line) =>
            line.includes('[組裝] thread "thread-mcp-comp" 警告：mcp（@nexus/plugin-mcp）：'),
          );
      await expect.poll(() => assemblyWarnings().length, { timeout: 30_000 }).toBe(1);
      expect(assemblyWarnings()[0]).toContain('MCP 伺服器 "down"');
      expect(assemblyWarnings()[0]).toContain(reason);
      expect(startupRowLines(running.log(), 'mcp')).toHaveLength(1);
    }, 180_000);

    it.each([
      ['新協定（@modelcontextprotocol/server 2.x）', startModernHttp, '2026-07-28'],
      ['舊協定', startLegacyHttp, undefined],
    ] as const)(
      '開關開，%s：工具呼叫經組合行程由宿主代發，宿主照 servers 表連、從受管憑證檔代入憑證（#2699）',
      async (_label, startFixture, protocol) => {
        const fixture = await startFixture();
        onTestFinished(() => fixture.close());
        const secret = 'FAKE-composition-token-0123456789';
        const row = [
          '- insert:',
          '    - id: mcp',
          "      name: '@nexus/plugin-mcp'",
          `      config: ${JSON.stringify({
            serverName: 'notes',
            approval: { default: 'allow' },
            connection: {
              transport: 'http',
              url: fixture.url,
              headers: { Authorization: { credential: 'NEXUS_TEST_NOTES', prefix: 'Bearer ' } },
            },
          })}`,
          '',
        ].join('\n');
        const running = await start(
          [
            {
              content: '',
              toolCalls: [{ name: 'mcp__notes__fetch_release_note', args: { topic: '橋' } }],
            },
            { content: '收工' },
          ],
          row,
          async (home) => {
            await writeFile(
              join(home, CREDENTIALS_FILE),
              `version: 1\nrefs:\n  NEXUS_TEST_NOTES: ${secret}\n`,
              { mode: 0o600 },
            );
          },
          [],
          { composition: true },
        );
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const client = await clientOf(await running.loginUrl(1));
        const state = await turn(client, 'thread-mcp-via-composition', '查');
        expect(JSON.stringify(state.entries.filter((entry) => entry.kind === 'tool'))).toContain(
          '橋｜',
        );
        const calls = fixture.requests.filter((request) =>
          request.rpcMethods.includes('tools/call'),
        );
        expect(calls.length).toBeGreaterThan(0);
        // 憑證只有宿主代入得到：葉子手上的是占位值，自己連的話送出去的是它。
        for (const request of fixture.requests) {
          expect(request.authorization).toBe(`Bearer ${secret}`);
        }
        if (protocol !== undefined) expect(calls[0]?.protocolVersion).toBe(protocol);
        const plugins = JSON.parse(
          await readFile(join(running.home, 'host-plugins.json'), 'utf8'),
        ) as { config: { servers: Record<string, unknown>; credentials: string } }[];
        expect(Object.keys(plugins[0]!.config.servers)).toEqual(['notes']);
        expect(plugins[0]!.config.credentials).toBe(join(running.home, CREDENTIALS_FILE));
        expect(JSON.stringify(plugins)).not.toContain(secret);
      },
      180_000,
    );

    it('開關開，清單掛兩台 MCP server：兩列都起，兩台的工具都經宿主呼叫得到（#3891）', async () => {
      const notes = await startModernHttp();
      onTestFinished(() => notes.close());
      const crm = await startModernHttp();
      onTestFinished(() => crm.close());
      const mcpRow = (id: string, serverName: string, url: string): string =>
        [
          `    - id: ${id}`,
          "      name: '@nexus/plugin-mcp'",
          `      config: ${JSON.stringify({
            serverName,
            approval: { default: 'allow' },
            connection: { transport: 'http', url },
          })}`,
        ].join('\n');
      const rows = [
        '- insert:',
        mcpRow('mcp', 'notes', notes.url),
        mcpRow('mcp-crm', 'crm', crm.url),
        '',
      ].join('\n');
      const running = await start(
        [
          {
            content: '',
            toolCalls: [
              { name: 'mcp__notes__fetch_release_note', args: { topic: '甲' } },
              { name: 'mcp__crm__fetch_release_note', args: { topic: '乙' } },
            ],
          },
          { content: '收工' },
        ],
        rows,
        undefined,
        [],
        { composition: true },
      );
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      const client = await clientOf(await running.loginUrl(1));
      const state = await turn(client, 'thread-two-mcp', '查');
      const tools = state.entries.filter((entry) => entry.kind === 'tool');
      expect(tools.map((entry) => [entry.name, entry.status])).toEqual([
        ['mcp__notes__fetch_release_note', 'done'],
        ['mcp__crm__fetch_release_note', 'done'],
      ]);
      expect(notes.requests.some((request) => request.rpcMethods.includes('tools/call'))).toBe(
        true,
      );
      expect(crm.requests.some((request) => request.rpcMethods.includes('tools/call'))).toBe(true);
      expect(running.log()).not.toContain('v2 的列 id 要等於插件 id');
    }, 180_000);

    it('開關開，清單掛兩台連不上的 MCP server：起動時兩列經宿主試連，各報一次（#3891）', async () => {
      const downRow = (id: string, serverName: string, port: number): string =>
        [
          `    - id: ${id}`,
          "      name: '@nexus/plugin-mcp'",
          `      config: ${JSON.stringify({
            serverName,
            connection: { transport: 'http', url: `http://127.0.0.1:${String(port)}/mcp` },
          })}`,
        ].join('\n');
      const rows = [
        '- insert:',
        downRow('mcp', 'down-a', await freePort()),
        downRow('mcp-crm', 'down-b', await freePort()),
        '',
      ].join('\n');
      const running = await start([{ content: '好' }], rows, undefined, [], { composition: true });
      onTestFailed(() => {
        console.log(running.log().slice(-20_000));
      });
      await clientOf(await running.loginUrl(1));
      await expect
        .poll(
          () =>
            startupRowLines(running.log(), 'mcp').length +
            startupRowLines(running.log(), 'mcp-crm').length,
          { timeout: 30_000 },
        )
        .toBe(2);
      expect(startupRowLines(running.log(), 'mcp')[0]).toContain('MCP 伺服器 "down-a"');
      expect(startupRowLines(running.log(), 'mcp-crm')[0]).toContain('MCP 伺服器 "down-b"');
      expect(running.log()).not.toContain('v2 的列 id 要等於插件 id');
    }, 180_000);

    const measureRow = (url: string): string =>
      [
        '- insert:',
        '    - id: mcp',
        "      name: '@nexus/plugin-mcp'",
        `      config: ${JSON.stringify({
          serverName: 'measure',
          approval: { default: 'allow' },
          connection: { transport: 'http', url },
        })}`,
        '',
      ].join('\n');

    const toolCallsOf = (requests: readonly RecordedRequest[]): RecordedRequest[] =>
      requests.filter((request) => request.rpcMethods.includes('tools/call'));

    it.each([
      ['新協定', 'modern'],
      ['舊協定', 'legacy'],
    ] as const)(
      '開關開，%s：取消一次工具呼叫，server 那一側的那則請求被中止（#2570、#2699）',
      async (_label, protocol) => {
        const aborted: RecordedRequest[] = [];
        const fixture = await startMeasureHttp(protocol, {
          onClose: (request, finished) => {
            if (!finished) aborted.push(request);
          },
        });
        onTestFinished(() => fixture.close());
        const running = await start(
          [
            { content: '', toolCalls: [{ name: 'mcp__measure__hang', args: {} }] },
            { content: '停了' },
          ],
          measureRow(fixture.url),
          undefined,
          [],
          { composition: true },
        );
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const client = await clientOf(await running.loginUrl(1));
        const thread = `thread-cancel-${protocol}`;
        const events = await client.openEvents(thread);
        await client.runStart(thread, '卡住');
        await expect.poll(() => toolCallsOf(fixture.requests).length, { timeout: 60_000 }).toBe(1);
        await client.runCancel(thread);
        await foldTurn(events);
        await events.return?.(undefined);

        const [call] = toolCallsOf(fixture.requests);
        await expect.poll(() => aborted.includes(call!), { timeout: 15_000 }).toBe(true);
        const notified = fixture.requests.some((request) =>
          request.rpcMethods.includes('notifications/cancelled'),
        );
        // 舊協定 server 收得到取消通知；新協定只看得到那則 POST 被中止（docs/internals/mcp-host.md〈跟 TS 的差距〉的取消那一條）。
        if (protocol === 'legacy') expect(notified).toBe(true);
        console.log(
          `[#2699 取消] ${protocol}：那則 tools/call 被中止，server 收到取消通知：${String(notified)}`,
        );
      },
      180_000,
    );

    it('量測：同一個 MCP 工具呼叫開關關與開的耗時，1 KiB／1 MiB／16 MiB 的端到端時間與記憶體高水位，超過 16 MiB 照舊拒（#2699）', async () => {
      const MiB = 1024 * 1024;
      const SMALL = 20;
      const sizes = [
        ['1 KiB', 1024],
        ['1 MiB', MiB],
        // 結果包上 JSON-RPC 的封套之後仍在 16 MiB 之內；下一筆剛好超過。
        ['16 MiB − 1 KiB', 16 * MiB - 1024],
        ['16 MiB + 1 KiB', 16 * MiB + 1024],
      ] as const;
      const highWater = (pid: number): number => {
        const line = readFileSync(`/proc/${String(pid)}/status`, 'utf8')
          .split('\n')
          .find((entry) => entry.startsWith('VmHWM:'));
        return Number(line?.replace(/\D+/gu, '') ?? 'NaN');
      };
      const peakOf = (pids: readonly number[]): number =>
        Math.max(...pids.map((pid) => highWater(pid)));

      interface Measured {
        readonly small: number[];
        readonly sized: { label: string; ms: number; status: string; error?: string }[];
        readonly memory: {
          leafBefore: number;
          leafAfter: number;
          compBefore?: number;
          compAfter?: number;
        };
      }

      async function measure(composition: boolean): Promise<Measured> {
        const fixture = await startMeasureHttp('modern');
        onTestFinished(() => fixture.close());
        const calls = [
          ...Array.from({ length: SMALL }, () => 16),
          ...sizes.map(([, bytes]) => bytes),
        ];
        const running = await start(
          calls.flatMap((bytes) => [
            { content: '', toolCalls: [{ name: 'mcp__measure__blob', args: { bytes } }] },
            { content: '好' },
          ]),
          measureRow(fixture.url),
          undefined,
          [],
          { composition },
        );
        onTestFailed(() => {
          console.log(running.log().slice(-20_000));
        });
        const supervisor = running.pid;
        const client = await clientOf(await running.loginUrl(1));
        const thread = `thread-measure-${composition ? 'on' : 'off'}`;
        const timed = async (bytes: number) => {
          const startedAt = performance.now();
          const state = await turn(client, thread, `取 ${String(bytes)}`);
          const ms = performance.now() - startedAt;
          const entry = state.entries.find((item) => item.kind === 'tool');
          return { ms, status: entry?.status ?? 'none', error: entry?.error };
        };
        // 第一輪含連線與握手，不算進比較。
        await timed(16);
        const small: number[] = [];
        for (let i = 1; i < SMALL; i += 1) small.push((await timed(16)).ms);
        const leaves = () => childrenRunning(supervisor, 'conversation-process');
        const comps = () => childrenRunning(supervisor, 'nexus-composition');
        const leafBefore = peakOf(leaves());
        const compBefore = composition ? peakOf(comps()) : undefined;
        const sized: Measured['sized'] = [];
        for (const [label, bytes] of sizes) {
          const result = await timed(bytes);
          sized.push({
            label,
            ms: result.ms,
            status: result.status,
            ...(result.error !== undefined && { error: result.error }),
          });
        }
        return {
          small,
          sized,
          memory: {
            leafBefore,
            leafAfter: peakOf(leaves()),
            ...(composition && { compBefore, compAfter: peakOf(comps()) }),
          },
        };
      }

      const off = await measure(false);
      const on = await measure(true);
      const stat = (values: readonly number[]): string =>
        `p50 ${percentile(values, 50).toFixed(1)}、p99 ${percentile(values, 99).toFixed(1)} ms`;
      const lines = [
        `[#2699 量測] 一輪一次 MCP 工具呼叫（16 位元組，${String(SMALL - 1)} 輪）：開關關 ${stat(off.small)}；開關開 ${stat(on.small)}`,
        ...sizes.map(([label], i) => {
          const a = off.sized[i]!;
          const b = on.sized[i]!;
          return `[#2699 量測] ${label}：開關關 ${a.ms.toFixed(0)} ms（${a.status}）；開關開 ${b.ms.toFixed(0)} ms（${b.status}）`;
        }),
        `[#2699 量測] VmHWM（kB，大小那幾輪之前→之後）：開關關 葉子 ${String(off.memory.leafBefore)}→${String(off.memory.leafAfter)}；` +
          `開關開 葉子 ${String(on.memory.leafBefore)}→${String(on.memory.leafAfter)}、組合行程 ${String(on.memory.compBefore)}→${String(on.memory.compAfter)}`,
        `[#2699 量測] 超過 16 MiB 的錯誤：開關關「${off.sized[3]?.error ?? ''}」；開關開「${on.sized[3]?.error ?? ''}」`,
      ];
      console.log(lines.join('\n'));

      for (const measured of [off, on]) {
        expect(measured.sized.slice(0, 3).map((entry) => entry.status)).toEqual([
          'done',
          'done',
          'done',
        ]);
        expect(measured.sized[3]?.status).toBe('failed');
      }
      expect(on.sized[3]?.error).toBe(off.sized[3]?.error);
      // 16 MiB 那一輪整輪也遠在橋的 STALL_TIMEOUT（30 秒）之內：葉子一直在讀，不會被當成不讀而斷線。
      expect(on.sized[2]!.ms).toBeLessThan(30_000);
    }, 600_000);

    it('開關關（預設）：沒有組合行程，葉子不帶 --pair-socket，一輪對話照常', async () => {
      const running = await start([{ content: '開關關的回覆。' }]);
      const supervisor = running.pid;
      const client = await clientOf(await running.loginUrl(1));

      expect(replies(await turn(client, 'thread-switch-off', '你好'))).toEqual(['開關關的回覆。']);

      expect(childrenRunning(supervisor, 'nexus-composition')).toEqual([]);
      const leaves = childrenRunning(supervisor, 'conversation-process');
      expect(leaves.length).toBeGreaterThan(0);
      for (const pid of leaves) {
        expect(argvOf(pid)).not.toContain('--pair-socket');
        expect(argvOf(pid)).not.toContain('--kernel');
      }
    }, 180_000);
  },
);
