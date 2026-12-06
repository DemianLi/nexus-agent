/**
 * 帳號檔的形狀、解析與載入。
 */

import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDirs } from '../temp-dirs.testkit.js';
import {
  ACCOUNTS_FILE,
  loadAccountFile,
  parseAccountFile,
  serializeAccountFile,
} from './account-file.js';
import { TEST_SCRYPT_COST } from './account.fixture.js';
import { hashPassword } from './password.js';

const { tempDir } = useTempDirs();
const posixOnly = it.skipIf(process.platform === 'win32');

async function validAccount(overrides: Record<string, unknown> = {}) {
  return {
    id: 'alice',
    role: 'user',
    passwordHashes: [await hashPassword('alice-password-1', TEST_SCRYPT_COST)],
    passwordChangedAt: 1,
    mustChangePassword: false,
    failedAttempts: 0,
    lockedUntil: null,
    lastLoginAt: null,
    createdAt: 1,
    disabled: false,
    resetToken: null,
    ...overrides,
  };
}

function fileWith(content: unknown, mode = 0o600): string {
  const file = join(tempDir('nexus-accounts-'), ACCOUNTS_FILE);
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), { mode });
  chmodSync(file, mode);
  return file;
}

describe('載入', () => {
  it('合規的檔：照原樣讀回，順序不變', async () => {
    const body = {
      version: 1,
      accounts: [await validAccount(), await validAccount({ id: 'bob', role: 'buyer-admin' })],
    };
    const book = loadAccountFile(fileWith(body));
    expect([...book.keys()]).toEqual(['alice', 'bob']);
    expect(book.get('bob')?.role).toBe('buyer-admin');
  });

  it('serialize 再 parse 回到同一份', async () => {
    const book = parseAccountFile(
      'f',
      JSON.stringify({ version: 1, accounts: [await validAccount()] }),
    );
    expect(parseAccountFile('f', serializeAccountFile(book))).toEqual(book);
  });

  it('檔不在：空的帳號簿', () => {
    expect(loadAccountFile(join(tempDir('nexus-accounts-'), ACCOUNTS_FILE)).size).toBe(0);
  });

  posixOnly('權限過寬：拋，訊息帶 chmod 600', async () => {
    const file = fileWith({ version: 1, accounts: [await validAccount()] }, 0o644);
    expect(() => loadAccountFile(file)).toThrow(/其他使用者讀得到.*chmod 600/su);
  });

  posixOnly('權限過寬的判斷在讀內容之前：壞檔加寬權限，報的是權限', () => {
    const file = fileWith('not json', 0o640);
    expect(() => loadAccountFile(file)).toThrow(/其他使用者讀得到/u);
  });

  it('壞檔：不是 JSON、頂層不對、version 不對', () => {
    expect(() => loadAccountFile(fileWith('{oops'))).toThrow(/不是合法的 JSON/u);
    expect(() => loadAccountFile(fileWith({ accounts: [] }))).toThrow(/剛好是/u);
    expect(() => loadAccountFile(fileWith({ version: 2, accounts: [] }))).toThrow(/version/u);
    expect(() => loadAccountFile(fileWith({ version: 1, accounts: {} }))).toThrow(
      /accounts 要是陣列/u,
    );
  });

  it('不是一般檔案：拋', () => {
    const dir = tempDir('nexus-accounts-');
    const asDir = join(dir, ACCOUNTS_FILE);
    mkdirSync(asDir, { mode: 0o700 });
    expect(() => loadAccountFile(asDir)).toThrow(/不是一般檔案/u);
  });
});

describe('不認得的欄位與不合規的值', () => {
  const bad: readonly [string, Record<string, unknown>, RegExp][] = [
    ['多一個欄位', { extra: 1 }, /第 1 筆.*欄位/u],
    ['id 格式不對', { id: 'Alice' }, /第 1 筆的 id/u],
    ['role 不認得', { role: 'root' }, /第 1 筆的 role/u],
    ['passwordHashes 放了明文', { passwordHashes: ['alice-password-1'] }, /passwordHashes/u],
    ['passwordHashes 是空的', { passwordHashes: [] }, /passwordHashes/u],
    ['時間戳是字串', { createdAt: 'yesterday' }, /createdAt/u],
    ['lockedUntil 不是時間戳也不是 null', { lockedUntil: false }, /lockedUntil/u],
    ['failedAttempts 是負數', { failedAttempts: -1 }, /failedAttempts/u],
    ['disabled 不是布林', { disabled: 'no' }, /disabled/u],
    [
      'resetToken 多一個欄位',
      { resetToken: { hash: 'a'.repeat(64), expiresAt: 1, plain: 'x' } },
      /resetToken/u,
    ],
    [
      'resetToken 的 hash 不是 sha256 十六進位',
      { resetToken: { hash: 'zz', expiresAt: 1 } },
      /resetToken/u,
    ],
  ];

  it.each(bad)('%s：載入拋，訊息指名第幾筆、不帶值', async (_name, overrides, pattern) => {
    const entry = await validAccount(overrides);
    const error = (() => {
      try {
        loadAccountFile(fileWith({ version: 1, accounts: [entry] }));
        return null;
      } catch (caught) {
        return caught as Error;
      }
    })();
    expect(error?.message).toMatch(pattern);
    expect(error?.message).not.toContain('alice-password-1');
  });

  it('少一個欄位也拒', async () => {
    const { disabled: _drop, ...rest } = await validAccount();
    expect(() => loadAccountFile(fileWith({ version: 1, accounts: [rest] }))).toThrow(/第 1 筆/u);
  });

  it('id 重複：拋，指名第 2 筆', async () => {
    const body = { version: 1, accounts: [await validAccount(), await validAccount()] };
    expect(() => loadAccountFile(fileWith(body))).toThrow(/第 2 筆的 id 與前面的筆重複/u);
  });
});
