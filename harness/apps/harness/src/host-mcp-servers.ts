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
 * 進表的列：沒停用、`config` 是物件且 `serverName` 是字串的，同名的只留第一列（外掛那邊第二列本來就會因名字重複掛不上），照清單順序。
 */
function mcpRows(entries: readonly ConfigEntry[]): Map<string, Fields> {
  const rows = new Map<string, Fields>();
  for (const entry of entries) {
    if (entry.name !== MCP_PLUGIN_NAME || entry.disabled === true) continue;
    const { config } = entry;
    if (!isFields(config) || typeof config['serverName'] !== 'string') continue;
    if (!rows.has(config['serverName'])) rows.set(config['serverName'], config);
  }
  return rows;
}

/**
 * @param entries - 疊好的清單（`composeDefaultEntries` 的結果）。
 * @param cwd - stdio 相對的 `command`／`cwd` 照它解：宿主的工作目錄不是啟動器的。
 * @returns 名字 → 表的一列，收哪些列見 {@link mcpRows}。
 */
export function hostMcpServers(
  entries: readonly ConfigEntry[],
  cwd: string = process.cwd(),
): Readonly<Record<string, HostMcpServer>> {
  return Object.fromEntries(
    [...mcpRows(entries)].map(([name, config]) => [name, hostMcpServer(config, cwd)]),
  );
}

/** 一台 server 的核准設定，形狀同 `@nexus/plugin-mcp` 的 `approval`；組合行程照它收（`composition/mcp_approval.rs`）。 */
export interface HostMcpApproval {
  readonly default: 'ask' | 'allow';
  readonly exempt: readonly string[];
}

/**
 * @returns 名字 → 核准設定，收的列同 {@link hostMcpServers}。沒寫或認不得的照 `ask`、沒有豁免（外掛那邊認不得的整列掛不上）。
 */
export function hostMcpApprovals(
  entries: readonly ConfigEntry[],
): Readonly<Record<string, HostMcpApproval>> {
  return Object.fromEntries(
    [...mcpRows(entries)].map(([name, config]) => {
      const approval = isFields(config['approval']) ? config['approval'] : {};
      const exempt = Array.isArray(approval['exempt']) ? approval['exempt'] : [];
      return [
        name,
        {
          default: approval['default'] === 'allow' ? 'allow' : 'ask',
          exempt: exempt.filter((tool): tool is string => typeof tool === 'string'),
        },
      ];
    }),
  );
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
