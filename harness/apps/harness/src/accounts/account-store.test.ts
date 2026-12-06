/**
 * 帳號簿的行為：存的是雜湊、密碼規則、失敗鎖定、重設符記、閒置停用，以及每個數值都從設定讀。
 */

import { createHash } from 'node:crypto';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDirs } from '../temp-dirs.testkit.js';
import type { AccountPolicyConfig } from '../settings/account-policy.js';
import { ACCOUNTS_FILE } from './account-file.js';
import { DAY, HOUR, MINUTE, fakeClock, testPolicy } from './account.fixture.js';
import { AccountStore } from './account-store.js';

const { tempDir } = useTempDirs();
const posixOnly = it.skipIf(process.platform === 'win32');

const PASSWORD = 'alice-password-01';
const NEXT = 'alice-password-02';

function setup(overrides: Partial<AccountPolicyConfig> = {}) {
  const file = join(tempDir('nexus-accounts-'), ACCOUNTS_FILE);
  const clock = fakeClock();
  const policy = testPolicy(overrides);
  const open = () => AccountStore.load(file, { policy, now: clock.now });
  return { file, clock, policy, open, store: open() };
}

async function withAlice(overrides: Partial<AccountPolicyConfig> = {}) {
  const rig = setup(overrides);
  expect(await rig.store.create({ id: 'alice', role: 'user', password: PASSWORD })).toEqual({
    ok: true,
  });
  return rig;
}

describe('落盤', () => {
  it('檔裡找不到明文密碼；是 0600；重開讀得回來', async () => {
    const { file, open } = await withAlice();
    const text = readFileSync(file, 'utf8');
    expect(text).not.toContain(PASSWORD);
    expect(text).toContain('scrypt$');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const reopened = open();
    expect(reopened.get('alice')?.role).toBe('user');
    expect(await reopened.authenticate('alice', PASSWORD)).toMatchObject({ kind: 'ok' });
  });

  it('改密碼、重設符記之後，舊明文與新明文與符記明文都不在檔裡', async () => {
    const { file, store } = await withAlice();
    const token = (await store.issueResetToken('alice')) as string;
    expect(await store.setPassword('alice', NEXT)).toEqual({ ok: true });
    const text = readFileSync(file, 'utf8');
    for (const secret of [PASSWORD, NEXT, token]) expect(text).not.toContain(secret);
  });

  posixOnly('既有的檔權限過寬：載入拋', async () => {
    const { file, policy } = await withAlice();
    chmodSync(file, 0o644);
    expect(() => AccountStore.load(file, { policy })).toThrow(/chmod 600/u);
  });

  it('寫檔失敗：整筆沒發生，記憶體裡的帳號簿不變', async () => {
    const { file, store } = await withAlice();
    chmodSync(file, 0o600);
    const dir = join(file, '..');
    if (process.platform === 'win32') return;
    chmodSync(dir, 0o500);
    try {
      await expect(store.create({ id: 'bob', role: 'user', password: PASSWORD })).rejects.toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(store.get('bob')).toBeUndefined();
    expect(store.size).toBe(1);
  });
});

describe('建帳號與密碼規則', () => {
  it('11 碼拒絕、12 碼通過', async () => {
    const { store } = setup();
    expect(await store.create({ id: 'bob', role: 'user', password: 'x'.repeat(11) })).toEqual({
      ok: false,
      reason: 'too_short',
    });
    expect(store.size).toBe(0);
    expect(await store.create({ id: 'bob', role: 'user', password: 'x'.repeat(12) })).toEqual({
      ok: true,
    });
  });

  it('id 格式不對與重複都拒', async () => {
    const { store } = await withAlice();
    expect(await store.create({ id: 'Alice', role: 'user', password: PASSWORD })).toEqual({
      ok: false,
      reason: 'invalid_id',
    });
    expect(await store.create({ id: 'alice', role: 'user', password: PASSWORD })).toEqual({
      ok: false,
      reason: 'exists',
    });
  });

  it('改密碼：跟目前這一次與前 3 次任一次相同被拒，再往前的就通過', async () => {
    const { store } = await withAlice();
    const [p2, p3, p4, p5] = [
      'alice-password-02',
      'alice-password-03',
      'alice-password-04',
      'alice-password-05',
    ] as const;
    for (const next of [p2, p3, p4])
      expect(await store.setPassword('alice', next)).toEqual({ ok: true });
    for (const reused of [p4, p3, p2, PASSWORD]) {
      expect(await store.setPassword('alice', reused)).toEqual({ ok: false, reason: 'reused' });
    }
    expect(store.get('alice')?.passwordHashes).toHaveLength(4);
    expect(await store.setPassword('alice', p5)).toEqual({ ok: true });
    expect(store.get('alice')?.passwordHashes).toHaveLength(4);
    expect(await store.setPassword('alice', PASSWORD)).toEqual({ ok: true });
  });

  it('改密碼太短被拒；不存在的帳號回 unknown_account', async () => {
    const { store } = await withAlice();
    expect(await store.setPassword('alice', 'short')).toEqual({ ok: false, reason: 'too_short' });
    expect(await store.setPassword('nobody', NEXT)).toEqual({
      ok: false,
      reason: 'unknown_account',
    });
  });

  it('改完密碼：新的能登入、舊的不能', async () => {
    const { store } = await withAlice();
    await store.setPassword('alice', NEXT);
    expect(await store.authenticate('alice', NEXT)).toMatchObject({ kind: 'ok' });
    expect(await store.authenticate('alice', PASSWORD)).toEqual({
      kind: 'rejected',
      reason: 'invalid_credentials',
    });
  });
});

describe('登入與失敗鎖定', () => {
  it('成功：回角色、記最近登入時間', async () => {
    const { store, clock } = await withAlice();
    clock.advance(HOUR);
    expect(await store.authenticate('alice', PASSWORD)).toEqual({
      kind: 'ok',
      id: 'alice',
      role: 'user',
      mustChangePassword: false,
    });
    expect(store.get('alice')?.lastLoginAt).toBe(clock.now());
  });

  it('不存在的帳號與密碼錯是同一種拒絕', async () => {
    const { store } = await withAlice();
    const unknown = await store.authenticate('nobody', PASSWORD);
    const wrong = await store.authenticate('alice', 'wrong-password-1');
    expect(unknown).toEqual({ kind: 'rejected', reason: 'invalid_credentials' });
    expect(wrong).toEqual(unknown);
  });

  it('連續失敗 5 次後，第 6 次密碼對也被拒；15 分鐘後恢復', async () => {
    const { store, clock } = await withAlice();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect(await store.authenticate('alice', 'wrong-password-1')).toEqual({
        kind: 'rejected',
        reason: 'invalid_credentials',
        ...(attempt === 5 && { lockedNow: true }),
      });
    }
    const lockedAt = clock.now();
    expect(await store.authenticate('alice', PASSWORD)).toEqual({
      kind: 'rejected',
      reason: 'locked',
      lockedUntil: lockedAt + 15 * MINUTE,
    });
    clock.advance(15 * MINUTE - 1);
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({ reason: 'locked' });
    clock.advance(1);
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({ kind: 'ok' });
  });

  it('鎖著的時候再試不延長鎖定', async () => {
    const { store, clock } = await withAlice();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await store.authenticate('alice', 'wrong-password-1');
    }
    const until = store.get('alice')?.lockedUntil;
    clock.advance(5 * MINUTE);
    await store.authenticate('alice', 'wrong-password-1');
    expect(store.get('alice')?.lockedUntil).toBe(until);
  });

  it('成功登入把失敗計數歸零：4 次失敗、1 次成功、再 4 次失敗都不鎖', async () => {
    const { store } = await withAlice();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await store.authenticate('alice', 'wrong-password-1');
    }
    expect(store.get('alice')?.failedAttempts).toBe(4);
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({ kind: 'ok' });
    expect(store.get('alice')?.failedAttempts).toBe(0);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await store.authenticate('alice', 'wrong-password-1');
    }
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({ kind: 'ok' });
  });

  it('鎖定撐過重開：計數與到期時間在檔裡', async () => {
    const { store, open } = await withAlice();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await store.authenticate('alice', 'wrong-password-1');
    }
    expect(await open().authenticate('alice', PASSWORD)).toMatchObject({ reason: 'locked' });
  });

  it('併發的失敗登入不漏數：5 個同時送出就鎖', async () => {
    const { store } = await withAlice();
    await Promise.all(
      Array.from({ length: 5 }, () => store.authenticate('alice', 'wrong-password-1')),
    );
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({ reason: 'locked' });
  });
});

describe('重設符記', () => {
  it('只能用一次；用過之後帳號要先改密碼，改完才解除', async () => {
    const { store } = await withAlice();
    const token = (await store.issueResetToken('alice')) as string;
    expect(await store.redeemResetToken('alice', token)).toEqual({
      kind: 'ok',
      id: 'alice',
      role: 'user',
      mustChangePassword: true,
    });
    expect(await store.redeemResetToken('alice', token)).toEqual({
      kind: 'rejected',
      reason: 'invalid_credentials',
    });
    expect(store.get('alice')?.mustChangePassword).toBe(true);
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({
      kind: 'ok',
      mustChangePassword: true,
    });
    expect(await store.setPassword('alice', NEXT)).toEqual({ ok: true });
    expect(await store.authenticate('alice', NEXT)).toMatchObject({
      kind: 'ok',
      mustChangePassword: false,
    });
  });

  it('只存 sha256：檔裡的值等於測試自己算的雜湊', async () => {
    const { store, file } = await withAlice();
    const token = (await store.issueResetToken('alice')) as string;
    const stored = JSON.parse(readFileSync(file, 'utf8')) as {
      accounts: { resetToken: { hash: string } }[];
    };
    expect(stored.accounts[0]?.resetToken.hash).toBe(
      createHash('sha256').update(token).digest('hex'),
    );
  });

  it('過期就失效：24 小時整還在，之後不能用', async () => {
    const { store, clock } = await withAlice();
    const early = (await store.issueResetToken('alice')) as string;
    clock.advance(24 * HOUR - 1);
    expect(await store.redeemResetToken('alice', early)).toMatchObject({ kind: 'ok' });
    const late = (await store.issueResetToken('alice')) as string;
    clock.advance(24 * HOUR);
    expect(await store.redeemResetToken('alice', late)).toEqual({
      kind: 'rejected',
      reason: 'invalid_credentials',
    });
  });

  it('錯的符記、別人的符記、沒發過符記都拒；再發一個會蓋掉前一個', async () => {
    const { store } = await withAlice();
    await store.create({ id: 'bob', role: 'user', password: PASSWORD });
    expect(await store.redeemResetToken('alice', 'whatever')).toMatchObject({ kind: 'rejected' });
    const first = (await store.issueResetToken('alice')) as string;
    const bobs = (await store.issueResetToken('bob')) as string;
    expect(await store.redeemResetToken('alice', bobs)).toMatchObject({ kind: 'rejected' });
    const second = (await store.issueResetToken('alice')) as string;
    expect(await store.redeemResetToken('alice', first)).toMatchObject({ kind: 'rejected' });
    expect(await store.redeemResetToken('alice', second)).toMatchObject({ kind: 'ok' });
    expect(await store.issueResetToken('nobody')).toBeNull();
  });

  it('符記登入解開鎖定與失敗計數；改密碼會作廢還沒用的符記', async () => {
    const { store } = await withAlice();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await store.authenticate('alice', 'wrong-password-1');
    }
    const token = (await store.issueResetToken('alice')) as string;
    expect(await store.redeemResetToken('alice', token)).toMatchObject({ kind: 'ok' });
    expect(store.get('alice')).toMatchObject({ failedAttempts: 0, lockedUntil: null });
    const unused = (await store.issueResetToken('alice')) as string;
    await store.setPassword('alice', NEXT);
    expect(await store.redeemResetToken('alice', unused)).toMatchObject({ kind: 'rejected' });
  });
});

describe('閒置與停用', () => {
  it('超過 90 天沒登入就停用，剛好 90 天還沒；登入會重新計時', async () => {
    const { store, clock } = await withAlice();
    clock.advance(90 * DAY);
    expect(store.isDisabled('alice')).toBe(false);
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({ kind: 'ok' });
    clock.advance(90 * DAY);
    expect(store.isDisabled('alice')).toBe(false);
    clock.advance(1);
    expect(store.isDisabled('alice')).toBe(true);
    expect(await store.authenticate('alice', PASSWORD)).toEqual({
      kind: 'rejected',
      reason: 'disabled',
    });
  });

  it('停用的帳號連重設符記也不收；不存在的帳號算停用', async () => {
    const { store, clock } = await withAlice();
    const token = (await store.issueResetToken('alice')) as string;
    clock.advance(91 * DAY);
    expect(await store.redeemResetToken('alice', token)).toMatchObject({ kind: 'rejected' });
    expect(store.isDisabled('nobody')).toBe(true);
  });

  it('檔裡 disabled 旗標為真：登入一律 disabled，密碼對也一樣', async () => {
    const { file, policy, clock } = await withAlice();
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { accounts: { disabled: boolean }[] };
    (stored.accounts[0] as { disabled: boolean }).disabled = true;
    writeFileSync(file, JSON.stringify(stored), { mode: 0o600 });
    const store = AccountStore.load(file, { policy, now: clock.now });
    expect(await store.authenticate('alice', PASSWORD)).toEqual({
      kind: 'rejected',
      reason: 'disabled',
    });
  });
});

describe('密碼效期', () => {
  it('預設不強制更換：十年後登入照樣不要求改', async () => {
    const { store, clock } = await withAlice({ idleDisableDays: 100_000 });
    clock.advance(3650 * DAY);
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({
      kind: 'ok',
      mustChangePassword: false,
    });
  });

  it('設了 30 天：第 30 天整還行，過了要先改；改完重新計', async () => {
    const { store, clock } = await withAlice({ passwordMaxAgeDays: 30 });
    clock.advance(30 * DAY);
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({
      mustChangePassword: false,
    });
    clock.advance(1);
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({ mustChangePassword: true });
    await store.setPassword('alice', NEXT);
    expect(await store.authenticate('alice', NEXT)).toMatchObject({ mustChangePassword: false });
  });
});

describe('每個數值都從設定讀：改設定的值，結果跟著變', () => {
  it('minPasswordLength', async () => {
    const { store } = setup({ minPasswordLength: 20 });
    expect(await store.create({ id: 'bob', role: 'user', password: 'x'.repeat(19) })).toMatchObject(
      {
        reason: 'too_short',
      },
    );
    expect(await store.create({ id: 'bob', role: 'user', password: 'x'.repeat(20) })).toEqual({
      ok: true,
    });
    const short = setup({ minPasswordLength: 6 });
    expect(await short.store.create({ id: 'bob', role: 'user', password: 'x'.repeat(6) })).toEqual({
      ok: true,
    });
  });

  it('passwordHistoryDepth', async () => {
    const one = await withAlice({ passwordHistoryDepth: 1 });
    await one.store.setPassword('alice', NEXT);
    expect(await one.store.setPassword('alice', PASSWORD)).toEqual({ ok: false, reason: 'reused' });
    await one.store.setPassword('alice', 'alice-password-03');
    expect(one.store.get('alice')?.passwordHashes).toHaveLength(2);
    expect(await one.store.setPassword('alice', PASSWORD)).toEqual({ ok: true });
    const five = await withAlice({ passwordHistoryDepth: 5 });
    for (const next of ['02', '03', '04', '05', '06']) {
      await five.store.setPassword('alice', `alice-password-${next}`);
    }
    expect(await five.store.setPassword('alice', PASSWORD)).toEqual({
      ok: false,
      reason: 'reused',
    });
  });

  it('lockoutThreshold 與 lockoutMinutes', async () => {
    const { store, clock } = await withAlice({ lockoutThreshold: 2, lockoutMinutes: 3 });
    await store.authenticate('alice', 'wrong-password-1');
    await store.authenticate('alice', 'wrong-password-1');
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({
      reason: 'locked',
      lockedUntil: clock.now() + 3 * MINUTE,
    });
    clock.advance(3 * MINUTE);
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({ kind: 'ok' });
  });

  it('resetTokenTtlHours', async () => {
    const { store, clock } = await withAlice({ resetTokenTtlHours: 1 });
    const token = (await store.issueResetToken('alice')) as string;
    clock.advance(HOUR);
    expect(await store.redeemResetToken('alice', token)).toMatchObject({ kind: 'rejected' });
  });

  it('idleDisableDays', async () => {
    const { store, clock } = await withAlice({ idleDisableDays: 7 });
    clock.advance(7 * DAY + 1);
    expect(store.isDisabled('alice')).toBe(true);
  });

  it('scryptCost：新雜湊用設定的 cost', async () => {
    const { store } = await withAlice({ scryptCost: 2048 });
    expect(store.get('alice')?.passwordHashes[0]?.split('$')[1]).toBe('2048');
  });
});

describe('鎖定與解鎖的轉換（稽核據此記一筆）', () => {
  it('第 5 次失敗帶 lockedNow；鎖到期之後第一次被碰到帶 unlocked: expired', async () => {
    const { store, clock } = await withAlice();
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expect(await store.authenticate('alice', 'wrong-password-1')).not.toHaveProperty('lockedNow');
    }
    expect(await store.authenticate('alice', 'wrong-password-1')).toHaveProperty('lockedNow', true);
    expect(await store.authenticate('alice', PASSWORD)).not.toHaveProperty('lockedNow');
    clock.advance(15 * MINUTE);
    expect(await store.authenticate('alice', PASSWORD)).toMatchObject({
      kind: 'ok',
      unlocked: 'expired',
    });
    expect(await store.authenticate('alice', PASSWORD)).not.toHaveProperty('unlocked');
  });

  it('重設符記解開還在生效的鎖，帶 unlocked: token', async () => {
    const { store } = await withAlice();
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await store.authenticate('alice', 'wrong-password-1');
    }
    const token = (await store.issueResetToken('alice')) as string;
    expect(await store.redeemResetToken('alice', token)).toMatchObject({
      kind: 'ok',
      unlocked: 'token',
    });
  });
});

describe('別的行程改了帳號檔', () => {
  it('serve 開著時命令列建的帳號，下一次動帳號簿不會被蓋掉', async () => {
    const { store, open } = await withAlice();
    const other = open();
    expect(await other.create({ id: 'bob', role: 'user', password: 'bob-password-0001' })).toEqual({
      ok: true,
    });
    expect(store.get('bob')).toBeUndefined();
    await store.authenticate('alice', 'wrong-password-1');
    expect(store.get('bob')?.role).toBe('user');
    expect(open().get('bob')?.role).toBe('user');
    expect(await store.authenticate('bob', 'bob-password-0001')).toMatchObject({ kind: 'ok' });
  });
});
