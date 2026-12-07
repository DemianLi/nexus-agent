/**
 * 測試用的 HTTP MCP server：起在 `127.0.0.1` 的真 server，**舊協議與新協議各一台**，不打外網。
 *
 * 照 dsh 的 `packages/mcp/mcp-client/tests/http-fixture.ts`（新協議，`createMcpHandler` ＋ `toNodeHandler`，無狀態）；
 * 舊協議那台用單包 SDK 1.x 的 `StreamableHTTPServerTransport`，同樣無狀態（每個請求一個 server 與 transport）。
 * 兩台掛的工具是同一組定義（[`fixture-tools.ts`](./fixture-tools.ts)／[`modern-tools.ts`](./modern-tools.ts)），所以
 * 「工具名與結果與 stdio 路徑一致」是同一組斷言跑出來的。
 *
 * **斷言都量在 server 這一側可觀察的東西**：每個請求的標頭與 JSON-RPC 方法、目前開著的連線數。client 那邊
 * 看到什麼不算證據。不進 `index.ts` 的匯出。
 */

import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { McpServer as LegacyMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { NodeIncomingMessageLike } from '@modelcontextprotocol/node';
import { z } from 'zod';
import { registerFixtureTools } from './fixture-tools.js';
import { registerModernTools } from './modern-tools.js';
import { MEMO_TEXT, MEMO_URI } from './resource-fixtures.js';

/** server 看到的一個請求。 */
export interface RecordedRequest {
  readonly httpMethod: string;
  /** 這個請求的 JSON-RPC 方法（`tools/list`、`tools/call`、`initialize`…）；批次請求有好幾個，沒有 body 的是空陣列。 */
  readonly rpcMethods: readonly string[];
  readonly authorization: string | undefined;
  /** `mcp-protocol-version` 標頭：握手之後協商到的版本（舊協議）或每個請求自帶的版本（新協議）。 */
  readonly protocolVersion: string | undefined;
  /** body 裡的 JSON-RPC 訊息原樣（批次請求有好幾則，沒有 body 的是空陣列）：封套 `_meta` 看這裡。 */
  readonly messages: readonly unknown[];
  /** `mcp-method` 標頭（新協議的請求才有）。 */
  readonly mcpMethod: string | undefined;
  /** `mcp-name` 標頭（新協議的 `tools/call`、`resources/read` 等才有）。 */
  readonly mcpName: string | undefined;
  readonly accept: string | undefined;
}

/** 一台跑著的 HTTP MCP server。 */
export interface HttpFixture {
  /** MCP 端點的網址。 */
  readonly url: string;
  /** 到目前為止收到的請求，依到達順序。 */
  readonly requests: RecordedRequest[];
  /** 目前還開著的 TCP 連線數（server 那一側算的）。keep-alive 的閒置連線也算，所以收線的判準不是它。 */
  openConnections(): number;
  /**
   * 目前**還沒結束的請求**數（server 那一側算的）：回應還沒收完的。一般的 `tools/call` 很快就結束；常駐的那條
   * ——舊協議的 `GET` 串流、新協議的 `subscriptions/listen`——只有 client 真的掛斷才會結束，所以「收線」量它。
   */
  activeRequests(): number;
  /**
   * 之後遇到這個 JSON-RPC 方法的請求一律回 500（`status` 改狀態碼）；`undefined` 取消。`echo` 為真，回應內文寫成 `Cannot <方法> <路徑與 query>`，
   * 像把請求行寫進錯誤頁的 server（網址裡的 query token 會跟著出來）；給函式就用它回的字串當內文；預設是固定的 `injected failure`。
   */
  failRpcMethod(
    method: string | undefined,
    echo?: boolean | ((request: { method: string; url: string }) => string),
    status?: number,
  ): void;
  close(): Promise<void>;
}

/** 起一台新協議（`2026-07-28`）的 server。 */
export function startModernHttp(): Promise<HttpFixture> {
  const handler = createMcpHandler(() => {
    const server = new McpServer(
      { name: 'nexus-modern-http', version: '0.0.0' },
      { capabilities: { tools: {} } },
    );
    registerModernTools(server);
    return server;
  });
  const handle = toNodeHandler(handler);
  return startHttpFixture(
    async (request, response, body) => {
      await handle(request as NodeIncomingMessageLike, response, body);
    },
    () => handler.close(),
  );
}

/**
 * 起一台新協議的 server，握手與 `tools/list` 照常，但每個 `tools/call` 回 JSON-RPC 錯誤，訊息由 `echo` 依該請求（可讀它帶的 `Authorization`）
 * 組出來：模擬把收到的憑證回顯在錯誤裡的 server。
 */
export function startModernHttpEchoingCallErrors(
  echo: (request: IncomingMessage) => string,
): Promise<HttpFixture> {
  const handler = createMcpHandler(() => {
    const server = new McpServer(
      { name: 'nexus-modern-http', version: '0.0.0' },
      { capabilities: { tools: {} } },
    );
    registerModernTools(server);
    return server;
  });
  const handle = toNodeHandler(handler);
  return startHttpFixture(
    async (request, response, body) => {
      const call = body as { method?: unknown; id?: unknown } | undefined;
      if (call?.method !== 'tools/call') {
        await handle(request as NodeIncomingMessageLike, response, body);
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: call.id ?? null,
          error: { code: -32000, message: echo(request) },
        }),
      );
    },
    () => handler.close(),
  );
}

/** 起一台舊協議（單包 SDK 1.x）的 server，無狀態。 */
export function startLegacyHttp(): Promise<HttpFixture> {
  return startHttpFixture(
    async (request, response, body) => {
      const server = new LegacyMcpServer({ name: 'nexus-legacy-http', version: '0.0.0' });
      registerFixtureTools(server);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      response.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    },
    () => Promise.resolve(),
  );
}

/**
 * 起一台只掛兩支量測工具的 server（#2699 的組合模式量測）：`blob { bytes }` 回一塊剛好 `bytes` 個 ASCII 字元的文字，`hang` 永遠不回。
 * 新舊協議各一種寫法，工具同名同行為；`hooks` 給量測看每個請求何時到、何時被中止。
 */
export function startMeasureHttp(
  protocol: 'modern' | 'legacy',
  hooks: FixtureHooks = {},
): Promise<HttpFixture> {
  const blob = ({ bytes }: { bytes: number }) => ({
    content: [{ type: 'text' as const, text: 'x'.repeat(bytes) }],
  });
  const hang = () => new Promise<never>(() => {});
  if (protocol === 'modern') {
    const handler = createMcpHandler(() => {
      const server = new McpServer(
        { name: 'nexus-measure-http', version: '0.0.0' },
        { capabilities: { tools: {} } },
      );
      server.registerTool(
        'blob',
        {
          description: '回指定位元組數的文字。',
          inputSchema: z.object({ bytes: z.number().int() }),
        },
        blob,
      );
      server.registerTool('hang', { description: '永遠不回。', inputSchema: z.object({}) }, hang);
      return server;
    });
    const handle = toNodeHandler(handler);
    return startHttpFixture(
      async (request, response, body) => {
        await handle(request as NodeIncomingMessageLike, response, body);
      },
      () => handler.close(),
      hooks,
    );
  }
  return startHttpFixture(
    async (request, response, body) => {
      const server = new LegacyMcpServer({ name: 'nexus-measure-http', version: '0.0.0' });
      server.registerTool(
        'blob',
        { description: '回指定位元組數的文字。', inputSchema: { bytes: z.number().int() } },
        blob,
      );
      server.registerTool('hang', { description: '永遠不回。', inputSchema: {} }, hang);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      response.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    },
    () => Promise.resolve(),
    hooks,
  );
}

/** 有 session 的舊協議 server。 */
export interface SessionHttpFixture extends HttpFixture {
  /** 丟掉所有 session（連同開著的串流），像 server 重啟過：之後帶舊 session id 的請求回 404。 */
  forgetSessions(): Promise<void>;
}

/** 起一台舊協議、**有 session** 的 server：帶著不認得的 session id 的請求回 404（規格要求）。 */
export async function startSessionHttp(): Promise<SessionHttpFixture> {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const forgetSessions = async (): Promise<void> => {
    const open = [...sessions.values()];
    sessions.clear();
    for (const transport of open) await transport.close();
  };
  const fixture = await startHttpFixture(async (request, response, body) => {
    const id = headerValue(request.headers['mcp-session-id']);
    let transport = id === undefined ? undefined : sessions.get(id);
    if (id !== undefined && transport === undefined) {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found' },
          id: null,
        }),
      );
      return;
    }
    if (transport === undefined) {
      const server = new LegacyMcpServer({ name: 'nexus-session-http', version: '0.0.0' });
      registerFixtureTools(server);
      server.registerResource('memo', MEMO_URI, { mimeType: 'text/plain' }, (uri) => ({
        contents: [{ uri: uri.href, text: MEMO_TEXT }],
      }));
      const created = new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (assigned) => {
          sessions.set(assigned, created);
        },
      });
      await server.connect(created);
      transport = created;
    }
    await transport.handleRequest(request, response, body);
  }, forgetSessions);
  return { ...fixture, forgetSessions };
}

/** 一個請求怎麼回：`body` 是已經讀完、解成 JSON 的請求內容。 */
export type Dispatch = (
  request: IncomingMessage,
  response: ServerResponse,
  body: unknown,
) => Promise<void>;

/** {@link startHttpFixture} 的觀察點（符合性測試的 server 靠它把記錄交出去）。 */
export interface FixtureHooks {
  /** 每個請求進 `dispatch` 之前。 */
  readonly onRequest?: (request: RecordedRequest) => void;
  /** 每個請求的回應連線關掉時；`finished` 為假表示回應還沒寫完就被關了（client 中止了那一則請求的串流）。 */
  readonly onClose?: (request: RecordedRequest, finished: boolean) => void;
}

/** 起一台記錄請求的 HTTP server，怎麼回由 `dispatch` 決定。 */
export async function startHttpFixture(
  dispatch: Dispatch,
  closeHandler: () => Promise<void>,
  hooks: FixtureHooks = {},
): Promise<HttpFixture> {
  const requests: RecordedRequest[] = [];
  const sockets = new Set<Socket>();
  let active = 0;
  let failing: string | undefined;
  let echoing: boolean | ((request: { method: string; url: string }) => string) = false;
  let failStatus = 500;

  const server: Server = createServer((request, response) => {
    void serve(request, response).catch((error: unknown) => {
      if (!response.headersSent) response.writeHead(500);
      response.end(String(error));
    });
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  async function serve(request: IncomingMessage, response: ServerResponse): Promise<void> {
    active += 1;
    const seen: { request?: RecordedRequest } = {};
    response.on('close', () => {
      active -= 1;
      if (seen.request !== undefined) hooks.onClose?.(seen.request, response.writableFinished);
    });
    const body = await readJson(request);
    const messages: unknown[] = body === undefined ? [] : Array.isArray(body) ? body : [body];
    const rpcMethods = messages.flatMap((message) =>
      typeof message === 'object' && message !== null && 'method' in message
        ? [String((message as { method: unknown }).method)]
        : [],
    );
    const current: RecordedRequest = {
      httpMethod: request.method ?? '',
      rpcMethods,
      authorization: request.headers.authorization,
      protocolVersion: headerValue(request.headers['mcp-protocol-version']),
      messages,
      mcpMethod: headerValue(request.headers['mcp-method']),
      mcpName: headerValue(request.headers['mcp-name']),
      accept: headerValue(request.headers.accept),
    };
    seen.request = current;
    requests.push(current);
    hooks.onRequest?.(current);
    if (failing !== undefined && rpcMethods.includes(failing)) {
      response.writeHead(failStatus, { 'content-type': 'text/plain' });
      response.end(
        typeof echoing === 'function'
          ? echoing({ method: request.method ?? '', url: request.url ?? '' })
          : echoing
            ? `Cannot ${request.method ?? ''} ${request.url ?? ''}`
            : 'injected failure',
      );
      return;
    }
    await dispatch(request, response, body);
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${String(port)}/mcp`,
    requests,
    openConnections: () => sockets.size,
    activeRequests: () => active,
    failRpcMethod: (method, echo = false, status = 500) => {
      failing = method;
      echoing = echo;
      failStatus = status;
    },
    close: async () => {
      await closeHandler();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** 讀完整個 body 並當 JSON 解；沒有 body（GET、DELETE）回 `undefined`。 */
async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
  const text = Buffer.concat(chunks).toString('utf8');
  return text === '' ? undefined : (JSON.parse(text) as unknown);
}
