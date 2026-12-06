/**
 * 密碼的雜湊、比對與規則。只用 `node:crypto`。
 *
 * - **雜湊字串**：`scrypt$<N>$<r>$<p>$<鹽 base64url>$<雜湊 base64url>`。參數跟著字串走，所以調 `scryptCost` 不會讓舊密碼失效。
 *   `r`、`p`、鹽與輸出長度是這個格式的一部分，不是規則值。
 * - **比對**：`timingSafeEqual`，兩邊長度由格式固定。
 * - **規則**：長度與「不與最近幾次相同」。規則值由呼叫端從 `account-policy` 設定帶進來。
 *
 * @module
 */

import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
const SCRYPT_MAX_MEMORY_FACTOR = 256;

const HASH_PATTERN = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/u;

interface ParsedHash {
  readonly cost: number;
  readonly r: number;
  readonly p: number;
  readonly salt: Buffer;
  readonly key: Buffer;
}

function deriveKey(password: string, salt: Buffer, cost: number, r: number, p: number) {
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(
      password.normalize('NFKC'),
      salt,
      KEY_BYTES,
      { N: cost, r, p, maxmem: SCRYPT_MAX_MEMORY_FACTOR * cost * r },
      (error, key) => {
        if (error) reject(error);
        else resolve(key);
      },
    );
  });
}

function parseHash(encoded: string): ParsedHash | null {
  const match = HASH_PATTERN.exec(encoded);
  if (match === null) return null;
  const [, costText, rText, pText, saltText, keyText] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const cost = Number(costText);
  const r = Number(rText);
  const p = Number(pText);
  const salt = Buffer.from(saltText, 'base64url');
  const key = Buffer.from(keyText, 'base64url');
  const sane =
    cost >= 2 &&
    (cost & (cost - 1)) === 0 &&
    cost <= 2 ** 22 &&
    r >= 1 &&
    r <= 32 &&
    p >= 1 &&
    p <= 16;
  if (!sane || salt.length !== SALT_BYTES || key.length !== KEY_BYTES) return null;
  return { cost, r, p, salt, key };
}

/** 帳號檔裡的雜湊字串長得對不對（不驗密碼）。 */
export function isEncodedHash(value: unknown): value is string {
  return typeof value === 'string' && parseHash(value) !== null;
}

/**
 * @param cost - scrypt `N`，來自設定的 `scryptCost`。
 * @returns 帶鹽、帶參數的雜湊字串。
 */
export async function hashPassword(password: string, cost: number): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveKey(password, salt, cost, SCRYPT_R, SCRYPT_P);
  return `scrypt$${String(cost)}$${String(SCRYPT_R)}$${String(SCRYPT_P)}$${salt.toString('base64url')}$${key.toString('base64url')}`;
}

/**
 * 常數時間比對。字串不合格式時照樣花一次雜湊的時間再回 `false`，讓錯誤的格式量不出來。
 */
export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const parsed = parseHash(encoded);
  if (parsed === null) {
    await deriveKey(password, randomBytes(SALT_BYTES), 1024, SCRYPT_R, SCRYPT_P);
    return false;
  }
  const key = await deriveKey(password, parsed.salt, parsed.cost, parsed.r, parsed.p);
  return timingSafeEqual(key, parsed.key);
}

/** 密碼規則用到的值。 */
export interface PasswordRules {
  readonly minPasswordLength: number;
  readonly passwordHistoryDepth: number;
}

export type PasswordRejection = 'too_short' | 'reused';

/**
 * 檢查新密碼。長度算 Unicode 碼位，不是 UTF-16 單位。
 *
 * @param recentHashes - 最近的雜湊，新的在前、含目前這一次；只看前 `passwordHistoryDepth` 個。
 * @returns `null` 是通過。
 */
export async function checkPasswordRules(
  password: string,
  recentHashes: readonly string[],
  rules: PasswordRules,
): Promise<PasswordRejection | null> {
  if ([...password].length < rules.minPasswordLength) return 'too_short';
  for (const hash of recentHashes.slice(0, rules.passwordHistoryDepth)) {
    if (await verifyPassword(password, hash)) return 'reused';
  }
  return null;
}
