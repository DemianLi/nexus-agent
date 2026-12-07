/**
 * 組合模式下宿主 `mcp` 那一列的 `servers` 表（#2699）：組合行程只送名字（`mcp_open{name}`），網址、command 與憑證由宿主照這張表自己讀
 * （`docs/host-mcp.md`〈插件與服務〉）。
 *
 * - **表從哪來**：serve 啟動時讀的同一組疊層（出貨清單、serve 專屬清單、變更紀錄、`--patch`），取每一列沒停用的 `@nexus/plugin-mcp`。
 * - **不在這裡驗設定**：宿主不 import 插件的值（`check_boundary.py`），設定原樣搬進範本，由宿主的 `Server::parse` 驗、補預設值（同 zod 的預設）。
 *   驗不過的列在宿主是不能用，建表時印一行警告；同一列在對話行程那邊照舊由外掛報錯。只拿掉宿主不收、也不歸它管的 `approval`
 *   與 stdio 的 `sandbox`（後者換成 `wrap` 標記）。
 * - **範本**：憑證寫成 `{ credential, prefix? }` 的值原樣留著，由宿主在 `open` 當下從受管憑證檔代入。stdio 的 `command` 照 `PATH` 找成
 *   絕對路徑、相對的 `cwd` 照啟動器的 cwd 解（宿主不查 `PATH`，工作目錄也不同），同 `mcpHostRow`；沒寫的 `env` 補成 `{}`（同 zod 的預設，
 *   宿主的範本要它是物件）。
 * - **包裝**：宣告了 `sandbox` 的 stdio 標 `wrap: "sandbox"`；其餘 stdio 在 per-thread 下由守衛包裝（`assembly-root.ts` 一律掛 guard），標
 *   `wrap: "guard"`。宿主還不會包，標了的列在宿主是不能用、`open` 回錯（demian 2026-12-08 核可，#2699 留言 7490768845）；http 不包。
 *
 * @module
 */

import { resolve } from 'node:path';

import { resolveOnPath } from './mcp-host-row-service.js';
import type { ConfigEntry } from './plugin-config.js';

/** 清單上 MCP 那一列的模組名。 */
const MCP_PLUGIN_NAME = '@nexus/plugin-mcp';

/** 表的一列：宿主 `servers` 收的形狀。 */
export interface HostMcpServer {
  readonly server: Readonly<Record<string, unknown>>;
  readonly wrap?: 'sandbox' | 'guard';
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
    wrap: sandbox === undefined ? 'guard' : 'sandbox',
  };
}
