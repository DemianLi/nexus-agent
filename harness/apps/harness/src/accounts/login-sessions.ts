/**
 * 帳號登入會話：一次登入一筆，住在前台行程的記憶體裡；cookie 只帶帳號 id 與這次登入的 id。
 *
 * - **會話表**：鍵是登入 id（16 bytes 隨機），值是 `{ accountId, issuedAt, lastSeen, mustChangePassword }`。閒置逾時、登入最長時間、登出作廢、
 *   改密碼時作廢同一個帳號的其他登入，都只有這張表一個擁有者。**serve 重開，所有人要重登**（可逆的預設；cookie 簽章的密鑰還在，但表是空的，
 *   cookie 對不到任何登入）。
 * - **cookie**：`a1.<body>.<HMAC-SHA256>`，body 是 `{ version, kind: 'account', authority, accountId, loginId, issuedAt, expiresAt }`。
 *   屬性照 `browser-auth.ts` 的 token cookie：`HttpOnly`、`SameSite=Strict`、`Path=/`、host-only、authority 綁進簽章；名字是另一個前綴，
 *   跟 token 換到的 cookie、嵌入 cookie 並存。
 * - **簽章分域**：簽章用瀏覽器會話那一把密鑰衍生出的帳號專用子鑰（同 `embed/session.ts`），版本標籤也不同（`a1`，token cookie 是 `v1`）。
 *   客戶端可以把任何 cookie 的值放到任何名字底下，所以兩邊都不能互相驗過：帳號 cookie 放在 token cookie 的名字下，標籤與簽章都對不上，驗不過，
 *   不會變成擁有者。
 * - **每次驗都回頭問帳號簿**：帳號不在了、被停用、或是閒置停用，這次登入立刻失效；角色取帳號簿現在的值。
 * - **必須改密碼的登入**：{@link LoginSessions.resolve} 照樣認得它（改密碼與登出要靠它認人），
 *   但 {@link LoginSessions.authenticate} 不給身分，所以其他路由一律當作沒登入。
 *
 * @module
 */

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
/** 一台 serve 同時開著的登入上限：擋住有人重複登入把記憶體撐大。 */
export const MAX_OPEN_LOGINS = 10_000;

/** 設定值（`settings/account-session.ts`）換成毫秒。 */
export interface LoginSessionLimits {
  readonly idleTimeoutMinutes: number;
  readonly maxSessionHours: number;
}

/** 會話要回頭問的帳號簿（`AccountStore` 的子集）。 */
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

/** 驗過的一次登入。 */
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

  /**
   * @param secret - 瀏覽器會話密鑰（32 bytes，`browser-session-secret.ts`）；這裡只用它衍生的子鑰。
   * @param limits - 閒置逾時與登入最長時間。
   * @param accounts - 帳號簿。
   * @param now - 現在幾點；測試換成假時鐘。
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

  /** 現在開著的登入數。 */
  get size(): number {
    return this.#logins.size;
  }

  /**
   * 開一次登入。
   *
   * @param authority - 請求的 `Host`（`requestAuthority`）。
   * @param secure - 這個 listener 走 TLS 就加 `Secure`。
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

  /** 讓瀏覽器丟掉 cookie 的 `Set-Cookie`（登出用）。 */
  clearCookie(authority: string, secure: boolean): string {
    return `${cookieName(authority)}=; Max-Age=0; Path=/; Expires=${new Date(0).toUTCString()}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
  }

  /**
   * 驗請求帶的帳號 cookie，驗得過就算這一次活動（閒置計時重來）。
   *
   * @returns 驗過的登入（含必須改密碼的那種）；沒有、過期、被作廢、帳號不在或停用都是 `undefined`。
   */
  resolve(headers: Headers): ResolvedLogin | undefined {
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
      this.#logins.delete(payload.loginId);
      return undefined;
    }
    const account = this.#accounts.get(login.accountId);
    if (account === undefined || this.#accounts.isDisabled(login.accountId)) {
      this.#logins.delete(payload.loginId);
      return undefined;
    }
    login.lastSeen = now;
    return {
      accountId: account.id,
      role: account.role,
      loginId: payload.loginId,
      mustChangePassword: login.mustChangePassword,
    };
  }

  /** wire 的 `WireAuth`：驗過而且不是「必須改密碼」的登入才給身分。 */
  authenticate(headers: Headers): AccountPrincipal | undefined {
    const login = this.resolve(headers);
    if (login === undefined || login.mustChangePassword) return undefined;
    return {
      kind: 'account',
      accountId: login.accountId,
      role: login.role,
      loginId: login.loginId,
    };
  }

  /** 作廢一次登入（登出）。 */
  revoke(loginId: string): void {
    this.#logins.delete(loginId);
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
        this.#logins.delete(loginId);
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

  /** 順手清掉過期與閒置過頭的登入：表裡只有還活著的。 */
  #sweep(now: number): void {
    for (const [loginId, login] of this.#logins) {
      if (now >= login.issuedAt + this.#maxAgeMs || now - login.lastSeen >= this.#idleMs) {
        this.#logins.delete(loginId);
      }
    }
  }
}
