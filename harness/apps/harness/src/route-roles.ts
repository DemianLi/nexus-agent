/**
 * 路由對角色的表：帳號登入的身分（`wire-principal.ts` 的 `account`）每條路由能不能打，都查這一份。
 *
 * - **不在表上的路由只給開發者管理員**（{@link roleMayReach}）。日後新增的路由沒列進來，一般使用者與買方管理員打不到。
 * - **對話類給三種角色**：列表、搜尋、全域下行、mux、每條 thread 的路由與每一支命令。對話是誰的另外由 `embed/thread-owner.ts` 判。
 * - **帳號管理給兩種管理員**：能動哪個帳號另外由 `accounts/account-routes.ts` 照角色判（買方管理員管一般使用者，開發者管理員管管理員帳號）。
 * - 主機擁有者（對話行程的 socket）與嵌入身分不查這張表：前者全部放行，後者照 `principalMayReach` 只放行 `/embed/`。
 * - 登入、符記登入、登出在登入之前，不查這張表（`accounts/account-routes.ts`）。
 *
 * @module
 */

import {
  ACCOUNT_PASSWORD_PATH,
  ACCOUNTS_PATH,
  DELETED_THREADS_PATH,
  isRpcMethod,
  parseAccountActionPath,
  THREAD_FEED_PATH,
  THREAD_SEARCH_PATH,
  THREADS_PATH,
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
  | `accounts.${AccountAction}`;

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
};

const GLOBAL_ROUTES: ReadonlyMap<string, RouteKey> = new Map<string, RouteKey>([
  [THREADS_PATH, 'threads.list'],
  [DELETED_THREADS_PATH, 'threads.deleted'],
  [THREAD_SEARCH_PATH, 'threads.search'],
  [THREAD_FEED_PATH, 'threads.feed'],
  [WIRE_MUX_PATH, 'threads.mux'],
  [ACCOUNT_PASSWORD_PATH, 'account.password'],
  [ACCOUNTS_PATH, 'accounts.collection'],
]);

/**
 * @param pathname - 請求的 pathname（不帶 query）；嵌入前綴先拿掉。
 * @returns 表上的哪一列；不在表上回 `undefined`。
 */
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

/** 這個角色可不可以打這條路徑。不在表上的只給開發者管理員。 */
export function roleMayReach(role: AccountRole, pathname: string): boolean {
  const key = routeKeyOf(pathname);
  return (key === undefined ? DEVELOPER_ADMIN : ROUTE_ROLES[key]).includes(role);
}
