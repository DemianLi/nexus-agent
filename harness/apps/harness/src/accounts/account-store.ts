/**
 * 帳號簿：建帳號、登入、失敗鎖定、改密碼、重設符記、閒置停用。
 *
 * - **一個擁有者**：帳號簿在記憶體裡有一份，帳號檔（`account-file.ts`）是它的落盤。每次變更先在副本上做、整檔原子替換成功才換掉記憶體裡的；
 *   寫檔失敗就整筆沒發生。變更排隊執行，同一時間只有一個在改，所以併發的失敗登入不會漏數。
 * - **規則值全部來自 `policy`**（`../settings/account-policy.ts`），時間來自注入的 `now`。
 * - **不存在的 id 與密碼錯誤是同一種拒絕**，也花一次雜湊的時間。鎖定與停用的帳號例外：`locked`、`disabled` 直接回，不比對密碼，所以分得出帳號在不在。
 * - **鎖定**：連續失敗到門檻就鎖 `lockoutMinutes` 分鐘，鎖著時不比對密碼、也不再累計；到期自動恢復，成功登入把計數歸零。
 * - **重設符記**：一次性、有時效、只存 sha256。用它登入會清掉鎖定與失敗計數、並讓帳號處在「必須改密碼」，直到 {@link AccountStore.setPassword}。
 * - **閒置**：最後登入（沒登入過就是建立時間）距今超過 `idleDisableDays` 天算停用，是算出來的，不寫進檔；`disabled` 旗標是另一回事。
 *   停用的帳號連重設符記也不收。
 *
 * @module
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

import type { AccountSummary } from '@nexus/wire';

import { writeAtomic } from '../atomic-file.js';
import { USER_ID_PATTERN } from '../embed/identities.js';
import { PRIVATE_DIR_MODE } from '../owner-only.js';
import type { AccountPolicyConfig } from '../settings/account-policy.js';
import { loadAccountFile, serializeAccountFile } from './account-file.js';
import type { Account, AccountRole } from './account-file.js';
import { checkPasswordRules, hashPassword, verifyPassword } from './password.js';
import type { PasswordRejection } from './password.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const RESET_TOKEN_BYTES = 32;

/** {@link AccountStore.load} 的選項。 */
export interface AccountStoreOptions {
  readonly policy: AccountPolicyConfig;
  /** 毫秒時間戳；測試換成假時鐘。 */
  readonly now?: () => number;
}

/**
 * 這一次嘗試讓鎖定狀態變了：`lockedNow` 是這一次失敗把帳號鎖起來；`unlocked` 是這一次清掉了一個鎖
 * （`expired` 是時間到了、之後第一次被碰到；`token` 是重設符記登入解開還在生效的鎖）。稽核據此記鎖定與解鎖。
 */
export interface LockTransition {
  readonly lockedNow?: true;
  readonly unlocked?: 'expired' | 'token';
}

/** 登入與符記登入的結果。 */
export type AuthResult =
  | ({
      readonly kind: 'ok';
      readonly id: string;
      readonly role: AccountRole;
      readonly mustChangePassword: boolean;
    } & LockTransition)
  | ({ readonly kind: 'rejected'; readonly reason: 'invalid_credentials' } & LockTransition)
  | { readonly kind: 'rejected'; readonly reason: 'disabled' }
  | { readonly kind: 'rejected'; readonly reason: 'locked'; readonly lockedUntil: number };

export type CreateResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'invalid_id' | 'exists' | PasswordRejection };

export type SetPasswordResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'unknown_account' | PasswordRejection };

function fileSignature(file: string): string {
  try {
    const stats = statSync(file);
    return `${String(stats.mtimeMs)}:${String(stats.size)}:${String(stats.ino)}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return '';
    throw error;
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sameHex(left: string, right: string): boolean {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

export class AccountStore {
  readonly #file: string;
  readonly #policy: AccountPolicyConfig;
  readonly #now: () => number;
  #book: ReadonlyMap<string, Account>;
  #signature: string;
  #queue: Promise<unknown> = Promise.resolve();
  #decoy: Promise<string> | undefined;

  private constructor(
    file: string,
    book: ReadonlyMap<string, Account>,
    options: AccountStoreOptions,
  ) {
    this.#file = file;
    this.#book = book;
    this.#signature = fileSignature(file);
    this.#policy = options.policy;
    this.#now = options.now ?? Date.now;
  }

  /**
   * @param file - 帳號檔的絕對路徑（`<home>/accounts.json`）。檔不在是空的帳號簿。
   * @throws 權限過寬、壞檔、不認得的欄位（見 `account-file.ts`）。
   */
  static load(file: string, options: AccountStoreOptions): AccountStore {
    return new AccountStore(file, loadAccountFile(file), options);
  }

  get size(): number {
    return this.#book.size;
  }

  get(id: string): Account | undefined {
    return this.#book.get(id);
  }

  /** 停用旗標，或閒置超過 `idleDisableDays`。不存在的帳號算停用。 */
  isDisabled(id: string): boolean {
    const account = this.#book.get(id);
    return account === undefined || this.#disabled(account, this.#now());
  }

  /**
   * @param input.mustChangePassword - 第一次登入要不要先改密碼。管理員在網頁上建的帳號是 `true`：密碼是管理員給的。
   */
  async create(input: {
    readonly id: string;
    readonly role: AccountRole;
    readonly password: string;
    readonly mustChangePassword?: boolean;
  }): Promise<CreateResult> {
    return this.#exclusive(async () => {
      if (!USER_ID_PATTERN.test(input.id)) return { ok: false, reason: 'invalid_id' };
      if (this.#book.has(input.id)) return { ok: false, reason: 'exists' };
      const rejection = await checkPasswordRules(input.password, [], this.#policy);
      if (rejection !== null) return { ok: false, reason: rejection };
      const now = this.#now();
      await this.#commit({
        id: input.id,
        role: input.role,
        passwordHashes: [await hashPassword(input.password, this.#policy.scryptCost)],
        passwordChangedAt: now,
        mustChangePassword: input.mustChangePassword ?? false,
        failedAttempts: 0,
        lockedUntil: null,
        lastLoginAt: null,
        createdAt: now,
        disabled: false,
        resetToken: null,
      });
      return { ok: true };
    });
  }

  /** 帳號清單，照檔裡的順序。不帶密碼雜湊與符記雜湊。 */
  summaries(): AccountSummary[] {
    const now = this.#now();
    return [...this.#book.values()].map((account) => ({
      id: account.id,
      role: account.role,
      disabled: account.disabled,
      idle: this.#idle(account, now),
      lastLoginAt: account.lastLoginAt,
      createdAt: account.createdAt,
      hasPendingResetToken: account.resetToken !== null && now < account.resetToken.expiresAt,
    }));
  }

  /**
   * 設停用旗標。閒置算出來的停用不受它影響（{@link AccountStore.isDisabled}）。
   *
   * @returns 帳號不存在回 `false`。
   */
  async setDisabled(id: string, disabled: boolean): Promise<boolean> {
    return this.#exclusive(async () => {
      const account = this.#book.get(id);
      if (account === undefined) return false;
      if (account.disabled !== disabled) await this.#commit({ ...account, disabled });
      return true;
    });
  }

  async authenticate(id: string, password: string): Promise<AuthResult> {
    return this.#exclusive(async () => {
      const account = this.#book.get(id);
      if (account === undefined) return this.#invalidCredentials(password);
      const now = this.#now();
      if (this.#disabled(account, now)) return { kind: 'rejected', reason: 'disabled' };
      if (account.lockedUntil !== null && now < account.lockedUntil) {
        return { kind: 'rejected', reason: 'locked', lockedUntil: account.lockedUntil };
      }
      const expired: LockTransition = account.lockedUntil !== null ? { unlocked: 'expired' } : {};
      const current = account.passwordHashes[0] as string;
      if (!(await verifyPassword(password, current))) {
        const attempts = account.failedAttempts + 1;
        const locking = attempts >= this.#policy.lockoutThreshold;
        await this.#commit({
          ...account,
          failedAttempts: locking ? 0 : attempts,
          lockedUntil: locking ? now + this.#policy.lockoutMinutes * MINUTE_MS : null,
        });
        return {
          kind: 'rejected',
          reason: 'invalid_credentials',
          ...expired,
          ...(locking && { lockedNow: true as const }),
        };
      }
      await this.#commit({ ...account, failedAttempts: 0, lockedUntil: null, lastLoginAt: now });
      return {
        kind: 'ok',
        id: account.id,
        role: account.role,
        mustChangePassword: account.mustChangePassword || this.#passwordExpired(account, now),
        ...expired,
      };
    });
  }

  /**
   * 發一個重設符記，蓋掉帳號上原有的。
   *
   * @returns 明文符記（只有這一次拿得到，帳號檔只存雜湊）；帳號不存在回 `null`。
   */
  async issueResetToken(id: string): Promise<string | null> {
    return this.#exclusive(async () => {
      const account = this.#book.get(id);
      if (account === undefined) return null;
      const token = randomBytes(RESET_TOKEN_BYTES).toString('base64url');
      await this.#commit({
        ...account,
        resetToken: {
          hash: hashToken(token),
          expiresAt: this.#now() + this.#policy.resetTokenTtlHours * HOUR_MS,
        },
      });
      return token;
    });
  }

  /** 用重設符記登入。成功就用掉符記，帳號處在「必須改密碼」。 */
  async redeemResetToken(id: string, token: string): Promise<AuthResult> {
    return this.#exclusive(async () => {
      const account = this.#book.get(id);
      const now = this.#now();
      const stored = account?.resetToken ?? null;
      const matches = sameHex(hashToken(token), stored?.hash ?? hashToken(''));
      if (account === undefined || stored === null || !matches || now >= stored.expiresAt) {
        return { kind: 'rejected', reason: 'invalid_credentials' };
      }
      if (this.#disabled(account, now)) return { kind: 'rejected', reason: 'disabled' };
      const unlocked: LockTransition =
        account.lockedUntil !== null
          ? { unlocked: now < account.lockedUntil ? 'token' : 'expired' }
          : {};
      await this.#commit({
        ...account,
        resetToken: null,
        mustChangePassword: true,
        failedAttempts: 0,
        lockedUntil: null,
        lastLoginAt: now,
      });
      return {
        kind: 'ok',
        id: account.id,
        role: account.role,
        mustChangePassword: true,
        ...unlocked,
      };
    });
  }

  /**
   * 設新密碼：過規則才換，清掉「必須改密碼」與待用的符記。不驗舊密碼，呼叫的路由要先確認是誰。
   */
  async setPassword(id: string, password: string): Promise<SetPasswordResult> {
    return this.#exclusive(async () => {
      const account = this.#book.get(id);
      if (account === undefined) return { ok: false, reason: 'unknown_account' };
      const rejection = await checkPasswordRules(password, account.passwordHashes, this.#policy);
      if (rejection !== null) return { ok: false, reason: rejection };
      const fresh = await hashPassword(password, this.#policy.scryptCost);
      await this.#commit({
        ...account,
        passwordHashes: [fresh, ...account.passwordHashes].slice(
          0,
          this.#policy.passwordHistoryDepth + 1,
        ),
        passwordChangedAt: this.#now(),
        mustChangePassword: false,
        resetToken: null,
      });
      return { ok: true };
    });
  }

  #disabled(account: Account, now: number): boolean {
    return account.disabled || this.#idle(account, now);
  }

  #idle(account: Account, now: number): boolean {
    const lastActive = account.lastLoginAt ?? account.createdAt;
    return now - lastActive > this.#policy.idleDisableDays * DAY_MS;
  }

  #passwordExpired(account: Account, now: number): boolean {
    const maxAgeDays = this.#policy.passwordMaxAgeDays;
    return maxAgeDays !== null && now - account.passwordChangedAt > maxAgeDays * DAY_MS;
  }

  async #invalidCredentials(password: string): Promise<AuthResult> {
    this.#decoy ??= hashPassword(
      randomBytes(RESET_TOKEN_BYTES).toString('hex'),
      this.#policy.scryptCost,
    );
    await verifyPassword(password, await this.#decoy);
    return { kind: 'rejected', reason: 'invalid_credentials' };
  }

  async #commit(account: Account): Promise<void> {
    this.#refresh();
    const next = new Map(this.#book);
    next.set(account.id, account);
    await mkdir(dirname(this.#file), { recursive: true, mode: PRIVATE_DIR_MODE });
    await writeAtomic(this.#file, serializeAccountFile(next));
    this.#book = next;
    this.#signature = fileSignature(this.#file);
  }

  #refresh(): void {
    const current = fileSignature(this.#file);
    if (current === this.#signature) return;
    this.#book = loadAccountFile(this.#file);
    this.#signature = current;
  }

  #exclusive<T>(task: () => Promise<T>): Promise<T> {
    const guarded = (): Promise<T> => {
      this.#refresh();
      return task();
    };
    const run = this.#queue.then(guarded, guarded);
    this.#queue = run.catch(() => undefined);
    return run;
  }
}
