import {
  ACCOUNT_PASSWORD_PATH,
  ACCOUNTS_PATH,
  CONVERSATION_HISTORY_PATH,
  CONVERSATION_SEARCH_PATH,
  CONVERSATION_TURNS_PATH,
  DELETED_THREADS_PATH,
  isRpcMethod,
  LABEL_BACKFILL_PATH,
  LABEL_BACKFILL_PREVIEW_PATH,
  MCP_SERVERS_PATH,
  parseAccountActionPath,
  THREAD_FEED_PATH,
  THREAD_SEARCH_PATH,
  THREADS_PATH,
  TURN_LABEL_CORRECTIONS_PATH,
  TURN_TOPICS_PATH,
  USAGE_STATS_PATH,
  WIRE_MUX_PATH,
} from '@nexus/wire';
import type { AccountAction, AccountRole, RpcMethod } from '@nexus/wire';

import { withoutEmbedPrefix } from './embed/profile.js';
import { parsePath } from './thread-route.js';
import type { ThreadRouteKind } from './thread-route.js';

export type RouteKey =
  | 'threads.list'
  | 'threads.deleted'
  | 'threads.search'
  | 'threads.feed'
  | 'threads.mux'
  | `thread.${Exclude<ThreadRouteKind, 'command'>}`
  | `command:${RpcMethod}`
  | 'account.password'
  | 'accounts.collection'
  | `accounts.${AccountAction}`
  | 'admin.turn-topics'
  | 'admin.turn-label-corrections'
  | 'admin.label-backfill'
  | 'admin.conversation-search'
  | 'admin.conversation-turns'
  | 'admin.conversation-history'
  | 'admin.usage-stats'
  | 'admin.mcp-servers';

const EVERYONE: readonly AccountRole[] = ['user', 'buyer-admin', 'developer-admin'];
const ADMINS: readonly AccountRole[] = ['buyer-admin', 'developer-admin'];
const DEVELOPER_ADMIN: readonly AccountRole[] = ['developer-admin'];

const COMMAND_ROLES: Readonly<Record<RpcMethod, readonly AccountRole[]>> = {
  'run.start': EVERYONE,
  'input.respond': EVERYONE,
  'slash.list': EVERYONE,
  'slash.run': EVERYONE,
  'skill.list': EVERYONE,
  'run.cancel': EVERYONE,
  'queue.update': EVERYONE,
  'subagent.send': EVERYONE,
  'subagent.interrupt': EVERYONE,
  'subagent.list': EVERYONE,
  'feedback.put': EVERYONE,
  'feedback.delete': EVERYONE,
  'feedback.list': EVERYONE,
  'feedback.record': EVERYONE,
  'goal.pause': EVERYONE,
  'deliverable.read': EVERYONE,
  'deliverable.readBytes': EVERYONE,
  'model.catalog': EVERYONE,
  'model.select': EVERYONE,
  'permission.catalog': EVERYONE,
  'thread.pin': EVERYONE,
  'thread.unpin': EVERYONE,
  'thread.archive': EVERYONE,
  'thread.unarchive': EVERYONE,
  'thread.rename': EVERYONE,
  'thread.fork': EVERYONE,
  'thread.delete': EVERYONE,
  'thread.restore': EVERYONE,
};

export const ROUTE_ROLES: Readonly<Record<RouteKey, readonly AccountRole[]>> = {
  'threads.list': EVERYONE,
  'threads.deleted': EVERYONE,
  'threads.search': EVERYONE,
  'threads.feed': EVERYONE,
  'threads.mux': EVERYONE,
  'thread.stream': EVERYONE,
  'thread.history': EVERYONE,
  'thread.subagent-history': EVERYONE,
  'thread.trajectory-turn': EVERYONE,
  'thread.events': EVERYONE,
  'thread.log': ADMINS,
  'thread.file-references': EVERYONE,
  'thread.session-references': EVERYONE,
  'thread.upload': EVERYONE,
  'thread.attachment': EVERYONE,
  'thread.changes-summary': EVERYONE,
  'thread.changes-diff': EVERYONE,
  ...(Object.fromEntries(
    Object.entries(COMMAND_ROLES).map(([method, roles]) => [`command:${method}`, roles]),
  ) as Record<`command:${RpcMethod}`, readonly AccountRole[]>),
  'account.password': EVERYONE,
  'accounts.collection': ADMINS,
  'accounts.disable': ADMINS,
  'accounts.enable': ADMINS,
  'accounts.reset-token': ADMINS,
  'admin.turn-topics': ADMINS,
  'admin.turn-label-corrections': ADMINS,
  'admin.label-backfill': ADMINS,
  'admin.conversation-search': ADMINS,
  'admin.conversation-turns': ADMINS,
  'admin.conversation-history': ADMINS,
  'admin.usage-stats': ADMINS,
  'admin.mcp-servers': DEVELOPER_ADMIN,
};

const GLOBAL_ROUTES: ReadonlyMap<string, RouteKey> = new Map<string, RouteKey>([
  [THREADS_PATH, 'threads.list'],
  [DELETED_THREADS_PATH, 'threads.deleted'],
  [THREAD_SEARCH_PATH, 'threads.search'],
  [THREAD_FEED_PATH, 'threads.feed'],
  [WIRE_MUX_PATH, 'threads.mux'],
  [ACCOUNT_PASSWORD_PATH, 'account.password'],
  [ACCOUNTS_PATH, 'accounts.collection'],
  [TURN_TOPICS_PATH, 'admin.turn-topics'],
  [TURN_LABEL_CORRECTIONS_PATH, 'admin.turn-label-corrections'],
  [LABEL_BACKFILL_PATH, 'admin.label-backfill'],
  [LABEL_BACKFILL_PREVIEW_PATH, 'admin.label-backfill'],
  [CONVERSATION_SEARCH_PATH, 'admin.conversation-search'],
  [CONVERSATION_TURNS_PATH, 'admin.conversation-turns'],
  [CONVERSATION_HISTORY_PATH, 'admin.conversation-history'],
  [USAGE_STATS_PATH, 'admin.usage-stats'],
  [MCP_SERVERS_PATH, 'admin.mcp-servers'],
]);

export function routeKeyOf(pathname: string): RouteKey | undefined {
  const path = withoutEmbedPrefix(pathname) ?? pathname;
  const global = GLOBAL_ROUTES.get(path);
  if (global !== undefined) return global;
  const action = parseAccountActionPath(path);
  if (action !== undefined) return `accounts.${action.action}`;
  const route = parsePath(path);
  if (route === undefined) return undefined;
  if (route.kind !== 'command') return `thread.${route.kind}`;
  return isRpcMethod(route.method) ? `command:${route.method}` : undefined;
}

export function roleMayReach(role: AccountRole, pathname: string): boolean {
  const key = routeKeyOf(pathname);
  return (key === undefined ? DEVELOPER_ADMIN : ROUTE_ROLES[key]).includes(role);
}
