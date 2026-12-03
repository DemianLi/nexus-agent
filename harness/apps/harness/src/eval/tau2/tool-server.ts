/**
 * τ² 的領域工具以 MCP 進 nexus：行程內一台只聽 `127.0.0.1` 的 HTTP MCP server。
 *
 * 它自己不執行任何工具。每個 `tools/call` 排進 {@link ToolGate}，由單題迴圈一次取一個交給 τ² 的環境執行，
 * 結果原樣回給還在等的呼叫。
 */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

import type { DriverTool } from './protocol.js';

export interface ToolOutcome {
  readonly content: string;
  readonly isError: boolean;
}

export interface PendingToolCall {
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  resolve(outcome: ToolOutcome): void;
}

/** 模型發出的領域工具呼叫在這裡排隊，一次處理一個。 */
export class ToolGate {
  private readonly queue: PendingToolCall[] = [];
  private waiting: ((call: PendingToolCall) => void) | undefined;
  private closed = false;

  call(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
    if (this.closed) return Promise.resolve(CLOSED);
    return new Promise((resolve) => {
      const pending = { name, arguments: args, resolve };
      const take = this.waiting;
      this.waiting = undefined;
      if (take === undefined) this.queue.push(pending);
      else take(pending);
    });
  }

  next(): Promise<PendingToolCall> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise((resolve) => {
      this.waiting = resolve;
    });
  }

  /** 這一題結束了：排著的與之後來的呼叫都回「結束了」，不讓模型那一輪掛住。 */
  close(): void {
    this.closed = true;
    this.waiting = undefined;
    for (const pending of this.queue.splice(0)) pending.resolve(CLOSED);
  }
}

const CLOSED: ToolOutcome = { content: 'The conversation has ended.', isError: true };

export interface ToolServer {
  readonly url: string;
  close(): Promise<void>;
}

export async function startToolServer(
  tools: readonly DriverTool[],
  gate: () => ToolGate,
): Promise<ToolServer> {
  const http = createServer((request, response) => {
    const server = new Server(
      { name: 'tau2-airline', version: '0.0.0' },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: { type: 'object' as const, ...tool.parameters },
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const outcome = await gate().call(params.name, params.arguments ?? {});
      return { content: [{ type: 'text', text: outcome.content }], isError: outcome.isError };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on('close', () => {
      void transport.close();
      void server.close();
    });
    server
      .connect(transport as Parameters<Server['connect']>[0])
      .then(() => transport.handleRequest(request, response))
      .catch((error: unknown) => {
        console.error('tau2 tool server:', error);
        if (!response.headersSent) response.writeHead(500).end();
      });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}
