/** 期望值在這裡手寫，不從 `ROUTE_ROLES` 取：每條路由寫出哪些角色打得到、哪些打不到。 */

import {
  ACCOUNT_ACTIONS,
  ACCOUNT_PASSWORD_PATH,
  ACCOUNTS_PATH,
  accountActionPath,
  changesDiffPath,
  changesSummaryPath,
  DELETED_THREADS_PATH,
  EMBED_PATH_PREFIX,
  fileReferencesPath,
  historyPath,
  CONVERSATION_HISTORY_PATH,
  CONVERSATION_SEARCH_PATH,
  CONVERSATION_TURNS_PATH,
  LABEL_BACKFILL_PATH,
  LABEL_BACKFILL_PREVIEW_PATH,
  MCP_SERVERS_PATH,
  RPC_PARAM_KEYS,
  sessionReferencesPath,
  streamPath,
  subagentHistoryPath,
  THREAD_FEED_PATH,
  THREAD_SEARCH_PATH,
  THREADS_PATH,
  threadEventsPath,
  threadLogPath,
  trajectoryTurnPath,
  TURN_LABEL_CORRECTIONS_PATH,
  TURN_TOPICS_PATH,
  USAGE_STATS_PATH,
  uploadPath,
  WIRE_MUX_PATH,
} from '@nexus/wire';
import type { AccountRole, RpcMethod } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { loopbackRequest } from './fixtures.js';
import { ROUTE_ROLES, roleMayReach, routeKeyOf } from './route-roles.js';
import { createWireHandler } from './wire-handler.js';
import type { AccountPrincipal, EmbedPrincipal, WirePrincipal } from './wire-principal.js';
import { OWNER_PRINCIPAL } from './wire-principal.js';

const ROLES: readonly AccountRole[] = ['user', 'buyer-admin', 'developer-admin'];
const EVERYONE = ['user', 'buyer-admin', 'developer-admin'] as const;
const ADMINS = ['buyer-admin', 'developer-admin'] as const;
const DEVELOPER_ADMIN = ['developer-admin'] as const;

const commandPath = (method: string): string => `/threads/t1/commands/${method}`;

const CONVERSATION_PATHS: readonly string[] = [
  THREADS_PATH,
  DELETED_THREADS_PATH,
  THREAD_SEARCH_PATH,
  THREAD_FEED_PATH,
  WIRE_MUX_PATH,
  streamPath('t1'),
  historyPath('t1'),
  subagentHistoryPath('t1', 'run-1'),
  trajectoryTurnPath('t1'),
  threadEventsPath('t1'),
  fileReferencesPath('t1'),
  sessionReferencesPath('t1'),
  uploadPath('t1'),
  '/threads/t1/attachments/att-1',
  changesSummaryPath('t1'),
  changesDiffPath('t1'),
  ...Object.keys(RPC_PARAM_KEYS).map(commandPath),
  `${EMBED_PATH_PREFIX}${streamPath('t1')}`,
  `${EMBED_PATH_PREFIX}${WIRE_MUX_PATH}`,
];

const EXPECTED: readonly { readonly path: string; readonly roles: readonly AccountRole[] }[] = [
  ...CONVERSATION_PATHS.map((path) => ({ path, roles: EVERYONE })),
  { path: ACCOUNT_PASSWORD_PATH, roles: EVERYONE },
  { path: ACCOUNTS_PATH, roles: ADMINS },
  { path: threadLogPath('t1'), roles: ADMINS },
  ...ACCOUNT_ACTIONS.map((action) => ({ path: accountActionPath('bob', action), roles: ADMINS })),
  { path: TURN_TOPICS_PATH, roles: ADMINS },
  { path: TURN_LABEL_CORRECTIONS_PATH, roles: ADMINS },
  { path: LABEL_BACKFILL_PATH, roles: ADMINS },
  { path: LABEL_BACKFILL_PREVIEW_PATH, roles: ADMINS },
  { path: CONVERSATION_SEARCH_PATH, roles: ADMINS },
  { path: CONVERSATION_TURNS_PATH, roles: ADMINS },
  { path: CONVERSATION_HISTORY_PATH, roles: ADMINS },
  { path: USAGE_STATS_PATH, roles: ADMINS },
  { path: MCP_SERVERS_PATH, roles: ['developer-admin'] },
];

const UNLISTED: readonly string[] = [
  '/plugins',
  '/settings',
  '/restart',
  '/threads/t1/bogus',
  commandPath('plugins.reload'),
  '/internal/threads/t1/stop',
  `${ACCOUNTS_PATH}/bob/role`,
  `${ACCOUNTS_PATH}/bob`,
];

describe('路由對角色的表', () => {
  for (const { path, roles } of EXPECTED) {
    it(`${path}：${roles.join('、')} 打得到，其餘打不到`, () => {
      for (const role of ROLES) {
        expect({ role, reach: roleMayReach(role, path) }).toEqual({
          role,
          reach: roles.includes(role),
        });
      }
    });
  }

  for (const path of UNLISTED) {
    it(`不在表上的 ${path} 只給開發者管理員`, () => {
      expect(routeKeyOf(path)).toBeUndefined();
      expect(ROLES.filter((role) => roleMayReach(role, path))).toEqual([...DEVELOPER_ADMIN]);
    });
  }

  it('協定的每一支命令都在表上，三種角色都打得到', () => {
    const missing = (Object.keys(RPC_PARAM_KEYS) as RpcMethod[]).filter(
      (method) => !ROLES.every((role) => roleMayReach(role, commandPath(method))),
    );
    expect(missing).toEqual([]);
  });

  it('表上每一列都有上面的期望值', () => {
    const covered = new Set(EXPECTED.map(({ path }) => routeKeyOf(path)));
    expect(Object.keys(ROUTE_ROLES).filter((key) => !covered.has(key as never))).toEqual([]);
  });
});

const account = (role: AccountRole): AccountPrincipal => ({
  kind: 'account',
  accountId: `acc-${role}`,
  role,
  loginId: `login-${role}`,
});
const EMBEDDED: EmbedPrincipal = {
  kind: 'embed',
  embedder: 'crm',
  subject: 'alice',
  userId: 'u-alice',
  sessionIdSha256: 'a'.repeat(64),
};
const WHO: Record<string, WirePrincipal> = {
  user: account('user'),
  'buyer-admin': account('buyer-admin'),
  'developer-admin': account('developer-admin'),
  owner: OWNER_PRINCIPAL,
  embed: EMBEDDED,
};

function gate(): ReturnType<typeof createWireHandler> {
  return createWireHandler({
    auth: { authenticate: (headers) => WHO[headers.get('x-who') ?? ''] },
    createAgent: () => Promise.reject(new Error('閘門測試不建 agent')),
  });
}

function headersOf(who: string): Headers {
  return loopbackRequest('http://route-roles.test/', { headers: { 'x-who': who } }).headers;
}

describe('wire handler 的閘門照表擋', () => {
  it('一般使用者與買方管理員打不在表上的路由：403 forbidden（不是 401）；開發者管理員與主機擁有者放行', async () => {
    const handler = gate();
    for (const who of ['user', 'buyer-admin']) {
      const rejection = handler.admit(headersOf(who), '/threads/t1/bogus');
      expect({ who, status: rejection?.status, body: await rejection?.text() }).toEqual({
        who,
        status: 403,
        body: 'forbidden',
      });
    }
    expect(handler.admit(headersOf('developer-admin'), '/threads/t1/bogus')).toBeUndefined();
    expect(handler.admit(headersOf('owner'), '/threads/t1/bogus')).toBeUndefined();
  });

  it('對話類三種角色都放行，mux 也是', () => {
    const handler = gate();
    for (const who of ROLES) {
      for (const path of [THREADS_PATH, WIRE_MUX_PATH, commandPath('run.start')]) {
        expect({ who, path, rejection: handler.admit(headersOf(who), path) }).toEqual({
          who,
          path,
          rejection: undefined,
        });
      }
    }
  });

  it('沒登入仍是 401；嵌入身分打非嵌入路徑仍是 401', () => {
    const handler = gate();
    expect(handler.admit(headersOf('nobody'), THREADS_PATH)?.status).toBe(401);
    expect(handler.admit(headersOf('embed'), THREADS_PATH)?.status).toBe(401);
  });

  it('handle 走同一道：一般使用者打不在表上的路由拿到 403', async () => {
    const response = await gate().handle(
      loopbackRequest('http://route-roles.test/threads/t1/bogus', {
        method: 'POST',
        headers: { 'x-who': 'user', 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(response.status).toBe(403);
  });
});
