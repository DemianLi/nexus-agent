import { createHash } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { resolveOnPath } from './mcp-host-row-service.js';
import type { ConfigEntry } from './plugin-config.js';

/** MCP 列的模組名。組合模式下宿主只照 serve 啟動時的名單連，所以這種列的改動要重啟。 */
export const MCP_PLUGIN_NAME = '@nexus/plugin-mcp';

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

function mcpRows(entries: readonly ConfigEntry[]): Map<string, Fields[]> {
  const rows = new Map<string, Fields[]>();
  for (const entry of entries) {
    if (entry.name !== MCP_PLUGIN_NAME || entry.disabled === true) continue;
    const { config } = entry;
    if (!isFields(config) || typeof config['serverName'] !== 'string') continue;
    rows.set(config['serverName'], [...(rows.get(config['serverName']) ?? []), config]);
  }
  return rows;
}

/**
 * @param entries - 疊好的清單。
 * @returns 名字 → 宿主名單取的那一列（收的列同 {@link hostMcpServers}，同名的取第一列）。
 */
export function hostListedEntries(
  entries: readonly ConfigEntry[],
): ReadonlyMap<string, ConfigEntry> {
  const listed = new Map<string, ConfigEntry>();
  for (const entry of entries) {
    if (entry.name !== MCP_PLUGIN_NAME || entry.disabled === true) continue;
    const name = mcpServerName(entry);
    if (name !== undefined && !listed.has(name)) listed.set(name, entry);
  }
  return listed;
}

/** MCP 列進宿主名單用的名字；`config` 不是物件或 `serverName` 不是字串就沒有。 */
export function mcpServerName(entry: ConfigEntry): string | undefined {
  const { config } = entry;
  return isFields(config) && typeof config['serverName'] === 'string'
    ? config['serverName']
    : undefined;
}

/**
 * @param entries - 疊好的清單，啟動時掉了的列也在。
 * @returns 設定裡的每一台：沒停用、`serverName` 是字串的，掛不掛得上都算。
 */
export function configuredMcpServers(entries: readonly ConfigEntry[]): ReadonlySet<string> {
  return new Set(mcpRows(entries).keys());
}

/**
 * @param entries - 疊好的清單（`composeDefaultEntries` 的結果）。
 * @param cwd - stdio 相對的 `command`／`cwd` 照它解：宿主的工作目錄不是啟動器的。
 * @returns 名字 → 表的一列，照清單順序。沒停用、`config` 是物件且 `serverName` 是字串的才進表；同名的只取第一列。
 */
export function hostMcpServers(
  entries: readonly ConfigEntry[],
  cwd: string = process.cwd(),
): Readonly<Record<string, HostMcpServer>> {
  return Object.fromEntries(
    [...mcpRows(entries)].map(([name, [config]]) => [name, hostMcpServer(config!, cwd)]),
  );
}

/** 一台 server 的核准設定；組合行程照它收（`composition/mcp_approval.rs`）。 */
export interface HostMcpApproval {
  readonly default: 'ask' | 'allow';
  readonly exempt: readonly string[];
  /** 管理員標明可以重做的工具；一個都沒標就沒有這一格。 */
  readonly repeatable?: readonly string[];
}

/** 落單的代理對：`JSON.stringify` 寫得出、過橋的編碼與組合行程都不收。 */
const LONE_SURROGATE = /\p{Surrogate}/u;

const ASK_ALL: HostMcpApproval = { default: 'ask', exempt: [] };

function approvalOf(config: Fields): HostMcpApproval {
  const declared = config['approval'];
  if (!isFields(declared)) return ASK_ALL;
  const { default: fallback = 'ask', exempt, ...unknown } = declared;
  if (Object.keys(unknown).length > 0) return ASK_ALL;
  if (fallback === 'allow')
    return exempt === undefined ? { default: 'allow', exempt: [] } : ASK_ALL;
  if (fallback !== 'ask' || !(exempt === undefined || Array.isArray(exempt))) return ASK_ALL;
  const names: unknown[] = exempt ?? [];
  return names.every((tool): tool is string => typeof tool === 'string' && tool !== '')
    ? { default: 'ask', exempt: names.filter((tool) => !LONE_SURROGATE.test(tool)) }
    : ASK_ALL;
}

/** 收不下的寫法是空的：那一列不掛。 */
function repeatableOf({ repeatable }: Fields): readonly string[] {
  const names: unknown[] = Array.isArray(repeatable) ? repeatable : [];
  return names.every((tool): tool is string => typeof tool === 'string' && tool !== '')
    ? names.filter((tool) => !LONE_SURROGATE.test(tool))
    : [];
}

/** 同名的列取每一列都標的。 */
function repeatableInAll(configs: readonly Fields[]): readonly string[] {
  return configs
    .map(repeatableOf)
    .reduce((one, other) => one.filter((tool) => other.includes(tool)));
}

/** 同名兩列時哪一列掛得上，要到外掛驗過才知道：取兩邊都不問的。 */
function stricter(one: HostMcpApproval, other: HostMcpApproval): HostMcpApproval {
  if (one.default === 'allow') return other;
  if (other.default === 'allow') return one;
  return { default: 'ask', exempt: one.exempt.filter((tool) => other.exempt.includes(tool)) };
}

/**
 * 寫成 `<home>/mcp-approval-<內容雜湊>.json`，回它的路徑。組合行程到起的時候才讀，而啟動器寫檔時還沒拿
 * home 鎖：固定檔名會讓另一次啟動（就算隨後被鎖擋下）換掉跑著那台讀到的設定，所以內容不同就是另一個檔，舊的留著。
 *
 * @throws 寫不進去（磁碟滿、目標是目錄）：訊息以「寫不了 MCP 核准檔」開頭並指名檔案。暫存檔不留。
 */
export function writeMcpApprovalFile(
  home: string,
  approvals: Readonly<Record<string, HostMcpApproval>>,
): string {
  const content = `${JSON.stringify(approvals)}\n`;
  const file = join(
    home,
    `mcp-approval-${createHash('sha256').update(content).digest('hex')}.json`,
  );
  const staged = `${file}.${String(process.pid)}.tmp`;
  try {
    writeFileSync(staged, content, { mode: 0o600 });
    renameSync(staged, file);
  } catch (error) {
    rmSync(staged, { force: true });
    throw new Error(`寫不了 MCP 核准檔 ${file}：${String(error)}`, { cause: error });
  }
  return file;
}

/**
 * @returns 名字 → 核准設定，收的列同 {@link hostMcpServers}，名字有落單代理對的 server、豁免名與 `repeatable` 的名字不收。`@nexus/plugin-mcp` 的 `approval` 收不下的寫法整格當成 `ask`、沒有豁免；
 *   同名的列取最嚴的。`repeatable` 跟 `approval` 各算各的，收不下的寫法當成都沒標，同名的列取每一列都標的。
 */
export function hostMcpApprovals(
  entries: readonly ConfigEntry[],
): Readonly<Record<string, HostMcpApproval>> {
  return Object.fromEntries(
    [...mcpRows(entries)]
      .filter(([name]) => !LONE_SURROGATE.test(name))
      .map(([name, configs]) => {
        const repeatable = repeatableInAll(configs);
        return [
          name,
          {
            ...configs.map(approvalOf).reduce(stricter),
            ...(repeatable.length > 0 && { repeatable }),
          },
        ];
      }),
  );
}

function hostMcpServer(config: Fields, cwd: string): HostMcpServer {
  const { approval: _approval, repeatable: _repeatable, connection, ...rest } = config;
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
