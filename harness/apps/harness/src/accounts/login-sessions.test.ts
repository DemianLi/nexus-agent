/**
 * 帳號登入會話：閒置、最長時間、登出、簽章分域、帳號被停用。時間都用假時鐘。
 */

import { describe, expect, it } from 'vitest';

import { BrowserAuth } from '../browser-auth.js';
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

  it('簽章分域：帳號 cookie 放到 token cookie 的名字下，不會變成擁有者；反過來也不行', () => {
    // 真實時間當起點：擁有者那邊用的是 `Date.now()`，起點離現在太遠它會因為過期而驗不過，那就不是分域在擋。
    const { sessions, headers, login } = rig([account('alice')], Date.now());
    const browser = new BrowserAuth(SECRET);
    const accountCookie = login().cookie;
    const accountValue = accountCookie.slice(accountCookie.indexOf('=') + 1);
    const launch = new URL(browser.authenticatedUrl(`http://${HOST}`));
    const exchanged = browser.authorizeIndex(
      new Request(`http://${HOST}/${launch.search}`, { headers: { host: HOST } }),
    );
    const ownerCookie = (exchanged?.headers.get('set-cookie') ?? '').split(';', 1)[0] as string;
    const ownerName = ownerCookie.split('=', 1)[0] as string;
    const ownerValue = ownerCookie.slice(ownerCookie.indexOf('=') + 1);
    // 帳號 cookie 的值放在 token cookie 的名字下：擁有者那邊驗不過。
    expect(browser.authenticate(headers(`${ownerName}=${accountValue}`))).toBeUndefined();
    // 擁有者 cookie 的值放在帳號 cookie 的名字下：帳號這邊驗不過。
    const accountName = accountCookie.split('=', 1)[0] as string;
    expect(sessions.resolve(headers(`${accountName}=${ownerValue}`))).toBeUndefined();
  });
});
