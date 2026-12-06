/**
 * 帳號密碼登入的端點：登入、符記登入、改密碼、登出，加上速率限制與稽核。
 * 用真的帳號簿、真的稽核檔、假時鐘。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { useTempDirs } from '../temp-dirs.testkit.js';
import { ACCOUNT_AUDIT_FILE, openAccountAudit } from './account-audit.js';
import type { AccountAudit } from './account-audit.js';
import { ACCOUNTS_FILE } from './account-file.js';
import { MINUTE, fakeClock, testPolicy } from './account.fixture.js';
import { createAccountRoutes } from './account-routes.js';
import { AccountStore } from './account-store.js';
import { LoginRateLimit } from './login-rate-limit.js';
import { LoginSessions } from './login-sessions.js';

const { tempDir } = useTempDirs();
const HOST = 'localhost:8787';
const PASSWORD = 'alice-password-01';
const SECRET = Buffer.alloc(32, 9);

interface Rig {
  readonly call: (
    path: string,
    body: unknown,
    init?: { cookie?: string; host?: string; method?: string; contentType?: string },
  ) => Promise<Response>;
  readonly sessions: LoginSessions;
  readonly store: AccountStore;
  readonly clock: ReturnType<typeof fakeClock>;
  readonly auditLines: () => Record<string, unknown>[];
  readonly auditText: () => string;
}

async function setup(
  options: {
    attempts?: number;
    audit?: (real: AccountAudit) => AccountAudit;
    scheme?: 'http:' | 'https:';
    policy?: Parameters<typeof testPolicy>[0];
  } = {},
): Promise<Rig> {
  const home = tempDir('nexus-account-routes-');
  const clock = fakeClock();
  const store = AccountStore.load(join(home, ACCOUNTS_FILE), {
    policy: testPolicy(options.policy),
    now: clock.now,
  });
  await store.create({ id: 'alice', role: 'user', password: PASSWORD });
  const sessions = new LoginSessions(
    SECRET,
    { idleTimeoutMinutes: 30, maxSessionHours: 12 },
    store,
    clock.now,
  );
  const realAudit = await openAccountAudit(join(home, ACCOUNT_AUDIT_FILE), { now: clock.now });
  const routes = createAccountRoutes({
    store,
    sessions,
    audit: options.audit?.(realAudit) ?? realAudit,
    limiter: new LoginRateLimit(options.attempts ?? 100, 60, clock.now),
    ...(options.scheme !== undefined && { scheme: options.scheme }),
  });
  const auditText = (): string => {
    try {
      return readFileSync(join(home, ACCOUNT_AUDIT_FILE), 'utf8');
    } catch {
      return '';
    }
  };
  return {
    sessions,
    store,
    clock,
    auditText,
    auditLines: () =>
      auditText()
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    call: (path, body, init = {}) =>
      routes.handle(
        new Request(`http://${HOST}${path}`, {
          method: init.method ?? 'POST',
          headers: {
            host: init.host ?? HOST,
            'content-type': init.contentType ?? 'application/json',
            ...(init.cookie !== undefined && { cookie: init.cookie }),
          },
          ...((init.method ?? 'POST') !== 'GET' && {
            body: typeof body === 'string' ? body : JSON.stringify(body),
          }),
        }),
      ),
  };
}

function cookieOf(response: Response): string {
  return (response.headers.get('set-cookie') ?? '').split(';', 1)[0] as string;
}

async function snapshot(response: Response): Promise<unknown> {
  return {
    status: response.status,
    body: await response.text(),
    headers: [...response.headers].sort(),
  };
}

const login = (rig: Rig, id = 'alice', password = PASSWORD) =>
  rig.call('/auth/login', { id, password });

describe('POST /auth/login', () => {
  it('帳號密碼對，拿到 cookie；cookie 驗得過，身分是這個帳號', async () => {
    const rig = await setup();
    const response = await login(rig);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: 'alice',
      role: 'user',
      mustChangePassword: false,
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('set-cookie')).toMatch(/HttpOnly; SameSite=Strict$/u);
    const principal = rig.sessions.authenticate(
      new Headers({ host: HOST, cookie: cookieOf(response) }),
    );
    expect(principal).toMatchObject({ kind: 'account', accountId: 'alice', role: 'user' });
  });

  it('密碼錯、帳號不存在、帳號停用、鎖定中：同一種最小的 401，分不出是哪一種', async () => {
    const rig = await setup();
    await rig.store.create({ id: 'gone', role: 'user', password: PASSWORD });
    const wrongPassword = await snapshot(await login(rig, 'alice', 'not-the-password'));
    const unknown = await snapshot(await login(rig, 'nobody', PASSWORD));
    // 鎖定：連續失敗到門檻。
    for (let attempt = 0; attempt < 5; attempt += 1) await login(rig, 'gone', 'wrong-password-1');
    const locked = await snapshot(await login(rig, 'gone', PASSWORD));
    expect(wrongPassword).toMatchObject({ status: 401, body: 'unauthorized' });
    expect(unknown).toEqual(wrongPassword);
    expect(locked).toEqual(wrongPassword);
  });

  it('停用的帳號也是同一種 401', async () => {
    const rig = await setup();
    rig.clock.advance(91 * 24 * 60 * MINUTE);
    const idle = await snapshot(await login(rig));
    expect(idle).toMatchObject({ status: 401, body: 'unauthorized' });
    const unknown = await snapshot(await login(rig, 'nobody'));
    expect(idle).toEqual(unknown);
  });

  it('本文不對：400，不回聲本文；多餘的欄位也不收', async () => {
    const rig = await setup();
    for (const body of [
      'not json',
      { id: 'alice' },
      { id: 'alice', password: 1 },
      { id: 'alice', password: PASSWORD, extra: 1 },
      { id: '', password: PASSWORD },
      [],
    ]) {
      const response = await rig.call('/auth/login', body);
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).not.toContain(PASSWORD);
    }
    const wrongType = await rig.call('/auth/login', {}, { contentType: 'text/plain' });
    expect(wrongType.status).toBe(400);
  });

  it('只收 POST；Host 不被信任回 403，連 401 都不給', async () => {
    const rig = await setup();
    expect((await rig.call('/auth/login', {}, { method: 'GET' })).status).toBe(405);
    const untrusted = await rig.call(
      '/auth/login',
      { id: 'alice', password: PASSWORD },
      { host: 'evil.example:8787' },
    );
    expect(untrusted.status).toBe(403);
    expect(untrusted.headers.get('set-cookie')).toBeNull();
  });

  it('走 TLS 的 listener 發的 cookie 帶 Secure', async () => {
    const rig = await setup({ scheme: 'https:' });
    expect((await login(rig)).headers.get('set-cookie')).toMatch(/; Secure$/u);
  });
});

describe('速率限制', () => {
  it('超過上限就拒（429），不管密碼對不對；窗過了又收', async () => {
    const rig = await setup({ attempts: 3 });
    for (let attempt = 0; attempt < 3; attempt += 1) await login(rig, 'nobody', 'x-password-0001');
    const refused = await login(rig);
    expect(refused.status).toBe(429);
    expect(refused.headers.get('set-cookie')).toBeNull();
    expect((await rig.call('/auth/token-login', { id: 'alice', token: 'x' })).status).toBe(429);
    rig.clock.advance(61_000);
    expect((await login(rig)).status).toBe(200);
  });

  it('被擋住的那一段稽核只記第一次', async () => {
    const rig = await setup({ attempts: 1 });
    await login(rig);
    for (let attempt = 0; attempt < 5; attempt += 1) await login(rig);
    const limited = rig
      .auditLines()
      .filter((line) => line.event === 'login' && line.reason === 'rate_limited');
    expect(limited).toHaveLength(1);
  });
});

describe('必須改密碼', () => {
  async function viaToken(rig: Rig) {
    const token = (await rig.store.issueResetToken('alice')) as string;
    const response = await rig.call('/auth/token-login', { id: 'alice', token });
    return { response, cookie: cookieOf(response), token };
  }

  it('符記登入換到 cookie，但除了改密碼與登出，其他路由當作沒登入', async () => {
    const rig = await setup();
    const { response, cookie } = await viaToken(rig);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ mustChangePassword: true });
    const headers = new Headers({ host: HOST, cookie });
    expect(rig.sessions.authenticate(headers)).toBeUndefined();
    expect(rig.sessions.resolve(headers)).toMatchObject({ accountId: 'alice' });
  });

  it('符記只能用一次', async () => {
    const rig = await setup();
    const { token } = await viaToken(rig);
    const again = await rig.call('/auth/token-login', { id: 'alice', token });
    expect(again.status).toBe(401);
  });

  it('改密碼：用 cookie 認出的帳號設新密碼，之後正常放行、舊密碼不能登入', async () => {
    const rig = await setup();
    const { cookie } = await viaToken(rig);
    const changed = await rig.call(
      '/auth/password',
      { password: 'brand-new-password-1' },
      { cookie },
    );
    expect(changed.status).toBe(200);
    expect(rig.sessions.authenticate(new Headers({ host: HOST, cookie }))).toBeDefined();
    expect((await login(rig)).status).toBe(401);
    expect((await login(rig, 'alice', 'brand-new-password-1')).status).toBe(200);
  });

  it('改密碼改的是 cookie 認出的那個帳號，不收本文裡的帳號 id；沒有 cookie 就是 401', async () => {
    const rig = await setup();
    await rig.store.create({ id: 'bob', role: 'user', password: 'bob-password-0001' });
    const token = (await rig.store.issueResetToken('bob')) as string;
    const cookie = cookieOf(await rig.call('/auth/token-login', { id: 'bob', token }));
    const withId = await rig.call(
      '/auth/password',
      { id: 'alice', password: 'brand-new-password-1' },
      { cookie },
    );
    expect(withId.status).toBe(400);
    expect(
      (await rig.call('/auth/password', { password: 'brand-new-password-1' }, { cookie })).status,
    ).toBe(200);
    expect(await rig.store.authenticate('alice', PASSWORD)).toMatchObject({ kind: 'ok' });
    expect(await rig.store.authenticate('bob', 'brand-new-password-1')).toMatchObject({
      kind: 'ok',
    });
    expect((await rig.call('/auth/password', { password: 'brand-new-password-2' })).status).toBe(
      401,
    );
  });

  it('新密碼過不了規則：400 帶原因代號', async () => {
    const rig = await setup();
    const { cookie } = await viaToken(rig);
    const short = await rig.call('/auth/password', { password: 'short' }, { cookie });
    expect(short.status).toBe(400);
    expect(await short.json()).toEqual({ error: 'too_short' });
    const reused = await rig.call('/auth/password', { password: PASSWORD }, { cookie });
    expect(await reused.json()).toEqual({ error: 'reused' });
  });

  it('密碼過了效期：密碼登入成功，但帶「必須改密碼」，其他路由照樣被擋', async () => {
    const rig = await setup({ policy: { passwordMaxAgeDays: 1 } });
    rig.clock.advance(2 * 24 * 60 * MINUTE);
    const response = await login(rig);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ mustChangePassword: true });
    expect(
      rig.sessions.authenticate(new Headers({ host: HOST, cookie: cookieOf(response) })),
    ).toBeUndefined();
  });

  it('改完密碼，這個帳號的其他登入都作廢', async () => {
    const rig = await setup();
    const other = cookieOf(await login(rig));
    const { cookie } = await viaToken(rig);
    await rig.call('/auth/password', { password: 'brand-new-password-1' }, { cookie });
    expect(rig.sessions.resolve(new Headers({ host: HOST, cookie: other }))).toBeUndefined();
  });
});

describe('POST /auth/logout', () => {
  it('登出讓這次登入作廢，同一顆 cookie 也不能再用；回應丟掉 cookie', async () => {
    const rig = await setup();
    const cookie = cookieOf(await login(rig));
    const out = await rig.call('/auth/logout', {}, { cookie });
    expect(out.status).toBe(200);
    expect(out.headers.get('set-cookie')).toMatch(/Max-Age=0/u);
    expect(rig.sessions.authenticate(new Headers({ host: HOST, cookie }))).toBeUndefined();
  });

  it('沒登入也回 200（冪等），不記稽核', async () => {
    const rig = await setup();
    expect((await rig.call('/auth/logout', {})).status).toBe(200);
    expect(rig.auditLines().filter((line) => line.event === 'logout')).toHaveLength(0);
  });
});

describe('稽核', () => {
  it('登入成功、登入失敗、登出、鎖定、解鎖各記一筆，而且不含密碼、符記或 cookie 值', async () => {
    const rig = await setup();
    const success = await login(rig);
    const cookie = cookieOf(success);
    const cookieValue = cookie.slice(cookie.indexOf('=') + 1);
    await rig.call('/auth/logout', {}, { cookie });
    const wrong = 'a-wrong-password-99';
    for (let attempt = 0; attempt < 5; attempt += 1) await login(rig, 'alice', wrong);
    rig.clock.advance(15 * MINUTE);
    await login(rig);
    const token = (await rig.store.issueResetToken('alice')) as string;
    await rig.call('/auth/token-login', { id: 'alice', token });

    const events = rig
      .auditLines()
      .map((line) => `${String(line.event)}:${String(line.outcome ?? line.how ?? '')}`);
    expect(events).toContain('login:success');
    expect(events).toContain('login:failure');
    expect(events).toContain('logout:');
    expect(events).toContain('lock:');
    expect(events).toContain('unlock:expired');
    const text = rig.auditText();
    for (const secret of [PASSWORD, wrong, token, cookieValue]) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/passwordHash|scrypt\$/u);
  });

  it('不存在的帳號登入失敗：原始輸入（常是打錯欄位的密碼）不進稽核', async () => {
    const rig = await setup();
    await login(rig, 'my-secret-password-typed-in-id-field', 'whatever-pass-01');
    const text = rig.auditText();
    expect(text).not.toContain('my-secret-password');
    expect(rig.auditLines()).toEqual([
      expect.objectContaining({
        event: 'login',
        outcome: 'failure',
        reason: 'invalid_credentials',
      }),
    ]);
    expect(rig.auditLines()[0]).not.toHaveProperty('id');
  });

  it('存在的帳號登入失敗，記帳號與真正的原因', async () => {
    const rig = await setup();
    await login(rig, 'alice', 'wrong-password-99');
    expect(rig.auditLines()).toEqual([
      expect.objectContaining({
        event: 'login',
        outcome: 'failure',
        reason: 'invalid_credentials',
        id: 'alice',
      }),
    ]);
  });

  it('稽核寫不進去：登入回 500、不發 cookie、這次登入作廢', async () => {
    const failing = (real: AccountAudit): AccountAudit => ({
      record: () => Promise.reject(new Error('disk full')),
      close: () => real.close(),
    });
    const rig = await setup({ audit: failing });
    const response = await login(rig);
    expect(response.status).toBe(500);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(rig.sessions.size).toBe(0);
  });
});
