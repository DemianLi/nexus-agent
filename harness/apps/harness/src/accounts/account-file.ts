/**
 * 帳號檔：形狀、解析與載入。
 *
 * - **檔**：`<home>/accounts.json`，`0600`，整檔原子替換（`account-store.ts`）。不認得的欄位一律拒。
 * - **形狀**：`{ "version": 1, "accounts": [Account] }`。時間一律是毫秒時間戳；沒有明文密碼，只有雜湊字串。
 * - **載入**（{@link loadAccountFile}）：檔不在是空的帳號簿（nexus 自己管這份檔，第一次寫入才建）；
 *   權限過寬、不是一般檔案、太大、讀不了、不合規都拋。
 * - **訊息只指名檔與第幾筆**：不印 id 與任何雜湊。
 *
 * @module
 */

import { readFileSync, statSync } from 'node:fs';

import { ACCOUNT_ROLES } from '@nexus/wire';
import type { AccountRole } from '@nexus/wire';

import { USER_ID_PATTERN } from '../embed/identities.js';
import { isRecord } from '../is-record.js';
import { assertOwnerOnlyMode } from '../owner-only.js';
import { isEncodedHash } from './password.js';

/** 帳號檔在 harness home 底下的檔名。 */
export const ACCOUNTS_FILE = 'accounts.json';

/** 帳號檔大小的上限（位元組）。 */
export const MAX_ACCOUNTS_FILE_BYTES = 16 * 1024 * 1024;

const FILE_VERSION = 1;
const FILE_LABEL = '帳號檔';
const TOKEN_HASH_PATTERN = /^[0-9a-f]{64}$/u;

/** 一般使用者、買方管理員、開發者管理員。 */
export { ACCOUNT_ROLES } from '@nexus/wire';
export type { AccountRole } from '@nexus/wire';

/** 待用的重設符記：只存雜湊。 */
export interface ResetTokenRecord {
  readonly hash: string;
  readonly expiresAt: number;
}

/**
 * 一個帳號。`passwordHashes` 新的在前、第一個是目前的密碼，其餘是前幾次的。
 * `lockedUntil` 為 `null` 是沒鎖；`lastLoginAt` 為 `null` 是從沒登入過。
 */
export interface Account {
  readonly id: string;
  readonly role: AccountRole;
  readonly passwordHashes: readonly string[];
  readonly passwordChangedAt: number;
  readonly mustChangePassword: boolean;
  readonly failedAttempts: number;
  readonly lockedUntil: number | null;
  readonly lastLoginAt: number | null;
  readonly createdAt: number;
  readonly disabled: boolean;
  readonly resetToken: ResetTokenRecord | null;
}

const ACCOUNT_KEYS = [
  'id',
  'role',
  'passwordHashes',
  'passwordChangedAt',
  'mustChangePassword',
  'failedAttempts',
  'lockedUntil',
  'lastLoginAt',
  'createdAt',
  'disabled',
  'resetToken',
] as const;

function hasExactKeys(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isRole(value: unknown): value is AccountRole {
  return typeof value === 'string' && (ACCOUNT_ROLES as readonly string[]).includes(value);
}

function parseResetToken(value: unknown): ResetTokenRecord | null | undefined {
  if (value === null) return null;
  if (!isRecord(value) || !hasExactKeys(value, ['hash', 'expiresAt'])) return undefined;
  const { hash, expiresAt } = value;
  if (typeof hash !== 'string' || !TOKEN_HASH_PATTERN.test(hash) || !isTimestamp(expiresAt)) {
    return undefined;
  }
  return { hash, expiresAt };
}

/**
 * @returns 帳號簿（id → 帳號），保留檔裡的順序。
 * @throws 不合規：訊息指名檔與第幾筆（從 1 數），不帶值。
 */
export function parseAccountFile(file: string, text: string): Map<string, Account> {
  const fail = (detail: string): Error => new Error(`${FILE_LABEL} ${file} ${detail}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw fail('不是合法的 JSON。');
  }
  if (!isRecord(parsed) || !hasExactKeys(parsed, ['version', 'accounts'])) {
    throw fail('頂層要剛好是 { "version", "accounts" } 兩個欄位。');
  }
  if (parsed.version !== FILE_VERSION) throw fail(`的 version 要是 ${String(FILE_VERSION)}。`);
  if (!Array.isArray(parsed.accounts)) throw fail('的 accounts 要是陣列。');
  const book = new Map<string, Account>();
  parsed.accounts.forEach((entry: unknown, index) => {
    const at = `第 ${String(index + 1)} 筆`;
    if (!isRecord(entry) || !hasExactKeys(entry, ACCOUNT_KEYS)) {
      throw fail(`${at}的欄位要剛好是 ${ACCOUNT_KEYS.join('、')}。`);
    }
    const { id, role, passwordHashes, resetToken } = entry;
    if (typeof id !== 'string' || !USER_ID_PATTERN.test(id)) {
      throw fail(`${at}的 id 要是小寫英數開頭、只含小寫英數與 . _ -、最長 64 字。`);
    }
    if (book.has(id)) throw fail(`${at}的 id 與前面的筆重複。`);
    if (!isRole(role)) throw fail(`${at}的 role 不是 ${ACCOUNT_ROLES.join('、')} 之一。`);
    if (
      !Array.isArray(passwordHashes) ||
      passwordHashes.length === 0 ||
      !passwordHashes.every(isEncodedHash)
    ) {
      throw fail(`${at}的 passwordHashes 要是至少一個 scrypt 雜湊字串的陣列。`);
    }
    for (const key of ['passwordChangedAt', 'createdAt'] as const) {
      if (!isTimestamp(entry[key])) throw fail(`${at}的 ${key} 要是毫秒時間戳。`);
    }
    for (const key of ['lockedUntil', 'lastLoginAt'] as const) {
      if (entry[key] !== null && !isTimestamp(entry[key])) {
        throw fail(`${at}的 ${key} 要是毫秒時間戳或 null。`);
      }
    }
    const attempts = entry.failedAttempts;
    if (typeof attempts !== 'number' || !Number.isSafeInteger(attempts) || attempts < 0) {
      throw fail(`${at}的 failedAttempts 要是非負整數。`);
    }
    for (const key of ['mustChangePassword', 'disabled'] as const) {
      if (typeof entry[key] !== 'boolean') throw fail(`${at}的 ${key} 要是布林值。`);
    }
    const token = parseResetToken(resetToken);
    if (token === undefined) throw fail(`${at}的 resetToken 要是 null 或 { hash, expiresAt }。`);
    book.set(id, {
      id,
      role,
      passwordHashes: [...passwordHashes],
      passwordChangedAt: entry.passwordChangedAt as number,
      mustChangePassword: entry.mustChangePassword as boolean,
      failedAttempts: attempts,
      lockedUntil: entry.lockedUntil as number | null,
      lastLoginAt: entry.lastLoginAt as number | null,
      createdAt: entry.createdAt as number,
      disabled: entry.disabled as boolean,
      resetToken: token,
    });
  });
  return book;
}

/** 帳號簿寫成檔的內容。 */
export function serializeAccountFile(book: ReadonlyMap<string, Account>): string {
  return `${JSON.stringify({ version: FILE_VERSION, accounts: [...book.values()] }, null, 2)}\n`;
}

/**
 * 讀帳號檔。
 *
 * @throws 權限過寬、不是一般檔案、太大、讀不了、不合規。
 */
export function loadAccountFile(file: string): Map<string, Account> {
  let stats;
  try {
    stats = statSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return new Map();
    throw error;
  }
  assertOwnerOnlyMode(FILE_LABEL, file, stats.mode);
  if (!stats.isFile()) throw new Error(`${FILE_LABEL} ${file} 不是一般檔案。`);
  if (stats.size > MAX_ACCOUNTS_FILE_BYTES) {
    throw new Error(`${FILE_LABEL} ${file} 超過 ${String(MAX_ACCOUNTS_FILE_BYTES)} 位元組。`);
  }
  return parseAccountFile(file, readFileSync(file, 'utf8'));
}
