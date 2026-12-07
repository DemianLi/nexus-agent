import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { Account } from './account-file.js';
import { HOUR, MINUTE, fakeClock } from './account.fixture.js';
import { LoginSessions } from './login-sessions.js';

const SECRET = Buffer.alloc(32, 5);
const HOST = 'localhost:8787';

function account(id: string, overrides: Partial<Account> = {}): Account {
  return {
    id,
    role: 'user',
    passwordHashes: ['scrypt$x'],
    passwordChangedAt: 0,
    mustChangePassword: false,
    failedAttempts: 0,
    lockedUntil: null,
    lastLoginAt: null,
    createdAt: 0,
    disabled: false,
    resetToken: null,
    ...overrides,
  };
}

function rig(accounts: Account[] = [account('alice')], start?: number) {
  const clock = fakeClock(start);
  const book = new Map(accounts.map((entry) => [entry.id, entry]));
  const disabled = new Set<string>();
  const sessions = new LoginSessions(
    SECRET,
    { idleTimeoutMinutes: 30, maxSessionHours: 12 },
    { get: (id) => book.get(id), isDisabled: (id) => disabled.has(id) || !book.has(id) },
    clock.now,
  );
  const headers = (cookie: string): Headers => new Headers({ host: HOST, cookie });
  const login = (id = 'alice', mustChangePassword = false) => {
    const issued = sessions.issue(HOST, { id, mustChangePassword }, false);
    if (issued === undefined) throw new Error('issue failed');
    return { ...issued, cookie: issued.setCookie.split(';', 1)[0] as string };
  };
  return { clock, sessions, headers, login, book, disabled };
}

describe('LoginSessions', () => {
  it('發出的 cookie 驗得過，身分帶帳號 id、角色與這次登入的 id', () => {
    const { sessions, headers, login } = rig();
    const { cookie, loginId } = login();
    expect(sessions.authenticate(headers(cookie))).toEqual({
      kind: 'account',
      accountId: 'alice',
      role: 'user',
      loginId,
    });
  });

  it('cookie 屬性：HttpOnly、SameSite=Strict、host-only、Path=/、12 小時；TLS 才加 Secure', () => {
    const { sessions } = rig();
    const plain = sessions.issue(HOST, { id: 'alice', mustChangePassword: false }, false);
    const tls = sessions.issue(HOST, { id: 'alice', mustChangePassword: false }, true);
    expect(plain?.setCookie).toMatch(
      /; Max-Age=43200; Path=\/; Expires=.*; HttpOnly; SameSite=Strict$/u,
    );
    expect(plain?.setCookie).not.toMatch(/Domain=|Secure/u);
    expect(tls?.setCookie).toMatch(/; Secure$/u);
  });

  it('閒置超過 30 分鐘失效；之前每次活動都讓計時重來', () => {
    const { sessions, headers, login, clock } = rig();
    const { cookie } = login();
    clock.advance(29 * MINUTE);
    expect(sessions.authenticate(headers(cookie))).toBeDefined();
    clock.advance(29 * MINUTE);
    expect(sessions.authenticate(headers(cookie))).toBeDefined();
    clock.advance(30 * MINUTE);
    expect(sessions.authenticate(headers(cookie))).toBeUndefined();
    clock.advance(-HOUR);
    expect(sessions.authenticate(headers(cookie))).toBeUndefined();
  });

  it('登入滿 12 小時就失效，就算一直有活動', () => {
    const { sessions, headers, login, clock } = rig();
    const { cookie } = login();
    for (let minutes = 0; minutes < 11 * 60; minutes += 20) {
      clock.advance(20 * MINUTE);
      expect(sessions.authenticate(headers(cookie))).toBeDefined();
    }
    clock.advance(29 * MINUTE);
    expect(sessions.authenticate(headers(cookie))).toBeDefined();
    clock.advance(29 * MINUTE);
    expect(sessions.authenticate(headers(cookie))).toBeDefined();
    clock.advance(3 * MINUTE);
    expect(sessions.authenticate(headers(cookie))).toBeUndefined();
  });

  it('登出（作廢）之後，同一顆 cookie 也失效', () => {
    const { sessions, headers, login } = rig();
    const { cookie, loginId } = login();
    sessions.revoke(loginId);
    expect(sessions.authenticate(headers(cookie))).toBeUndefined();
    expect(sessions.resolve(headers(cookie))).toBeUndefined();
  });

  it('serve 重開（表是空的）之後，舊 cookie 不認得', () => {
    const first = rig();
    const { cookie } = first.login();
    const second = rig();
    expect(second.sessions.resolve(second.headers(cookie))).toBeUndefined();
  });

  it('帳號被停用或不在了，這次登入立刻失效；角色取帳號簿現在的值', () => {
    const { sessions, headers, login, book, disabled } = rig();
    const { cookie } = login();
    book.set('alice', account('alice', { role: 'buyer-admin' }));
    expect(sessions.authenticate(headers(cookie))?.role).toBe('buyer-admin');
    disabled.add('alice');
    expect(sessions.authenticate(headers(cookie))).toBeUndefined();
  });

  it('必須改密碼的登入：resolve 認得，authenticate 不給身分', () => {
    const { sessions, headers, login } = rig();
    const { cookie, loginId } = login('alice', true);
    expect(sessions.resolve(headers(cookie))).toMatchObject({ mustChangePassword: true });
    expect(sessions.authenticate(headers(cookie))).toBeUndefined();
    sessions.passwordChanged('alice', loginId);
    expect(sessions.authenticate(headers(cookie))).toBeDefined();
  });

  it('改密碼作廢同一個帳號的其他登入，不動別的帳號', () => {
    const { sessions, headers, login } = rig([account('alice'), account('bob')]);
    const mine = login('alice');
    const other = login('alice');
    const bob = login('bob');
    expect(sessions.passwordChanged('alice', mine.loginId)).toBe(1);
    expect(sessions.authenticate(headers(mine.cookie))).toBeDefined();
    expect(sessions.authenticate(headers(other.cookie))).toBeUndefined();
    expect(sessions.authenticate(headers(bob.cookie))).toBeDefined();
  });

  it('authority 綁進簽章：別的 Host 帶同一顆 cookie 驗不過', () => {
    const { sessions, login } = rig();
    const { cookie } = login();
    const name = cookie.split('=', 1)[0] as string;
    const value = cookie.slice(name.length + 1);
    const elsewhere = new Headers({ host: 'other.example:8787', cookie: `${name}=${value}` });
    expect(sessions.resolve(elsewhere)).toBeUndefined();
  });

  it('被竄改的 cookie（body 或簽章）驗不過', () => {
    const { sessions, headers, login } = rig();
    const { cookie } = login();
    const [name, value] = [
      cookie.split('=', 1)[0] as string,
      cookie.slice(cookie.indexOf('=') + 1),
    ];
    const [tag, body, signature] = value.split('.') as [string, string, string];
    const forgedBody = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(body, 'base64url').toString()),
        accountId: 'bob',
      }),
    ).toString('base64url');
    expect(sessions.resolve(headers(`${name}=${tag}.${forgedBody}.${signature}`))).toBeUndefined();
    expect(
      sessions.resolve(headers(`${name}=${tag}.${body}.${signature.slice(1)}A`)),
    ).toBeUndefined();
  });

  it('簽章分域：同一份 body 直接用瀏覽器會話密鑰（不是帳號子鑰）簽，驗不過', () => {
    const { sessions, headers, login } = rig();
    const { cookie } = login();
    const name = cookie.split('=', 1)[0] as string;
    const [tag, body] = cookie.slice(name.length + 1).split('.') as [string, string, string];
    const rawSigned = createHmac('sha256', SECRET).update(body).digest('base64url');
    expect(sessions.resolve(headers(`${name}=${tag}.${body}.${rawSigned}`))).toBeUndefined();
  });

  describe('撤銷通知與 loginIdOf（#3845）', () => {
    function watch(sessions: LoginSessions): string[] {
      const revoked: string[] = [];
      sessions.onRevoked((loginId) => revoked.push(loginId));
      return revoked;
    }

    it('登出叫一次；同一個 id 再撤銷、不在表上的 id 不叫', () => {
      const { sessions, login } = rig();
      const revoked = watch(sessions);
      const { loginId } = login();
      sessions.revoke(loginId);
      sessions.revoke(loginId);
      sessions.revoke('nobody-at-all-xxxxxxxx');
      expect(revoked).toEqual([loginId]);
    });

    it('改密碼：同帳號別的登入叫，保留的與別的帳號不叫', () => {
      const { sessions, login } = rig([account('alice'), account('bob')]);
      const revoked = watch(sessions);
      const keep = login('alice');
      const stale = login('alice');
      login('bob');
      sessions.passwordChanged('alice', keep.loginId);
      expect(revoked).toEqual([stale.loginId]);
    });

    it('revokeAccount：那個帳號的每個登入都作廢、各叫一次，別的帳號不動', () => {
      const { sessions, headers, login } = rig([account('alice'), account('bob')]);
      const revoked = watch(sessions);
      const first = login('alice');
      const second = login('alice');
      const bob = login('bob');
      sessions.revokeAccount('alice');
      expect(revoked.sort()).toEqual([first.loginId, second.loginId].sort());
      expect(sessions.authenticate(headers(first.cookie))).toBeUndefined();
      expect(sessions.authenticate(headers(bob.cookie))).toBeDefined();
    });

    it('驗的時候發現逾時而刪掉的，也叫', () => {
      const { sessions, headers, login, clock } = rig();
      const revoked = watch(sessions);
      const { cookie, loginId } = login();
      clock.advance(31 * MINUTE);
      expect(sessions.authenticate(headers(cookie))).toBeUndefined();
      expect(revoked).toEqual([loginId]);
    });

    it('取消訂閱之後不再叫', () => {
      const { sessions, login } = rig();
      const revoked: string[] = [];
      const stop = sessions.onRevoked((loginId) => revoked.push(loginId));
      stop();
      sessions.revoke(login().loginId);
      expect(revoked).toEqual([]);
    });

    it('loginIdOf：撤銷之後照樣對得回是哪一次登入，也不算一次活動', () => {
      const { sessions, headers, login, clock } = rig();
      const { cookie, loginId } = login();
      clock.advance(20 * MINUTE);
      expect(sessions.loginIdOf(headers(cookie))).toBe(loginId);
      clock.advance(20 * MINUTE);
      expect(sessions.authenticate(headers(cookie))).toBeUndefined();
      expect(sessions.loginIdOf(headers(cookie))).toBe(loginId);
    });

    it('loginIdOf：沒 cookie、別台的 cookie、簽章不對、這台簽的值搬到別台的名字底下都是 undefined', () => {
      const { sessions, login } = rig();
      const { cookie } = login();
      expect(sessions.loginIdOf(new Headers({ host: HOST }))).toBeUndefined();
      expect(sessions.loginIdOf(new Headers({ cookie }))).toBeUndefined();
      expect(sessions.loginIdOf(new Headers({ host: 'other:1', cookie }))).toBeUndefined();
      const tampered = cookie.slice(0, -2) + (cookie.endsWith('AA') ? 'BB' : 'AA');
      expect(sessions.loginIdOf(new Headers({ host: HOST, cookie: tampered }))).toBeUndefined();
      const elsewhere = sessions.issue(
        'other:1',
        { id: 'alice', mustChangePassword: false },
        false,
      );
      const otherName = (elsewhere?.setCookie ?? '').split('=', 1)[0] as string;
      const moved = `${otherName}=${cookie.slice(cookie.indexOf('=') + 1)}`;
      expect(sessions.loginIdOf(new Headers({ host: 'other:1', cookie: moved }))).toBeUndefined();
    });
  });
});
