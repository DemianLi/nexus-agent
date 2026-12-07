/**
 * 組合模式下宿主 `mcp` 那一列的 `servers` 表（#2699）：組合行程只送名字（`mcp_open{name}`），網址、command 與憑證由宿主照這張表自己讀
 * （`docs/host-mcp.md`〈插件與服務〉）。
 *
 * - **表從哪來**：serve 啟動時讀的同一組疊層（出貨清單、serve 專屬清單、變更紀錄、`--patch`），取每一列沒停用的 `@nexus/plugin-mcp`，
 *   設定照外掛自己的 `mcpConfigSchema` 驗；驗不過的列不進表（那一列在 thread 組裝時照舊由外掛報錯）。
 * - **範本**：跟 `mcpHostRow` 交給宿主的成品同一個形狀，只差憑證：`headers`／`env` 裡寫成 `{ credential, prefix? }` 的值原樣留著，
 *   由宿主在 `open` 當下從受管憑證檔代入。stdio 的 `command` 照 `PATH` 找成絕對路徑（宿主不查 `PATH`），同 `mcpHostRow`。
 * - **包裝**：宣告了 `sandbox` 的 stdio 標 `wrap: "sandbox"`；其餘 stdio 在 per-thread 下由守衛包裝（`assembly-root.ts` 一律掛 guard），標
 *   `wrap: "guard"`。宿主還不會包，標了的列在宿主是不能用、`open` 回錯（demian 2026-12-08 核可，#2699 留言 7490768845）；http 不包。
 *
 * @module
 */

import { resolve } from 'node:path';

import { mcpConfigSchema, type McpConfig } from '@nexus/plugin-mcp';

import { resolveOnPath } from './mcp-host-row-service.js';
import type { ConfigEntry } from './plugin-config.js';

/** 清單上 MCP 那一列的模組名。 */
const MCP_PLUGIN_NAME = '@nexus/plugin-mcp';

/** 表的一列：宿主 `servers` 收的形狀。 */
export interface HostMcpServer {
  readonly server: Readonly<Record<string, unknown>>;
  readonly wrap?: 'sandbox' | 'guard';
}

/**
 * @param entries - 疊好的清單（`composeDefaultEntries` 的結果）。
 * @returns 每一列沒停用、設定驗得過的 MCP 設定，照清單順序。
 */
export function mcpServerConfigs(entries: readonly ConfigEntry[]): readonly McpConfig[] {
  const configs: McpConfig[] = [];
  for (const entry of entries) {
    if (entry.name !== MCP_PLUGIN_NAME || entry.disabled === true) continue;
    const parsed = mcpConfigSchema.safeParse(entry.config ?? {});
    if (parsed.success) configs.push(parsed.data);
  }
  return configs;
}

/**
 * @param configs - {@link mcpServerConfigs} 的結果。
 * @param cwd - stdio 相對的 `command`／`cwd` 照它解：宿主的工作目錄不是啟動器的。
 * @returns 名字 → 表的一列。同名的列只留第一列（外掛那邊第二列本來就會因名字重複掛不上）。
 */
export function hostMcpServers(
  configs: readonly McpConfig[],
  cwd: string = process.cwd(),
): Readonly<Record<string, HostMcpServer>> {
  const table: Record<string, HostMcpServer> = {};
  for (const config of configs) {
    if (Object.hasOwn(table, config.serverName)) continue;
    table[config.serverName] = hostMcpServer(config, cwd);
  }
  return table;
}

function hostMcpServer(config: McpConfig, cwd: string): HostMcpServer {
  const common = {
    serverName: config.serverName,
    toolCallTimeoutMs: config.toolCallTimeoutMs,
    livenessTimeoutMs: config.livenessTimeoutMs,
    failOnStartupError: config.failOnStartupError,
    maxInstructionBytes: config.maxInstructionBytes,
    reconnect: config.reconnect,
    elicitation: config.elicitation,
  };
  const { connection } = config;
  if (connection.transport === 'http') {
    return {
      server: {
        ...common,
        connection: { transport: 'http', url: connection.url, headers: connection.headers ?? {} },
      },
    };
  }
  const env = connection.env ?? {};
  const path = env['PATH'];
  const childCwd = connection.cwd === undefined ? cwd : resolve(cwd, connection.cwd);
  return {
    server: {
      ...common,
      connection: {
        transport: 'stdio',
        command: resolveOnPath(
          connection.command,
          typeof path === 'string' ? path : undefined,
          childCwd,
        ),
        args: connection.args ?? [],
        ...(connection.cwd !== undefined && { cwd: childCwd }),
        env,
      },
    },
    wrap: connection.sandbox === undefined ? 'guard' : 'sandbox',
  };
}
