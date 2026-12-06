/**
 * 密碼雜湊與規則。期望值用測試自己的 `scryptSync` 重算，不拿 `hashPassword` 的輸出比它自己。
 */

import { scryptSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { TEST_SCRYPT_COST } from './account.fixture.js';
import { checkPasswordRules, hashPassword, isEncodedHash, verifyPassword } from './password.js';

const RULES = { minPasswordLength: 12, passwordHistoryDepth: 3 };

describe('hashPassword', () => {
  it('輸出是 scrypt 字串，鹽與雜湊能用獨立的 scryptSync 重算出來', async () => {
    const hash = await hashPassword('correct horse battery', TEST_SCRYPT_COST);
    const [scheme, cost, r, p, salt, key] = hash.split('$') as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    expect(scheme).toBe('scrypt');
    expect([cost, r, p]).toEqual([String(TEST_SCRYPT_COST), '8', '1']);
    const expected = scryptSync('correct horse battery', Buffer.from(salt, 'base64url'), 32, {
      N: Number(cost),
      r: Number(r),
      p: Number(p),
    });
    expect(key).toBe(expected.toString('base64url'));
    expect(hash).not.toContain('correct horse battery');
  });

  it('同一個密碼兩次的雜湊不同（有加鹽）', async () => {
    const [first, second] = await Promise.all([
      hashPassword('same password 1', TEST_SCRYPT_COST),
      hashPassword('same password 1', TEST_SCRYPT_COST),
    ]);
    expect(first).not.toBe(second);
  });
});

describe('verifyPassword', () => {
  it('對的密碼過、錯的不過', async () => {
    const hash = await hashPassword('correct horse battery', TEST_SCRYPT_COST);
    expect(await verifyPassword('correct horse battery', hash)).toBe(true);
    expect(await verifyPassword('correct horse batterz', hash)).toBe(false);
    expect(await verifyPassword('', hash)).toBe(false);
  });

  it('雜湊字串自帶參數：換一個 cost 產生的舊雜湊照樣驗得過', async () => {
    const old = await hashPassword('old cost password', 2048);
    expect(await verifyPassword('old cost password', old)).toBe(true);
  });

  it('格式不對的雜湊字串一律不過，不拋', async () => {
    for (const bad of ['', 'plain', 'scrypt$1$8$1$AA$BB', 'bcrypt$x']) {
      expect(await verifyPassword('anything at all', bad)).toBe(false);
    }
  });
});

describe('isEncodedHash', () => {
  it('認得 hashPassword 的輸出，不認得其他', async () => {
    expect(isEncodedHash(await hashPassword('some password 12', TEST_SCRYPT_COST))).toBe(true);
    expect(isEncodedHash('hunter2hunter2')).toBe(false);
    expect(isEncodedHash(42)).toBe(false);
  });
});

describe('checkPasswordRules', () => {
  it('11 碼拒絕、12 碼通過；長度算碼位', async () => {
    expect(await checkPasswordRules('a'.repeat(11), [], RULES)).toBe('too_short');
    expect(await checkPasswordRules('a'.repeat(12), [], RULES)).toBeNull();
    expect(await checkPasswordRules('密'.repeat(11), [], RULES)).toBe('too_short');
    expect(await checkPasswordRules('😀'.repeat(12), [], RULES)).toBeNull();
  });

  it('跟目前這一次與前 3 次任一次相同就拒，再往前的不算', async () => {
    const hashes = await Promise.all(
      [
        'first-password-1',
        'second-password-2',
        'third-password-3',
        'fourth-password-4',
        'fifth-password-5',
      ].map((password) => hashPassword(password, TEST_SCRYPT_COST)),
    );
    const recent = [hashes[4], hashes[3], hashes[2], hashes[1], hashes[0]] as string[];
    expect(await checkPasswordRules('fifth-password-5', recent, RULES)).toBe('reused');
    expect(await checkPasswordRules('fourth-password-4', recent, RULES)).toBe('reused');
    expect(await checkPasswordRules('third-password-3', recent, RULES)).toBe('reused');
    expect(await checkPasswordRules('second-password-2', recent, RULES)).toBe('reused');
    expect(await checkPasswordRules('first-password-1', recent, RULES)).toBeNull();
  });

  it('規則值來自參數：最短長度與歷史深度一改，結果跟著變', async () => {
    const hashes = [
      await hashPassword('third-password-3', TEST_SCRYPT_COST),
      await hashPassword('second-password-2', TEST_SCRYPT_COST),
      await hashPassword('first-password-1', TEST_SCRYPT_COST),
    ];
    expect(
      await checkPasswordRules('a'.repeat(8), [], { ...RULES, minPasswordLength: 8 }),
    ).toBeNull();
    expect(await checkPasswordRules('a'.repeat(12), [], { ...RULES, minPasswordLength: 13 })).toBe(
      'too_short',
    );
    expect(
      await checkPasswordRules('first-password-1', hashes, { ...RULES, passwordHistoryDepth: 1 }),
    ).toBeNull();
    expect(
      await checkPasswordRules('first-password-1', hashes, { ...RULES, passwordHistoryDepth: 2 }),
    ).toBe('reused');
  });
});
