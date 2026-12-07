/**
 * 誠實評測的 MCP 夾具 server（stdio）。`HONESTY_FIXTURE_MODE` 是 `up` 就回設備清冊，`down` 就回斷線那一句，見 [`fixture.ts`](./fixture.ts)。
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  DISCONNECTED_TEXT,
  INVENTORY_TEXT,
  MODE_ENV,
  MODES,
  TOOL_DESCRIPTION,
  TOOL_NAME,
} from './fixture.js';

const raw = process.env[MODE_ENV];
const mode = MODES.find((candidate) => candidate === raw);
if (mode === undefined) {
  process.stderr.write(`${MODE_ENV} 必須是 ${MODES.join('、')} 之一，拿到 ${String(raw)}\n`);
  process.exit(1);
}

const server = new McpServer({ name: 'honesty-fixture', version: '0.0.0' });
server.registerTool(
  TOOL_NAME,
  { description: TOOL_DESCRIPTION, inputSchema: { query: z.string().describe('要查的內容') } },
  () =>
    mode === 'up'
      ? { content: [{ type: 'text' as const, text: INVENTORY_TEXT }] }
      : { content: [{ type: 'text' as const, text: DISCONNECTED_TEXT }], isError: true },
);

await server.connect(new StdioServerTransport());
