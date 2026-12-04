/**
 * 測試用：照列設定的出廠預設補齊 {@link McpServerConfig}。這個套件不相依 `@nexus/plugin-mcp`，拿不到它的 `mcpConfigSchema`。
 *
 * @module
 */

import type { McpServerConfig } from './config.js';
import { reconnectSchema } from './supervisor.js';
import type { ReconnectPolicy } from './supervisor.js';

/** {@link serverConfig} 收的東西：沒寫的格子照預設。 */
export type ServerConfigInput = Pick<McpServerConfig, 'serverName' | 'connection'> &
  Partial<Omit<McpServerConfig, 'serverName' | 'connection' | 'reconnect'>> & {
    readonly reconnect?: Partial<ReconnectPolicy>;
  };

export function serverConfig(input: ServerConfigInput): McpServerConfig {
  return {
    toolCallTimeoutMs: 60_000,
    livenessTimeoutMs: 15_000,
    failOnStartupError: false,
    maxInstructionBytes: 32_768,
    ...input,
    reconnect: reconnectSchema.parse(input.reconnect ?? {}),
  };
}
