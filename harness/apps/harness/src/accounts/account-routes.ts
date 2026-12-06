import { json, plain, readJsonObject } from '../embed/http.js';
import { requestAuthority } from '../browser-auth.js';
import { isTrustedWireRequest } from '../request-trust.js';
import type { AccountAudit, AccountAuditRecord, LoginMethod } from './account-audit.js';
import type { AccountStore, AuthResult } from './account-store.js';
import type { LoginRateLimit } from './login-rate-limit.js';
import type { LoginSessions } from './login-sessions.js';

export const LOGIN_PATH = '/auth/login';
export const TOKEN_LOGIN_PATH = '/auth/token-login';
export const PASSWORD_PATH = '/auth/password';
export const LOGOUT_PATH = '/auth/logout';

const AUTH_PATHS: ReadonlySet<string> = new Set([
  LOGIN_PATH,
  TOKEN_LOGIN_PATH,
  PASSWORD_PATH,
  LOGOUT_PATH,
]);

export function isAccountAuthPath(pathname: string): boolean {
  return AUTH_PATHS.has(pathname);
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
      if (request.method !== 'POST') return plain(405, 'method not allowed', { allow: 'POST' });
      const { pathname } = new URL(request.url);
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
