import { MCP_SERVERS_PATH } from '@nexus/wire';
import type { McpServerActionName, McpServerList, McpServerState } from '@nexus/wire';

export type Fetch = typeof globalThis.fetch;

export type McpAdminFailure =
  | 'signed-out'
  | 'forbidden'
  | 'unsupported'
  | 'not-found'
  | 'refused'
  | 'unavailable'
  | 'offline'
  | 'timeout'
  | 'failed';

export type Result<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'failed'; readonly failure: McpAdminFailure; readonly message?: string };

const ERROR_FAILURE: Readonly<Record<string, McpAdminFailure>> = {
  unsupported: 'unsupported',
  server_not_found: 'not-found',
  refused: 'refused',
  unavailable: 'unavailable',
};

const STATUS_FAILURE: Readonly<Record<number, McpAdminFailure>> = {
  401: 'signed-out',
  403: 'forbidden',
};

const PATH = MCP_SERVERS_PATH.replace(/^\//u, '');

async function send(
  fetch: Fetch,
  method: 'HEAD' | 'GET' | 'POST',
  { body, signal }: { readonly body?: unknown; readonly signal?: AbortSignal | undefined } = {},
): Promise<Response | undefined> {
  try {
    return await fetch(PATH, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      credentials: 'same-origin',
      ...(signal === undefined ? {} : { signal }),
    });
  } catch {
    return undefined;
  }
}

async function jsonOf(response: Response): Promise<unknown> {
  try {
    return (await response.json()) as unknown;
  } catch {
    return undefined;
  }
}

async function failed<T>(response: Response | undefined): Promise<Result<T>> {
  if (response === undefined) return { kind: 'failed', failure: 'offline' };
  const body = (await jsonOf(response)) as
    { readonly error?: unknown; readonly message?: unknown } | undefined;
  const failure =
    (typeof body?.error === 'string' ? ERROR_FAILURE[body.error] : undefined) ??
    STATUS_FAILURE[response.status] ??
    'failed';
  return typeof body?.message === 'string'
    ? { kind: 'failed', failure, message: body.message }
    : { kind: 'failed', failure };
}

function readState(body: unknown): McpServerState | undefined {
  const state = body as Partial<McpServerState> | undefined;
  return typeof state?.name === 'string' && Array.isArray(state.connections)
    ? { name: state.name, connections: state.connections }
    : undefined;
}

function readList(body: unknown): McpServerList | undefined {
  const list = body as Partial<McpServerList> | undefined;
  if (!Array.isArray(list?.servers)) return undefined;
  const servers = list.servers.map(readState);
  return servers.every((state) => state !== undefined) ? { servers } : undefined;
}

export async function canManageMcp(fetch: Fetch = globalThis.fetch): Promise<boolean> {
  return (await send(fetch, 'HEAD'))?.status === 204;
}

export async function listMcpServers(
  fetch: Fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<Result<McpServerList>> {
  const response = await send(fetch, 'GET', { signal });
  if (response?.ok !== true) return failed(response);
  const value = readList(await jsonOf(response));
  return value === undefined ? { kind: 'failed', failure: 'failed' } : { kind: 'ok', value };
}

export async function controlMcpServer(
  server: string,
  action: McpServerActionName,
  fetch: Fetch = globalThis.fetch,
  signal?: AbortSignal,
): Promise<Result<undefined>> {
  const response = await send(fetch, 'POST', { body: { server, action }, signal });
  return response?.ok === true ? { kind: 'ok', value: undefined } : failed(response);
}
