import type { McpServerConfig } from './config.js';
import { reconnectSchema } from './supervisor.js';
import type { ReconnectPolicy } from './supervisor.js';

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
