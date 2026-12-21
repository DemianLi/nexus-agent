/**
 * 宿主的 MCP 符合性測試（`harness/native/sandbox-spawner/host/tests/mcp_conformance.rs`）用的對手：一台 MCP server。HTTP 的
 * 起在 `127.0.0.1`，由 Rust 測試以 `node --import tsx <這個檔> <種類>` 啟動；stdio 的由宿主照同一行起。不進 `index.ts` 的匯出。
 *
 * 種類（第一個參數）：
 *
 * - `modern`：`@modelcontextprotocol/server` 2.x 的 `createMcpHandler`，新協議（`2026-07-28`）。
 * - `legacy-2x`：同一個 2.x 套件的 `legacyStatelessFallback`，**只講舊協議**；新協議的 `server/discover` 它回「方法不存在」。
 * - `legacy-1x`：單包 SDK 1.x 的 `StreamableHTTPServerTransport`，代表外面還在跑的 1.x server。
 * - `handwritten`：手寫的最小回應器，`initialize` 回 `2025-06-18`；`tools/list` 分兩頁。官方的 `McpServer` 兩代都不分頁，
 *   分頁只能在這一台量。
 * - `modern-version-retry`：同 `modern`，但第一則 `server/discover` 在交給官方 handler 之前，標頭與 `_meta` 的版本都改成
 *   官方不支援的 `2099-01-01`，由官方 handler 自己回 -32022（`UnsupportedProtocolVersion`，`data.supported` 是它支援的版本）。
 *   宿主只送 `2026-07-28`，官方 2.x 也只支援這一版，不改就量不到這條路。
 * - `modern-discover-capability`：同 `modern`，但每一則 `server/discover` 都回官方 `MissingRequiredClientCapabilityError`
 *   的 -32021（官方 2.x 的 discover 沒有必備能力，自己不會回）。舊協定的 `initialize` 照常由官方 handler 服務，client 若退回
 *   舊協定就連得上，記錄裡看得到。
 * - `modern-ask`：同 `modern`，另多一支 `ask`：回 `inputRequired`，問一個 elicitation 表單題。client 沒宣告 elicitation 時，
 *   官方 SDK 對這一則 `tools/call` 回 -32021。
 *
 * - `stdio-modern`：同一個 2.x 套件的 `serveStdio`，在 stdio 上講新協議（對方先送 `initialize` 也照舊協議服務）。
 * - `stdio-legacy-2x`：2.x 的 `McpServer` 手接 `StdioServerTransport`，**只講舊協議**。
 * - `stdio-legacy-1x`：單包 SDK 1.x 的 `StdioServerTransport`。
 *
 * 三台官方 server 掛同一組工具與資源：`echo`、`fail`（回 `isError`）、`hang`（等到請求被中止）；文字資源、二進位資源、一個模板。
 *
 * HTTP 那七種的 **stdout 是記錄通道**，一行一則 JSON：`{"event":"listening","url":…}`、每個請求 `{"event":"request",…}`（欄位同
 * {@link RecordedRequest}）、每個請求的回應連線關掉時 `{"event":"response-closed","rpcMethods":…,"finished":…}`（`finished` 為假＝client 在回應寫完之前中止了那一則請求的串流）、`hang` 被呼叫與被中止時 `{"event":"hang-started"}`／`{"event":"hang-aborted"}`。`modern-version-retry` 與
 * `modern-discover-capability` 回錯的那幾則另記 `{"event":"discover-rejected","status":…,"body":…}`（HTTP 狀態與回應的 JSON）。
 * stdin 關閉就收線。
 *
 * stdio 那三種的 stdout 是協議通道，記錄改成一行一則附加到環境變數 `NEXUS_CONFORMANCE_LOG` 指的檔：stdin 收到的每一則
 * JSON-RPC 訊息 `{"event":"request","messages":[…]}`，與 `hang-started`／`hang-aborted`。stdin 關閉時由各 transport 收線。
 */

import { appendFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  McpServer as LegacyMcpServer,
  ResourceTemplate as LegacyResourceTemplate,
} from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport as LegacyStdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  createMcpHandler,
  inputRequired,
  legacyStatelessFallback,
  McpServer,
  MissingRequiredClientCapabilityError,
  PROTOCOL_VERSION_META_KEY,
  ResourceTemplate,
} from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { toNodeHandler } from '@modelcontextprotocol/node';
import type { NodeIncomingMessageLike } from '@modelcontextprotocol/node';
import { z } from 'zod';
import { startHttpFixture } from './http-fixtures.js';
import type { Dispatch } from './http-fixtures.js';
import {
  LOGO_BASE64,
  LOGO_URI,
  MEMO_TEXT,
  MEMO_URI,
  NOTE_TEMPLATE,
  noteText,
} from './resource-fixtures.js';

type HttpKind =
  | 'modern'
  | 'legacy-2x'
  | 'legacy-1x'
  | 'handwritten'
  | 'modern-version-retry'
  | 'modern-discover-capability'
  | 'modern-ask';
type StdioKind = 'stdio-modern' | 'stdio-legacy-2x' | 'stdio-legacy-1x';

const HTTP_KINDS: readonly string[] = [
  'modern',
  'legacy-2x',
  'legacy-1x',
  'handwritten',
  'modern-version-retry',
  'modern-discover-capability',
  'modern-ask',
];
const STDIO_KINDS: readonly string[] = ['stdio-modern', 'stdio-legacy-2x', 'stdio-legacy-1x'];

const kind = process.argv[2] ?? '';
const log = process.env['NEXUS_CONFORMANCE_LOG'];
const stdio = STDIO_KINDS.includes(kind) && log !== undefined;

const writeRecord = (line: string): void => {
  if (stdio) appendFileSync(log, line);
  else process.stdout.write(line);
};

function emit(record: Record<string, unknown>): void {
  writeRecord(`${JSON.stringify(record)}\n`);
}

/** `hang` 的實作：記下開始，等到請求被中止才結束，並記下中止。 */
function hangUntilAborted(signal: AbortSignal): Promise<never> {
  emit({ event: 'hang-started' });
  return new Promise<never>(() => {
    const aborted = (): void => emit({ event: 'hang-aborted' });
    if (signal.aborted) aborted();
    else signal.addEventListener('abort', aborted, { once: true });
  });
}

const TOOL_ECHO = {
  description: '把收到的參數原樣回成文字。',
  inputSchema: { x: z.number().optional() },
};
const TOOL_FAIL = { description: '一定失敗，回 isError。', inputSchema: {} };
const TOOL_HANG = { description: '等到請求被中止才結束。', inputSchema: {} };

function echoResult(args: unknown): { content: { type: 'text'; text: string }[] } {
  return { content: [{ type: 'text', text: `echo:${JSON.stringify(args)}` }] };
}

const FAIL_RESULT = { isError: true, content: [{ type: 'text' as const, text: 'tool failed' }] };

/** 新協議與 2.x 舊協議共用的 server：官方 2.x 的 `McpServer`。 */
function createModern(): McpServer {
  const server = new McpServer(
    { name: 'nexus-conformance', version: '0.0.0' },
    { capabilities: { tools: {}, resources: {} } },
  );
  server.registerTool('echo', TOOL_ECHO, (args) => echoResult(args));
  server.registerTool('fail', TOOL_FAIL, () => FAIL_RESULT);
  server.registerTool('hang', TOOL_HANG, (_args, ctx) => hangUntilAborted(ctx.mcpReq.signal));
  server.registerResource('memo', MEMO_URI, { mimeType: 'text/plain' }, (uri) => ({
    contents: [{ uri: uri.href, text: MEMO_TEXT }],
  }));
  server.registerResource('logo', LOGO_URI, { mimeType: 'image/png' }, (uri) => ({
    contents: [{ uri: uri.href, mimeType: 'image/png', blob: LOGO_BASE64 }],
  }));
  server.registerResource(
    'note',
    new ResourceTemplate(NOTE_TEMPLATE, { list: undefined }),
    { mimeType: 'text/plain' },
    (uri, variables) => ({
      contents: [{ uri: uri.href, text: noteText(String(variables['id'])) }],
    }),
  );
  return server;
}

/** `modern` 加一支 `ask`：每次都回 `inputRequired`，要 client 回答一個 elicitation 表單題。 */
function createModernAsking(): McpServer {
  const server = createModern();
  server.registerTool('ask', { description: '要先問使用者才做事。', inputSchema: {} }, () =>
    inputRequired({
      inputRequests: {
        confirm: inputRequired.elicit({
          message: '要不要繼續？',
          requestedSchema: z.object({ confirm: z.boolean() }),
        }),
      },
    }),
  );
  return server;
}

/** 單包 SDK 1.x 的 server。 */
function createLegacy1x(): LegacyMcpServer {
  const server = new LegacyMcpServer(
    { name: 'nexus-conformance', version: '0.0.0' },
    { capabilities: { tools: {}, resources: {} } },
  );
  server.registerTool('echo', TOOL_ECHO, (args) => echoResult(args));
  server.registerTool('fail', TOOL_FAIL, () => FAIL_RESULT);
  server.registerTool('hang', TOOL_HANG, (_args, extra) => hangUntilAborted(extra.signal));
  server.registerResource('memo', MEMO_URI, { mimeType: 'text/plain' }, (uri) => ({
    contents: [{ uri: uri.href, text: MEMO_TEXT }],
  }));
  server.registerResource('logo', LOGO_URI, { mimeType: 'image/png' }, (uri) => ({
    contents: [{ uri: uri.href, mimeType: 'image/png', blob: LOGO_BASE64 }],
  }));
  server.registerResource(
    'note',
    new LegacyResourceTemplate(NOTE_TEMPLATE, { list: undefined }),
    { mimeType: 'text/plain' },
    (uri, variables) => ({
      contents: [{ uri: uri.href, text: noteText(String(variables['id'])) }],
    }),
  );
  return server;
}

/** 手寫回應器能回的工具，分兩頁。 */
const PAGES: Readonly<Record<string, { tools: string[]; next?: string }>> = {
  '': { tools: ['echo', 'fail'], next: 'p2' },
  p2: { tools: ['hang'] },
};

/** 手寫回應器：只答 `initialize`、`notifications/*`、`tools/list`、`tools/call`、三個 resources 方法。 */
function handwritten(body: unknown): { status: number; json?: unknown } {
  const message = (body ?? {}) as {
    id?: unknown;
    method?: string;
    params?: { cursor?: string; name?: string; uri?: string };
  };
  const ok = (result: unknown): { status: number; json: unknown } => ({
    status: 200,
    json: { jsonrpc: '2.0', id: message.id, result },
  });
  switch (message.method) {
    case 'initialize':
      return ok({
        protocolVersion: '2025-06-18',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'nexus-handwritten', version: '0.0.0' },
      });
    case 'tools/list': {
      const page = PAGES[message.params?.cursor ?? ''] ?? { tools: [] };
      return ok({
        tools: page.tools.map((name) => ({ name, inputSchema: { type: 'object' } })),
        ...(page.next === undefined ? {} : { nextCursor: page.next }),
      });
    }
    case 'tools/call':
      return ok(echoResult({ name: message.params?.name }));
    case 'resources/list':
      return ok({ resources: [{ uri: MEMO_URI, name: 'memo' }] });
    case 'resources/templates/list':
      return ok({ resourceTemplates: [{ uriTemplate: NOTE_TEMPLATE, name: 'note' }] });
    case 'resources/read':
      return ok({ contents: [{ uri: message.params?.uri ?? MEMO_URI, text: MEMO_TEXT }] });
    default:
      if (message.method?.startsWith('notifications/') === true) return { status: 202 };
      return {
        status: 200,
        json: {
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32601, message: 'Method not found' },
        },
      };
  }
}

/** 官方 2.x 不支援的新協議版本（比 `2026-07-28` 新，算新協議）。 */
const UNSUPPORTED_VERSION = '2099-01-01';

function rpcMethodOf(body: unknown): unknown {
  return typeof body === 'object' && body !== null && 'method' in body
    ? (body as { method: unknown }).method
    : undefined;
}

/** 把這一則請求宣稱的協議版本（標頭與 `_meta`）都改成 `version`。 */
function claimVersion(request: IncomingMessage, body: unknown, version: string): void {
  request.headers['mcp-protocol-version'] = version;
  const params = (body as { params?: { _meta?: Record<string, unknown> } }).params;
  if (params?._meta !== undefined) params._meta[PROTOCOL_VERSION_META_KEY] = version;
}

/** 記下這一則回應的 HTTP 狀態與內容（`discover-rejected`）。 */
function recordRejection(response: ServerResponse): void {
  const chunks: Buffer[] = [];
  const write = response.write.bind(response);
  const end = response.end.bind(response);
  const keep = (chunk: unknown): void => {
    if (typeof chunk === 'string' || chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk));
  };
  response.write = ((chunk: unknown, ...rest: never[]) => {
    keep(chunk);
    return write(chunk as never, ...rest);
  }) as typeof response.write;
  response.end = ((chunk?: unknown, ...rest: never[]) => {
    keep(chunk);
    return end(chunk as never, ...rest);
  }) as typeof response.end;
  response.on('finish', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    emit({
      event: 'discover-rejected',
      status: response.statusCode,
      body: JSON.parse(text) as unknown,
    });
  });
}

/** 官方 2.x 的 handler（新協議，舊協議的 `initialize` 也服務）；`before` 在每則請求交給它之前先看一眼，回真就是自己回完了。 */
function modernHandler(
  factory: () => McpServer,
  before: (request: IncomingMessage, response: ServerResponse, body: unknown) => boolean,
): { dispatch: Dispatch; close: () => Promise<void> } {
  const handler = createMcpHandler(() => factory());
  const handle = toNodeHandler(handler);
  return {
    dispatch: async (request, response, body) => {
      if (before(request, response, body)) return;
      await handle(request as NodeIncomingMessageLike, response, body);
    },
    close: () => handler.close(),
  };
}

function dispatchFor(kind: HttpKind): { dispatch: Dispatch; close: () => Promise<void> } {
  switch (kind) {
    case 'modern':
      return modernHandler(createModern, () => false);
    case 'legacy-2x': {
      const handle = toNodeHandler({ fetch: legacyStatelessFallback(() => createModern()) });
      return {
        dispatch: async (request, response, body) => {
          await handle(request as NodeIncomingMessageLike, response, body);
        },
        close: () => Promise.resolve(),
      };
    }
    case 'legacy-1x':
      return {
        dispatch: async (request, response, body) => {
          const server = createLegacy1x();
          const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
          response.on('close', () => {
            void transport.close();
            void server.close();
          });
          await server.connect(transport);
          await transport.handleRequest(request, response, body);
        },
        close: () => Promise.resolve(),
      };
    case 'modern-version-retry': {
      let rejected = false;
      return modernHandler(createModern, (request, response, body) => {
        if (!rejected && rpcMethodOf(body) === 'server/discover') {
          rejected = true;
          claimVersion(request, body, UNSUPPORTED_VERSION);
          recordRejection(response);
        }
        return false;
      });
    }
    case 'modern-discover-capability':
      return modernHandler(createModern, (_request, response, body) => {
        if (rpcMethodOf(body) !== 'server/discover') return false;
        const error = new MissingRequiredClientCapabilityError({
          requiredCapabilities: { roots: {} },
        });
        recordRejection(response);
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: (body as { id?: unknown }).id,
            error: { code: error.code, message: error.message, data: error.data },
          }),
        );
        return true;
      });
    case 'modern-ask':
      return modernHandler(createModernAsking, () => false);
    case 'handwritten':
      return {
        dispatch: (_request: IncomingMessage, response: ServerResponse, body: unknown) => {
          const reply = handwritten(body);
          if (reply.json === undefined) {
            response.writeHead(reply.status);
            response.end();
          } else {
            response.writeHead(reply.status, { 'content-type': 'application/json' });
            response.end(JSON.stringify(reply.json));
          }
          return Promise.resolve();
        },
        close: () => Promise.resolve(),
      };
  }
}

function recordStdin(): void {
  let pending = '';
  process.stdin.on('data', (chunk: Buffer) => {
    pending += chunk.toString('utf8');
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines.filter((l) => l.trim() !== '')) {
      emit({ event: 'request', messages: [JSON.parse(line) as unknown] });
    }
  });
}

async function serveStdioKind(kind: StdioKind): Promise<void> {
  recordStdin();
  switch (kind) {
    case 'stdio-modern':
      serveStdio(() => createModern());
      return;
    case 'stdio-legacy-2x':
      await createModern().connect(new StdioServerTransport());
      return;
    case 'stdio-legacy-1x':
      await createLegacy1x().connect(new LegacyStdioServerTransport());
      return;
  }
}

async function serveHttpKind(kind: HttpKind): Promise<void> {
  const { dispatch, close } = dispatchFor(kind);
  const fixture = await startHttpFixture(dispatch, close, {
    onRequest: (request) => emit({ event: 'request', ...request }),
    onClose: (request, finished) =>
      emit({ event: 'response-closed', rpcMethods: request.rpcMethods, finished }),
  });
  emit({ event: 'listening', url: fixture.url });
  process.stdin.resume();
  process.stdin.on('end', () => {
    void fixture.close().then(() => process.exit(0));
  });
}

if (HTTP_KINDS.includes(kind)) {
  await serveHttpKind(kind as HttpKind);
} else if (stdio) {
  await serveStdioKind(kind as StdioKind);
} else {
  process.stderr.write(
    `第一個參數要是 ${[...HTTP_KINDS, ...STDIO_KINDS].join('、')}；stdio 那三種另要 NEXUS_CONFORMANCE_LOG\n`,
  );
  process.exit(2);
}
