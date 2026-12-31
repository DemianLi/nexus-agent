import { MCP_SERVERS_PATH, McpServerActionSchema } from '@nexus/wire';
import type { McpAdminRouteError, McpConnection, McpServerList, McpServerState } from '@nexus/wire';

import type {
  AccountAudit,
  AuditedMcpConnection,
  McpControlRecord,
} from '../accounts/account-audit.js';
import { json, plain, readJsonObject } from '../embed/http.js';
import { MCP_PLUGIN_MODULE } from '../per-thread-mcp-report.js';
import type { LoadedPluginConfig } from '../plugin-config.js';
import { isTrustedWireRequest } from '../request-trust.js';
import { roleMayReach } from '../route-roles.js';
import type { AccountPrincipal } from '../wire-principal.js';
import { McpControlError, type McpAdminHost, type McpControlAction } from './mcp-admin-host.js';

const MAX_BODY_BYTES = 4 * 1024;

/** 同一次登入讀同一台的狀態，這段時間內只記第一次：開著的頁面每 5 秒讀一次。 */
export const STATUS_AUDIT_WINDOW_MS = 10 * 60_000;

export interface McpAdminRoutesOptions {
  /** `activity: false`：照樣驗，但不延長閒置時間。 */
  readonly authenticate: (
    headers: Headers,
    options: { readonly activity: boolean },
  ) => AccountPrincipal | undefined;
  /** 宿主的控制；`single` 沒有宿主是 `undefined`。 */
  readonly host: McpAdminHost | undefined;
  /** 清單上的 MCP server 名字，照清單順序。 */
  readonly servers: () => readonly string[];
  readonly audit: AccountAudit;
  readonly trustedHosts?: readonly string[];
  readonly bindHost?: string;
  readonly scheme?: 'http:' | 'https:';
  readonly warn?: (line: string) => void;
  /** 只用來量間隔的毫秒時鐘；預設是單調時鐘，系統時間往回調也不會少記。 */
  readonly now?: () => number;
}

export interface McpAdminRoutes {
  handle(request: Request): Promise<Response>;
}

export function isMcpAdminPath(pathname: string): boolean {
  return pathname === MCP_SERVERS_PATH;
}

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

class Failed {
  constructor(readonly response: Response) {}
}

function audited({ label, status, attempt, maxAttempts }: McpConnection): AuditedMcpConnection {
  return { label, status, attempt, maxAttempts };
}

export function createMcpAdminRoutes(options: McpAdminRoutesOptions): McpAdminRoutes {
  const warn = options.warn ?? (() => undefined);
  const now = options.now ?? (() => performance.now());
  /** 這段時間內記過的讀取；`written` 是動作前那一筆寫成了沒。 */
  const reads = new Map<string, { readonly at: number; readonly written: Promise<boolean> }>();

  async function record(entry: McpControlRecord): Promise<boolean> {
    try {
      await options.audit.record(entry);
      return true;
    } catch (error) {
      warn(`[MCP 管理] 稽核紀錄寫不進去：${String(error)}`);
      return false;
    }
  }

  /** 讀狀態的動作前那一筆：這段時間內記過就不再記。寫不成的不算記過，下一次再記。 */
  async function recordRead(
    entry: McpControlRecord & { readonly event: 'mcp_control' },
  ): Promise<{ readonly allowed: boolean; readonly first: boolean }> {
    const at = now();
    for (const [key, read] of reads) {
      if (at - read.at >= STATUS_AUDIT_WINDOW_MS) reads.delete(key);
    }
    const key = JSON.stringify([entry.byLoginId, entry.server]);
    const earlier = reads.get(key);
    if (earlier !== undefined) return { allowed: await earlier.written, first: false };
    const read = { at, written: record(entry) };
    reads.set(key, read);
    const allowed = await read.written;
    if (!allowed && reads.get(key) === read) reads.delete(key);
    return { allowed, first: true };
  }

  async function control(
    host: McpAdminHost,
    actor: AccountPrincipal,
    server: string,
    action: McpControlAction,
  ): Promise<McpServerState | Failed> {
    const target = { server, action, by: actor.accountId, byLoginId: actor.loginId };
    const before = { event: 'mcp_control', ...target } as const;
    const { allowed, first } =
      action === 'status'
        ? await recordRead(before)
        : { allowed: await record(before), first: true };
    if (!allowed) {
      return new Failed(
        routeError(503, { error: 'unavailable', message: '稽核紀錄寫不進去，沒有做' }),
      );
    }
    try {
      const connections = await host.control(server, action);
      if (first) {
        await record({
          event: 'mcp_control_result',
          ...target,
          outcome: 'ok',
          connections: connections.map(audited),
        });
      }
      return { name: server, connections };
    } catch (error) {
      const failure =
        error instanceof McpControlError
          ? error
          : new McpControlError(
              'unavailable',
              error instanceof Error ? error.message : String(error),
            );
      if (first) {
        await record({
          event: 'mcp_control_result',
          ...target,
          outcome: failure.kind,
          message: failure.message,
        });
      }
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
      // 開著的頁面自己每 5 秒送一次 `GET`：算活動的話，閒置登出就不會發生。
      const actor = options.authenticate(request.headers, {
        activity: request.method !== 'GET',
      });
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
