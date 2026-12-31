import { createHash, createHmac, randomBytes } from 'node:crypto';

import {
  cookieValue,
  decodeSignedCookie,
  encodeBase64Url,
  requestAuthority,
} from '../browser-auth.js';
import { isRecord } from '../is-record.js';
import type { AccountPrincipal } from '../wire-principal.js';
import type { Account, AccountRole } from './account-file.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const COOKIE_PREFIX = 'nexus-acct-';
const COOKIE_TAG = 'a1';
const COOKIE_PAYLOAD_VERSION = 1;
const KEY_LABEL = 'nexus-account-session-cookie-v1';
const LOGIN_ID_BYTES = 16;
const LOGIN_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/u;
export const MAX_OPEN_LOGINS = 10_000;

export interface LoginSessionLimits {
  readonly idleTimeoutMinutes: number;
  readonly maxSessionHours: number;
}

export interface AccountLookup {
  get(id: string): Account | undefined;
  isDisabled(id: string): boolean;
}

interface LoginRecord {
  readonly accountId: string;
  readonly authority: string;
  readonly issuedAt: number;
  lastSeen: number;
  mustChangePassword: boolean;
}

interface CookiePayload {
  readonly version: typeof COOKIE_PAYLOAD_VERSION;
  readonly kind: 'account';
  readonly authority: string;
  readonly accountId: string;
  readonly loginId: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface ResolvedLogin {
  readonly accountId: string;
  readonly role: AccountRole;
  readonly loginId: string;
  readonly mustChangePassword: boolean;
}

function cookieName(authority: string): string {
  return COOKIE_PREFIX + encodeBase64Url(createHash('sha256').update(authority).digest());
}

export class LoginSessions {
  readonly #key: Buffer;
  readonly #idleMs: number;
  readonly #maxAgeMs: number;
  readonly #accounts: AccountLookup;
  readonly #now: () => number;
  readonly #logins = new Map<string, LoginRecord>();
  readonly #revoked = new Set<(loginId: string) => void>();

  /**
   * @param secret - 瀏覽器會話密鑰（32 bytes，`browser-session-secret.ts`）；這裡只用它衍生的子鑰。
   */
  constructor(
    secret: Buffer,
    limits: LoginSessionLimits,
    accounts: AccountLookup,
    now: () => number = Date.now,
  ) {
    this.#key = createHmac('sha256', secret).update(KEY_LABEL).digest();
    this.#idleMs = limits.idleTimeoutMinutes * MINUTE_MS;
    this.#maxAgeMs = limits.maxSessionHours * HOUR_MS;
    this.#accounts = accounts;
    this.#now = now;
  }

  #sign(body: string): Buffer {
    return createHmac('sha256', this.#key).update(body).digest();
  }

  get size(): number {
    return this.#logins.size;
  }

  /**
   * @returns `Set-Cookie` 的值與這次登入的 id；表滿了回 `undefined`。
   */
  issue(
    authority: string,
    account: { readonly id: string; readonly mustChangePassword: boolean },
    secure: boolean,
  ): { readonly setCookie: string; readonly loginId: string } | undefined {
    const now = this.#now();
    this.#sweep(now);
    if (this.#logins.size >= MAX_OPEN_LOGINS) return undefined;
    const loginId = encodeBase64Url(randomBytes(LOGIN_ID_BYTES));
    this.#logins.set(loginId, {
      accountId: account.id,
      authority,
      issuedAt: now,
      lastSeen: now,
      mustChangePassword: account.mustChangePassword,
    });
    const expiresAt = now + this.#maxAgeMs;
    const payload: CookiePayload = {
      version: COOKIE_PAYLOAD_VERSION,
      kind: 'account',
      authority,
      accountId: account.id,
      loginId,
      issuedAt: now,
      expiresAt,
    };
    const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'));
    const value = `${COOKIE_TAG}.${body}.${encodeBase64Url(this.#sign(body))}`;
    const maxAge = Math.floor(this.#maxAgeMs / 1000);
    return {
      setCookie: `${cookieName(authority)}=${value}; Max-Age=${String(maxAge)}; Path=/; Expires=${new Date(expiresAt).toUTCString()}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`,
      loginId,
    };
  }

  clearCookie(authority: string, secure: boolean): string {
    return `${cookieName(authority)}=; Max-Age=0; Path=/; Expires=${new Date(0).toUTCString()}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  }

  /**
   * 驗請求帶的帳號 cookie，驗得過就算這一次活動（閒置計時重來）。
   *
   * @param options.activity - `false`：照樣驗，但不算活動。給網頁自己定時送的請求用。
   * @returns 驗過的登入（含必須改密碼的那種）；沒有、過期、被作廢、帳號不在或停用都是 `undefined`。
   */
  resolve(
    headers: Headers,
    options: { readonly activity?: boolean } = {},
  ): ResolvedLogin | undefined {
    const authority = requestAuthority(headers);
    const raw = headers.get('cookie') ?? undefined;
    if (authority === undefined || raw === undefined) return undefined;
    const value = cookieValue(raw, cookieName(authority));
    if (value === undefined) return undefined;
    const payload = this.#decode(value);
    if (payload === undefined || payload.authority !== authority) return undefined;
    const now = this.#now();
    const login = this.#logins.get(payload.loginId);
    if (login === undefined || login.accountId !== payload.accountId) return undefined;
    if (
      login.authority !== authority ||
      now >= login.issuedAt + this.#maxAgeMs ||
      now >= payload.expiresAt ||
      now - login.lastSeen >= this.#idleMs
    ) {
      this.#drop(payload.loginId);
      return undefined;
    }
    const account = this.#accounts.get(login.accountId);
    if (account === undefined || this.#accounts.isDisabled(login.accountId)) {
      this.#drop(payload.loginId);
      return undefined;
    }
    if (options.activity !== false) login.lastSeen = now;
    return {
      accountId: account.id,
      role: account.role,
      loginId: payload.loginId,
      mustChangePassword: login.mustChangePassword,
    };
  }

  /** wire 的 `WireAuth`：驗過而且不是「必須改密碼」的登入才給身分。`options` 同 {@link LoginSessions.resolve}。 */
  authenticate(
    headers: Headers,
    options: { readonly activity?: boolean } = {},
  ): AccountPrincipal | undefined {
    const login = this.resolve(headers, options);
    if (login === undefined || login.mustChangePassword) return undefined;
    return {
      kind: 'account',
      accountId: login.accountId,
      role: login.role,
      loginId: login.loginId,
    };
  }

  revoke(loginId: string): void {
    this.#drop(loginId);
  }

  /** 帳號停用：它的登入全部作廢，重新啟用之後舊 cookie 也不復活。 */
  revokeAccount(accountId: string): void {
    for (const [loginId, login] of this.#logins) {
      if (login.accountId === accountId) this.#drop(loginId);
    }
  }

  /**
   * 登入紀錄從表上刪掉的那一刻叫 `listener`，不分原因（登出、作廢、停用、發現逾時）。
   *
   * @returns 取消訂閱。
   */
  onRevoked(listener: (loginId: string) => void): () => void {
    this.#revoked.add(listener);
    return () => {
      this.#revoked.delete(listener);
    };
  }

  /**
   * 請求帶的帳號 cookie 是哪一次登入：只驗簽章與這台的 authority，不看登入表、不算活動。
   */
  loginIdOf(headers: Headers): string | undefined {
    const authority = requestAuthority(headers);
    const raw = headers.get('cookie') ?? undefined;
    if (authority === undefined || raw === undefined) return undefined;
    const value = cookieValue(raw, cookieName(authority));
    if (value === undefined) return undefined;
    const payload = this.#decode(value);
    return payload?.authority === authority ? payload.loginId : undefined;
  }

  /**
   * 改完密碼：同一個帳號的其他登入全部作廢，這一次保留並解除「必須改密碼」。
   *
   * @returns 被作廢的登入數。
   */
  passwordChanged(accountId: string, keepLoginId: string): number {
    let revoked = 0;
    for (const [loginId, login] of this.#logins) {
      if (login.accountId !== accountId) continue;
      if (loginId === keepLoginId) {
        login.mustChangePassword = false;
      } else {
        this.#drop(loginId);
        revoked += 1;
      }
    }
    return revoked;
  }

  #decode(value: string): CookiePayload | undefined {
    const decoded = decodeSignedCookie(value, COOKIE_TAG, (body) => this.#sign(body));
    if (
      !isRecord(decoded) ||
      decoded.version !== COOKIE_PAYLOAD_VERSION ||
      decoded.kind !== 'account' ||
      typeof decoded.authority !== 'string' ||
      typeof decoded.accountId !== 'string' ||
      typeof decoded.loginId !== 'string' ||
      !LOGIN_ID_PATTERN.test(decoded.loginId) ||
      !Number.isSafeInteger(decoded.issuedAt) ||
      !Number.isSafeInteger(decoded.expiresAt)
    ) {
      return undefined;
    }
    return decoded as unknown as CookiePayload;
  }

  #sweep(now: number): void {
    for (const [loginId, login] of this.#logins) {
      if (now >= login.issuedAt + this.#maxAgeMs || now - login.lastSeen >= this.#idleMs) {
        this.#drop(loginId);
      }
    }
  }

  #drop(loginId: string): void {
    if (!this.#logins.delete(loginId)) return;
    for (const listener of this.#revoked) listener(loginId);
  }
}
