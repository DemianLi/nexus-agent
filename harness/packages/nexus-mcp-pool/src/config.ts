/**
 * 連線層讀的那幾格設定。整份列設定的 schema 與預設在 `@nexus/plugin-mcp`（`mcpConfigSchema`），它的 `McpConfig` 要放得進
 * {@link McpServerConfig}；這個套件不相依插件。
 *
 * @module
 */

import type { z } from 'zod';
import type { envValueSchema, headerValueSchema } from './credentials.js';
import type { ReconnectPolicy } from './supervisor.js';

/** 以子行程方式啟動的 MCP server。 */
export interface McpStdioTarget {
  readonly transport: 'stdio';
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, z.infer<typeof envValueSchema>>> | undefined;
  readonly cwd?: string | undefined;
}

/** 走 Streamable HTTP 的 MCP server。 */
export interface McpHttpTarget {
  readonly transport: 'http';
  readonly url: string;
  readonly headers?: Readonly<Record<string, z.infer<typeof headerValueSchema>>> | undefined;
}

/** 一台 server 的連線設定。各格的意義見 `@nexus/plugin-mcp` 的 `mcpConfigSchema`。 */
export interface McpServerConfig {
  readonly serverName: string;
  readonly connection: McpStdioTarget | McpHttpTarget;
  readonly toolCallTimeoutMs: number;
  readonly livenessTimeoutMs: number;
  readonly failOnStartupError: boolean;
  readonly maxInstructionBytes: number;
  readonly reconnect: ReconnectPolicy;
  /** 核准宣告是插件的事：連線層只在池鍵裡把它拿掉。 */
  readonly approval?: unknown;
}
