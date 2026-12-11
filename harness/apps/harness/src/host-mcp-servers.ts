import { resolve } from 'node:path';

import { resolveOnPath } from './mcp-host-row-service.js';
import type { ConfigEntry } from './plugin-config.js';

const MCP_PLUGIN_NAME = '@nexus/plugin-mcp';

/** 表的一列：宿主 `servers` 收的形狀。 */
export interface HostMcpServer {
  readonly server: Readonly<Record<string, unknown>>;
  readonly wrap?: 'sandbox' | 'guard';
  /** `wrap: 'sandbox'` 才有：設定裡宣告的 `sandbox` 原樣，形狀由宿主驗。 */
  readonly sandbox?: unknown;
}

type Fields = Readonly<Record<string, unknown>>;

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * @param entries - 疊好的清單（`composeDefaultEntries` 的結果）。
 * @param cwd - stdio 相對的 `command`／`cwd` 照它解：宿主的工作目錄不是啟動器的。
 * @returns 名字 → 表的一列，照清單順序。沒停用、`config` 是物件且 `serverName` 是字串的才進表；同名的只留第一列（外掛那邊第二列本來就會
 *   因名字重複掛不上）。
 */
export function hostMcpServers(
  entries: readonly ConfigEntry[],
  cwd: string = process.cwd(),
): Readonly<Record<string, HostMcpServer>> {
  const table: Record<string, HostMcpServer> = {};
  for (const entry of entries) {
    if (entry.name !== MCP_PLUGIN_NAME || entry.disabled === true) continue;
    const { config } = entry;
    if (!isFields(config) || typeof config['serverName'] !== 'string') continue;
    if (Object.hasOwn(table, config['serverName'])) continue;
    table[config['serverName']] = hostMcpServer(config, cwd);
  }
  return table;
}

function hostMcpServer(config: Fields, cwd: string): HostMcpServer {
  const { approval: _approval, connection, ...rest } = config;
  if (!isFields(connection) || connection['transport'] !== 'stdio') {
    return { server: { ...rest, ...(connection !== undefined && { connection }) } };
  }
  const { sandbox, command, cwd: declaredCwd, ...stdio } = connection;
  const childCwd = typeof declaredCwd === 'string' ? resolve(cwd, declaredCwd) : cwd;
  const env = isFields(stdio['env']) ? stdio['env'] : {};
  const path = env['PATH'];
  return {
    server: {
      ...rest,
      connection: {
        ...stdio,
        ...(stdio['env'] === undefined && { env: {} }),
        command:
          typeof command === 'string'
            ? resolveOnPath(command, typeof path === 'string' ? path : undefined, childCwd)
            : command,
        ...(declaredCwd !== undefined && {
          cwd: typeof declaredCwd === 'string' ? childCwd : declaredCwd,
        }),
      },
    },
    ...(sandbox === undefined ? { wrap: 'guard' } : { wrap: 'sandbox', sandbox }),
  };
}
