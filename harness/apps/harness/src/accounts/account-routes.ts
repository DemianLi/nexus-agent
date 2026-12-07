/**
 * 帳號的 HTTP 路由，都在前台：
 *
 * - **登入之前**：登入、符記登入、登出。
 * - **登入之後**：改自己的密碼（必須改密碼的登入也進得來），與帳號管理（{@link ACCOUNTS_PATH} 底下，必須改密碼的登入進不來）。
 *   哪些角色打得到照 `route-roles.ts` 的表；打得到之後能動哪個帳號照 {@link mayManage}。沒有改角色的路由，也不能對自己停用、啟用或發符記。
 * - **帳號異動每一筆記稽核**（`account-audit.ts`），寫不進去回 500；發符記時稽核沒寫成就不交出符記，稽核裡沒有符記的值。
 *
 * @module
 */

import {
  ACCOUNT_PASSWORD_PATH,
  ACCOUNT_ROLES,
  ACCOUNTS_PATH,
  parseAccountActionPath,
} from '@nexus/wire';
import type {
  AccountAction,
  AccountListResponse,
  AccountRole,
  ResetTokenResponse,
} from '@nexus/wire';

import { json, plain, readJsonObject } from '../embed/http.js';
import { requestAuthority } from '../browser-auth.js';
import { isTrustedWireRequest } from '../request-trust.js';
import { roleMayReach } from '../route-roles.js';
import type { AccountPrincipal } from '../wire-principal.js';
import type { AccountAudit, AccountAuditRecord, LoginMethod } from './account-audit.js';
import type { AccountStore, AuthResult } from './account-store.js';
import type { LoginRateLimit } from './login-rate-limit.js';
import type { LoginSessions } from './login-sessions.js';

export const LOGIN_PATH = '/auth/login';
export const TOKEN_LOGIN_PATH = '/auth/token-login';
export const PASSWORD_PATH = ACCOUNT_PASSWORD_PATH;
export const LOGOUT_PATH = '/auth/logout';

const AUTH_PATHS: ReadonlySet<string> = new Set([
  LOGIN_PATH,
  TOKEN_LOGIN_PATH,
  PASSWORD_PATH,
  LOGOUT_PATH,
]);

export function isAccountAuthPath(pathname: string): boolean {
  return (
    AUTH_PATHS.has(pathname) ||
    pathname === ACCOUNTS_PATH ||
    pathname.startsWith(`${ACCOUNTS_PATH}/`)
  );
}

/** 買方管理員管一般使用者，開發者管理員管兩種管理員帳號；一般使用者誰都不管。 */
export function mayManage(actor: AccountRole, target: AccountRole): boolean {
  if (actor === 'buyer-admin') return target === 'user';
  if (actor === 'developer-admin') return target !== 'user';
  return false;
}

function isRole(value: unknown): value is AccountRole {
  return typeof value === 'string' && (ACCOUNT_ROLES as readonly string[]).includes(value);
}

const MAX_BODY_BYTES = 4096;
const MAX_FIELD_LENGTH = 1024;

export interface AccountRoutesOptions {
  readonly store: AccountStore;
  readonly sessions: LoginSessions;
  readonly audit: AccountAudit;
  readonly limiter: LoginRateLimit;
  readonly trustedHosts?: readonly string[];
  readonly bindHost?: string;
  readonly scheme?: 'http:' | 'https:';
  readonly warn?: (line: string) => void;
}

export interface AccountRoutes {
  handle(request: Request): Promise<Response>;
}

function unauthorized(): Response {
  return plain(401, 'unauthorized');
}

function isField(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_FIELD_LENGTH;
}

async function readFields<const K extends string>(
  request: Request,
  keys: readonly K[],
): Promise<Readonly<Record<K, string>> | undefined> {
  const body = await readJsonObject(request, MAX_BODY_BYTES);
  if (!body.ok) return undefined;
  const { record } = body;
  if (Object.keys(record).length !== keys.length) return undefined;
  const out = {} as Record<K, string>;
  for (const key of keys) {
    const value = record[key];
    if (!isField(value)) return undefined;
    out[key] = value;
  }
  return out;
}

export function createAccountRoutes(options: AccountRoutesOptions): AccountRoutes {
  const { store, sessions, audit, limiter } = options;
  const warn = options.warn ?? (() => undefined);
  const secure = options.scheme === 'https:';

  async function write(record: AccountAuditRecord): Promise<boolean> {
    try {
      await audit.record(record);
      return true;
    } catch (error) {
      warn(`[帳號登入] 稽核紀錄寫不進去：${String(error)}`);
      return false;
    }
  }

  async function login(request: Request, method: LoginMethod): Promise<Response> {
    const decision = limiter.take();
    if (!decision.allowed) {
      if (decision.firstRejection) {
        await write({ event: 'login', outcome: 'failure', method, reason: 'rate_limited' });
      }
      return plain(429, 'too many attempts', { 'retry-after': String(limiter.windowSeconds) });
    }
    const secretKey = method === 'password' ? 'password' : 'token';
    const fields = await readFields(request, ['id', secretKey] as const);
    const authority = requestAuthority(request.headers);
    if (fields === undefined || authority === undefined) {
      await write({ event: 'login', outcome: 'failure', method, reason: 'bad_request' });
      return json(400, { error: 'bad_request' });
    }
    const id = fields.id;
    const secret = (fields as Record<string, string>)[secretKey] as string;
    const result: AuthResult =
      method === 'password'
        ? await store.authenticate(id, secret)
        : await store.redeemResetToken(id, secret);
    const existing = store.get(id) !== undefined;

    if (result.kind === 'rejected') {
      const records: AccountAuditRecord[] = [];
      if (result.reason !== 'locked' && result.reason !== 'disabled' && result.unlocked) {
        records.push({ event: 'unlock', id, how: result.unlocked });
      }
      records.push({
        event: 'login',
        outcome: 'failure',
        method,
        reason: result.reason,
        ...(existing && { id }),
      });
      if ('lockedNow' in result && result.lockedNow === true) {
        const lockedUntil = store.get(id)?.lockedUntil;
        records.push({ event: 'lock', id, ...(lockedUntil != null && { lockedUntil }) });
      }
      for (const record of records) {
        if (!(await write(record))) return plain(500, 'audit unavailable');
      }
      return unauthorized();
    }

    if (result.unlocked !== undefined) {
      if (!(await write({ event: 'unlock', id: result.id, how: result.unlocked }))) {
        return plain(500, 'audit unavailable');
      }
    }
    const issued = sessions.issue(
      authority,
      { id: result.id, mustChangePassword: result.mustChangePassword },
      secure,
    );
    if (issued === undefined) return plain(503, 'too many open logins', { 'retry-after': '60' });
    const recorded = await write({
      event: 'login',
      outcome: 'success',
      method,
      id: result.id,
      loginId: issued.loginId,
    });
    if (!recorded) {
      sessions.revoke(issued.loginId);
      return plain(500, 'audit unavailable');
    }
    return json(
      200,
      { id: result.id, role: result.role, mustChangePassword: result.mustChangePassword },
      { 'set-cookie': issued.setCookie },
    );
  }

  async function changePassword(request: Request): Promise<Response> {
    const current = sessions.resolve(request.headers);
    if (current === undefined) return unauthorized();
    if (!roleMayReach(current.role, PASSWORD_PATH)) return forbidden();
    const fields = await readFields(request, ['password'] as const);
    if (fields === undefined) return json(400, { error: 'bad_request' });
    const result = await store.setPassword(current.accountId, fields.password);
    if (!result.ok) {
      return result.reason === 'unknown_account'
        ? unauthorized()
        : json(400, { error: result.reason });
    }
    sessions.passwordChanged(current.accountId, current.loginId);
    const recorded = await write({
      event: 'password_change',
      id: current.accountId,
      loginId: current.loginId,
    });
    return recorded ? json(200, { ok: true }) : plain(500, 'audit unavailable');
  }

  async function logout(request: Request): Promise<Response> {
    const current = sessions.resolve(request.headers);
    const authority = requestAuthority(request.headers);
    if (current !== undefined) sessions.revoke(current.loginId);
    const cleared: Record<string, string> =
      authority === undefined ? {} : { 'set-cookie': sessions.clearCookie(authority, secure) };
    if (
      current !== undefined &&
      !(await write({ event: 'logout', id: current.accountId, loginId: current.loginId }))
    ) {
      return plain(500, 'audit unavailable', cleared);
    }
    return json(200, { ok: true }, cleared);
  }

  function forbidden(): Response {
    return json(403, { error: 'forbidden' });
  }

  async function recordChange(record: AccountAuditRecord, response: Response): Promise<Response> {
    return (await write(record)) ? response : plain(500, 'audit unavailable');
  }

  function listAccounts(request: Request, actor: AccountPrincipal): Response {
    const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (mediaType !== 'application/json') {
      return plain(415, 'content type must be application/json');
    }
    const body: AccountListResponse = {
      accounts: store.summaries().filter((account) => mayManage(actor.role, account.role)),
    };
    return json(200, body);
  }

  async function createAccount(request: Request, actor: AccountPrincipal): Promise<Response> {
    const fields = await readFields(request, ['id', 'role', 'password'] as const);
    if (fields === undefined || !isRole(fields.role)) return json(400, { error: 'bad_request' });
    if (!mayManage(actor.role, fields.role)) return forbidden();
    const created = await store.create({
      id: fields.id,
      role: fields.role,
      password: fields.password,
      mustChangePassword: true,
    });
    if (!created.ok)
      return json(created.reason === 'exists' ? 409 : 400, { error: created.reason });
    return recordChange(
      {
        event: 'account_create',
        id: fields.id,
        role: fields.role,
        by: actor.accountId,
        byLoginId: actor.loginId,
      },
      json(200, { ok: true }),
    );
  }

  async function act(
    request: Request,
    actor: AccountPrincipal,
    target: { readonly id: string; readonly action: AccountAction },
  ): Promise<Response> {
    if (request.method !== 'POST') return plain(405, 'method not allowed', { allow: 'POST' });
    if ((await readFields(request, [] as const)) === undefined) {
      return json(400, { error: 'bad_request' });
    }
    const account = store.get(target.id);
    if (account === undefined) return json(404, { error: 'not_found' });
    if (target.id === actor.accountId || !mayManage(actor.role, account.role)) return forbidden();
    const by = { id: target.id, by: actor.accountId, byLoginId: actor.loginId };
    if (target.action === 'reset-token') {
      const token = await store.issueResetToken(target.id);
      const expiresAt = store.get(target.id)?.resetToken?.expiresAt;
      if (token === null || expiresAt === undefined) return json(404, { error: 'not_found' });
      const body: ResetTokenResponse = { token, expiresAt };
      return recordChange({ event: 'reset_token_issue', expiresAt, ...by }, json(200, body));
    }
    const disable = target.action === 'disable';
    if (!(await store.setDisabled(target.id, disable))) return json(404, { error: 'not_found' });
    return recordChange(
      { event: disable ? 'account_disable' : 'account_enable', ...by },
      json(200, { ok: true }),
    );
  }

  async function manage(request: Request, pathname: string): Promise<Response> {
    const actor = sessions.authenticate(request.headers);
    if (actor === undefined) return unauthorized();
    if (!roleMayReach(actor.role, pathname)) return forbidden();
    if (pathname === ACCOUNTS_PATH) {
      if (request.method === 'GET') return listAccounts(request, actor);
      if (request.method === 'POST') return createAccount(request, actor);
      return plain(405, 'method not allowed', { allow: 'GET, POST' });
    }
    const target = parseAccountActionPath(pathname);
    return target === undefined ? plain(404, 'not found') : act(request, actor, target);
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
      if (pathname === ACCOUNTS_PATH || pathname.startsWith(`${ACCOUNTS_PATH}/`)) {
        return manage(request, pathname);
      }
      if (request.method !== 'POST') return plain(405, 'method not allowed', { allow: 'POST' });
      switch (pathname) {
        case LOGIN_PATH:
          return login(request, 'password');
        case TOKEN_LOGIN_PATH:
          return login(request, 'token');
        case PASSWORD_PATH:
          return changePassword(request);
        case LOGOUT_PATH:
          return logout(request);
        default:
          return plain(404, 'not found');
      }
    },
  };
}
