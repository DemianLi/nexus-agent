/**
 * 前台的 MCP 連線管理路由（[#3608](https://github.com/DemianLi/nexus-agent/issues/3608)）：`GET MCP_SERVERS_PATH` 列每台在宿主連線池裡的狀態，
 * `POST` 對一台重連、停用、啟用（宿主的池操作，`docs/host-mcp.md`〈連線池〉）。開著的對話不用重開：宿主把藏起、放回推給掛著的綁定。
 *
 * ## 誰能做什麼
 *
 * 只給 `developer-admin`（`route-roles.ts`）：連線是整台主機共用的，一般使用者或買方管理員按了會影響別人。
 * `process-model: single` 沒有宿主，回 `unsupported`（角色閘照樣先擋）。
 *
 * ## 列哪幾台
 *
 * 清單上沒停用的 `@nexus/plugin-mcp` 列，照 `serverName`（{@link mcpServerNames}），跟啟動器寫給宿主的 `servers` 表同一個來源。
 * 池裡還沒有的（還沒有對話用過）`connections` 是空的。
 *
 * ## 稽核
 *
 * 每一次對一台的操作（查狀態也算）**先記再做**（記進 `account-audit.jsonl`）：記不進去就不叫宿主、回 503。叫完再記一筆結果。
 `HEAD` 只回這個登入用不用得了入口（204），不叫宿主、不記：web 拿它決定畫不畫入口鈕。
 *
 * @module
 */

import { MCP_SERVERS_PATH, McpServerActionSchema } from '@nexus/wire';
import type { McpAdminRouteError, McpServerList, McpServerState } from '@nexus/wire';

import type { AccountAudit, McpControlRecord } from '../accounts/account-audit.js';
import { json, plain, readJsonObject } from '../embed/http.js';
import { MCP_PLUGIN_MODULE } from '../per-thread-mcp-report.js';
import type { LoadedPluginConfig } from '../plugin-config.js';
import { isTrustedWireRequest } from '../request-trust.js';
import { roleMayReach } from '../route-roles.js';
import type { AccountPrincipal } from '../wire-principal.js';
import { McpControlError, type McpAdminHost, type McpControlAction } from './mcp-admin-host.js';

const MAX_BODY_BYTES = 4 * 1024;

export interface McpAdminRoutesOptions {
  readonly authenticate: (headers: Headers) => AccountPrincipal | undefined;
  /** 宿主的控制；`single` 沒有宿主是 `undefined`。 */
  readonly host: McpAdminHost | undefined;
  /** 清單上的 MCP server 名字，照清單順序。 */
  readonly servers: () => readonly string[];
  readonly audit: AccountAudit;
  readonly trustedHosts?: readonly string[];
  readonly bindHost?: string;
  readonly scheme?: 'http:' | 'https:';
  readonly warn?: (line: string) => void;
}

export interface McpAdminRoutes {
  handle(request: Request): Promise<Response>;
}

export function isMcpAdminPath(pathname: string): boolean {
  return pathname === MCP_SERVERS_PATH;
}

/** 清單上沒停用的 MCP 列的 `serverName`，照清單順序，同名的只留第一個（同 `host-mcp-servers.ts`）。 */
export function mcpServerNames(
  loaded: Pick<LoadedPluginConfig, 'plugins' | 'rows'>,
): readonly string[] {
  const names: string[] = [];
  for (const entry of loaded.plugins) {
    if (entry.disabled === true || loaded.rows.get(entry)?.module !== MCP_PLUGIN_MODULE) continue;
    const config = entry.config as { readonly serverName?: unknown } | undefined;
    const name = config?.serverName;
    if (typeof name === 'string' && !names.includes(name)) names.push(name);
  }
  return names;
}

function routeError(status: number, body: McpAdminRouteError): Response {
  return json(status, body);
}

/** 一次控制失敗時回什麼。 */
class Failed {
  constructor(readonly response: Response) {}
}

export function createMcpAdminRoutes(options: McpAdminRoutesOptions): McpAdminRoutes {
  const warn = options.warn ?? (() => undefined);

  async function record(entry: McpControlRecord): Promise<boolean> {
    try {
      await options.audit.record(entry);
      return true;
    } catch (error) {
      warn(`[MCP 管理] 稽核紀錄寫不進去：${String(error)}`);
      return false;
    }
  }

  /** 先記、叫宿主、再記結果。 */
  async function control(
    host: McpAdminHost,
    actor: AccountPrincipal,
    server: string,
    action: McpControlAction,
  ): Promise<McpServerState | Failed> {
    const target = { server, action, by: actor.accountId, byLoginId: actor.loginId };
    if (!(await record({ event: 'mcp_control', ...target }))) {
      return new Failed(
        routeError(503, { error: 'unavailable', message: '稽核紀錄寫不進去，沒有做' }),
      );
    }
    try {
      const connections = await host.control(server, action);
      await record({ event: 'mcp_control_result', ...target, outcome: 'ok', connections });
      return { name: server, connections };
    } catch (error) {
      const failure =
        error instanceof McpControlError
          ? error
          : new McpControlError(
              'unavailable',
              error instanceof Error ? error.message : String(error),
            );
      await record({
        event: 'mcp_control_result',
        ...target,
        outcome: failure.kind,
        message: failure.message,
      });
      return new Failed(
        failure.kind === 'refused'
          ? routeError(409, { error: 'refused', message: failure.message })
          : routeError(503, { error: 'unavailable', message: `連不上宿主：${failure.message}` }),
      );
    }
  }

  async function list(host: McpAdminHost, actor: AccountPrincipal): Promise<Response> {
    const servers: McpServerState[] = [];
    for (const name of options.servers()) {
      const state = await control(host, actor, name, 'status');
      if (state instanceof Failed) return state.response;
      servers.push(state);
    }
    const body: McpServerList = { servers };
    return json(200, body);
  }

  async function act(
    request: Request,
    host: McpAdminHost,
    actor: AccountPrincipal,
  ): Promise<Response> {
    const body = await readJsonObject(request, MAX_BODY_BYTES);
    if (!body.ok) {
      return body.reason === 'content_type'
        ? plain(415, 'content type must be application/json')
        : routeError(400, { error: 'invalid', message: `本文讀不了：${body.reason}` });
    }
    const parsed = McpServerActionSchema.safeParse(body.record);
    if (!parsed.success) {
      return routeError(400, {
        error: 'invalid',
        message: parsed.error.issues[0]?.message ?? '本文不合宣告',
      });
    }
    const { server, action } = parsed.data;
    if (!options.servers().includes(server)) return routeError(404, { error: 'server_not_found' });
    const state = await control(host, actor, server, action);
    return state instanceof Failed ? state.response : json(200, state);
  }

  return {
    async handle(request) {
      if (
        !isTrustedWireRequest(
          request.headers,
          options.trustedHosts,
          options.bindHost,
          options.scheme,
        )
      ) {
        return plain(403, 'untrusted host or origin');
      }
      const { pathname } = new URL(request.url);
      const actor = options.authenticate(request.headers);
      if (actor === undefined) return plain(401, 'unauthorized');
      if (!roleMayReach(actor.role, pathname)) return json(403, { error: 'forbidden' });
      const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
      if (mediaType !== 'application/json') {
        return plain(415, 'content type must be application/json');
      }
      const { host } = options;
      if (host === undefined) return routeError(409, { error: 'unsupported' });
      if (request.method === 'HEAD') return new Response(null, { status: 204 });
      if (request.method === 'GET') return list(host, actor);
      if (request.method === 'POST') return act(request, host, actor);
      return plain(405, 'method not allowed');
    },
  };
}
