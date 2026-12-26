/**
 * 測試用的 stdio MCP server（新協定 `2026-07-28`）：`keep_asking` 每次都回 `input_required`，收到 `decline` 也照問，
 * 用來量 client 這一側的反問輪數上限。給了 `rounds` 就問滿那麼多輪、下一輪給結果。
 *
 * 問到第幾輪記在 `requestState`，不記在行程裡：`langgraph` 恢復時從第一輪重送。
 * `ENDLESS_ASK_CALLS_FILE` 指的檔，每收到一次這顆工具的 `tools/call` 附加一行。
 * 由測試以 `node --import tsx <這個檔>` 啟動；不進 `index.ts` 的匯出。
 */

import { appendFileSync } from 'node:fs';
import { inputRequired, McpServer } from '@modelcontextprotocol/server';
import type { CallToolResult, InputRequiredResult } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

function createServer(): McpServer {
  const server = new McpServer({ name: 'nexus-endless-ask-fixture', version: '0.0.0' });
  server.registerTool(
    'keep_asking',
    {
      description: '一直反問。',
      inputSchema: z.object({ mode: z.enum(['form', 'url']), rounds: z.number().optional() }),
    },
    ({ mode, rounds }, ctx): CallToolResult | InputRequiredResult => {
      const file = process.env['ENDLESS_ASK_CALLS_FILE'];
      if (file !== undefined) appendFileSync(file, 'call\n');
      const asked = Number(ctx.mcpReq.requestState() ?? 0);
      if (rounds !== undefined && asked >= rounds) {
        return { content: [{ type: 'text', text: `問完 ${String(asked)} 輪` }] };
      }
      const step =
        mode === 'url'
          ? inputRequired.elicitUrl({ message: '請授權', url: 'https://example.test/authorize' })
          : inputRequired.elicit({
              message: '下一步？',
              requestedSchema: z.object({ ok: z.boolean() }),
            });
      return inputRequired({ inputRequests: { step }, requestState: String(asked + 1) });
    },
  );
  return server;
}

serveStdio(createServer);
