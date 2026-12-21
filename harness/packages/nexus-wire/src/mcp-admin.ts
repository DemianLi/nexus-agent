/**
 * MCP 連線管理（[#3608](https://github.com/DemianLi/nexus-agent/issues/3608)）：管理者看每台 MCP server 在宿主連線池裡的狀態、重連、停用、啟用。
 * server 在前台回答（`harness` 的 `mcp-admin/mcp-admin-routes.ts`），web 只透過這裡拿。只給 `developer-admin`。
 *
 * - **路徑在 `/admin/` 底下**：連線是整台主機共用的，不屬於任何一條 thread；稽核檔與帳號簿只在前台。
 * - **本文用嚴格的 zod 宣告解析**：多一格、少一格、型別不對都整顆不收。
 *
 * @module
 */

import { z } from 'zod';

/**
 * 讀每台的狀態（`GET`）與對一台做一個動作（`POST`，本文 {@link McpServerAction}）；都要帶 `content-type: application/json`。
 * `HEAD` 只回這個登入用不用得了（204），不碰宿主、不記稽核。
 */
export const MCP_SERVERS_PATH = '/admin/mcp-servers';

/** `POST` 能做的動作。查狀態走 `GET`。 */
export const MCP_SERVER_ACTIONS = ['reconnect', 'disable', 'enable'] as const;

export type McpServerActionName = (typeof MCP_SERVER_ACTIONS)[number];

/** `serverName` 的規則（同 `@nexus/plugin-mcp`）：1 到 32 個 `[A-Za-z0-9_-]`。 */
const ServerNameSchema = z.string().regex(/^[A-Za-z0-9_-]{1,32}$/u);

export const McpServerActionSchema = z
  .strictObject({ server: ServerNameSchema, action: z.enum(MCP_SERVER_ACTIONS) })
  .readonly();

export type McpServerAction = z.infer<typeof McpServerActionSchema>;

/** 宿主連線池裡一份連線的狀態。`connecting`、`reconnecting` 帶第幾次（`attempt`）。 */
export const MCP_CONNECTION_STATUSES = [
  'connecting',
  'connected',
  'reconnecting',
  'gave-up',
  'unclosed',
  'disabled',
] as const;

export type McpConnectionStatus = (typeof MCP_CONNECTION_STATUSES)[number];

export const McpConnectionSchema = z
  .object({
    label: z.string(),
    status: z.enum(MCP_CONNECTION_STATUSES),
    attempt: z.number().int().nonnegative().nullable(),
    maxAttempts: z.number().int().nonnegative(),
  })
  .readonly();

/** 池裡的一份連線：同一台 server 可以有好幾份（設定不同，例如換過憑證）。 */
export type McpConnection = z.infer<typeof McpConnectionSchema>;

/** 一台 server：`connections` 是空的，表示池裡還沒有它（還沒有對話用過）。 */
export interface McpServerState {
  readonly name: string;
  readonly connections: readonly McpConnection[];
}

/** `GET` 的回應：清單上沒停用的每一台，照清單順序。 */
export interface McpServerList {
  readonly servers: readonly McpServerState[];
}

/**
 * 失敗的回應本文（`error` 是穩定的碼）：
 *
 * - `invalid`（400）：本文不合宣告；`message` 說哪裡。
 * - `unsupported`（409）：`process-model: single`，沒有宿主的連線池。
 * - `server_not_found`（404）：清單上沒有這台（或停用了）。
 * - `refused`（409）：宿主拒絕這個動作（例如停用中重連、池裡還沒有這台）；`message` 是宿主的原因。
 * - `unavailable`（503）：稽核紀錄寫不進去（沒有做），或連不上宿主（`message` 說是哪一種）；可以重試。
 */
export type McpAdminRouteError =
  | { readonly error: 'invalid'; readonly message: string }
  | { readonly error: 'unsupported' }
  | { readonly error: 'server_not_found' }
  | { readonly error: 'refused'; readonly message: string }
  | { readonly error: 'unavailable'; readonly message: string };
