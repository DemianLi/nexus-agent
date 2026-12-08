import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { ACCOUNT_ACTIONS, ACCOUNT_ROLES, ACCOUNTS_PATH, accountActionPath } from '@nexus/wire';
import type { AccountListEntry, AccountListResponse, AccountRole } from '@nexus/wire';
import { describe, expect, it, onTestFinished } from 'vitest';

import { useTempDirs } from '../temp-dirs.testkit.js';
import { ACCOUNT_AUDIT_FILE, openAccountAudit } from './account-audit.js';
import type { AccountAudit } from './account-audit.js';
import { ACCOUNTS_FILE } from './account-file.js';
import { DAY, fakeClock, testPolicy } from './account.fixture.js';
import { createAccountRoutes } from './account-routes.js';
import { AccountStore } from './account-store.js';
import { LoginRateLimit } from './login-rate-limit.js';
import { LoginSessions } from './login-sessions.js';

const { tempDir } = useTempDirs();
const HOST = 'localhost:8787';
const PASSWORD = 'shared-password-01';
const NEW_PASSWORD = 'brand-new-password-01';
const SECRET = Buffer.alloc(32, 7);

const SEED: readonly { readonly id: string; readonly role: AccountRole }[] = [
  { id: 'alice', role: 'user' },
  { id: 'bob', role: 'user' },
  { id: 'buyer', role: 'buyer-admin' },
  { id: 'buyer2', role: 'buyer-admin' },
  { id: 'dev', role: 'developer-admin' },
  { id: 'dev2', role: 'developer-admin' },
];

interface Rig {
  readonly store: AccountStore;
  readonly clock: ReturnType<typeof fakeClock>;
  readonly as: (
    who: string,
    path: string,
    init?: { method?: string; body?: unknown; contentType?: string },
  ) => Promise<Response>;
  readonly call: (
    path: string,
    init: { method?: string; body?: unknown; cookie?: string; contentType?: string },
  ) => Promise<Response>;
  readonly cookieOf: (who: string) => Promise<string>;
  readonly auditText: () => string;
  readonly auditLines: () => Record<string, unknown>[];
}

async function setup(options: { audit?: (real: AccountAudit) => AccountAudit } = {}): Promise<Rig> {
  const home = tempDir('nexus-account-admin-');
  const clock = fakeClock();
  const store = AccountStore.load(join(home, ACCOUNTS_FILE), {
    policy: testPolicy(),
    now: clock.now,
  });
  for (const { id, role } of SEED) await store.create({ id, role, password: PASSWORD });
  const sessions = new LoginSessions(
    SECRET,
    { idleTimeoutMinutes: 30, maxSessionHours: 12 },
    store,
    clock.now,
  );
  const realAudit = await openAccountAudit(join(home, ACCOUNT_AUDIT_FILE), { now: clock.now });
  onTestFinished(() => realAudit.close());
  const routes = createAccountRoutes({
    store,
    sessions,
    audit: options.audit?.(realAudit) ?? realAudit,
    limiter: new LoginRateLimit(1000, 60, clock.now),
  });
  const call: Rig['call'] = (path, init) => {
    const method = init.method ?? 'POST';
    return routes.handle(
      new Request(`http://${HOST}${path}`, {
        method,
        headers: {
          host: HOST,
          'content-type': init.contentType ?? 'application/json',
          ...(init.cookie !== undefined && { cookie: init.cookie }),
        },
        ...(method !== 'GET' && { body: JSON.stringify(init.body ?? {}) }),
      }),
    );
  };
  const cookies = new Map<string, string>();
  const cookieOf = async (who: string): Promise<string> => {
    const known = cookies.get(who);
    if (known !== undefined) return known;
    const response = await call('/auth/login', { body: { id: who, password: PASSWORD } });
    expect(response.status).toBe(200);
    const cookie = (response.headers.get('set-cookie') ?? '').split(';', 1)[0] as string;
    cookies.set(who, cookie);
    return cookie;
  };
  const auditText = (): string => {
    try {
      return readFileSync(join(home, ACCOUNT_AUDIT_FILE), 'utf8');
    } catch {
      return '';
    }
  };
  return {
    store,
    clock,
    call,
    cookieOf,
    auditText,
    auditLines: () =>
      auditText()
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    as: async (who, path, init = {}) => call(path, { ...init, cookie: await cookieOf(who) }),
  };
}

const create = (rig: Rig, who: string, id: string, role: AccountRole) =>
  rig.as(who, ACCOUNTS_PATH, { body: { id, role, password: NEW_PASSWORD } });

async function list(rig: Rig, who: string): Promise<AccountListEntry[]> {
  const response = await rig.as(who, ACCOUNTS_PATH, { method: 'GET' });
  expect(response.status).toBe(200);
  return [...((await response.json()) as AccountListResponse).accounts];
}

function changes(rig: Rig): Record<string, unknown>[] {
  return rig.auditLines().filter((line) => line.event !== 'login');
}

describe('買方管理員管一般使用者', () => {
  it('建、停、啟、發符記都成功，每一筆記稽核', async () => {
    const rig = await setup();
    expect((await create(rig, 'buyer', 'carol', 'user')).status).toBe(200);
    expect(rig.store.get('carol')).toMatchObject({ role: 'user', mustChangePassword: true });

    expect((await rig.as('buyer', accountActionPath('bob', 'disable'))).status).toBe(200);
    expect(rig.store.isDisabled('bob')).toBe(true);
    expect((await rig.as('buyer', accountActionPath('bob', 'enable'))).status).toBe(200);
    expect(rig.store.isDisabled('bob')).toBe(false);

    const issued = await rig.as('buyer', accountActionPath('bob', 'reset-token'));
    expect(issued.status).toBe(200);
    const { token, expiresAt } = (await issued.json()) as { token: string; expiresAt: number };
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(expiresAt).toBeGreaterThan(rig.clock.now());

    const by = { by: 'buyer', byLoginId: expect.any(String) as string };
    expect(changes(rig)).toEqual([
      expect.objectContaining({ event: 'account_create', id: 'carol', role: 'user', ...by }),
      expect.objectContaining({ event: 'account_disable', id: 'bob', ...by }),
      expect.objectContaining({ event: 'account_enable', id: 'bob', ...by }),
      expect.objectContaining({ event: 'reset_token_issue', id: 'bob', expiresAt, ...by }),
    ]);
  });

  it('停用之後那個帳號原本的登入立刻失效、也登不進來', async () => {
    const rig = await setup();
    const bobCookie = await rig.cookieOf('bob');
    expect((await rig.as('buyer', accountActionPath('bob', 'disable'))).status).toBe(200);
    expect((await rig.call(ACCOUNTS_PATH, { method: 'GET', cookie: bobCookie })).status).toBe(401);
    expect(
      (await rig.call('/auth/login', { body: { id: 'bob', password: PASSWORD } })).status,
    ).toBe(401);
  });

  it('對任何管理員帳號做同樣的事都被拒（403），帳號簿與稽核都沒動', async () => {
    const rig = await setup();
    await rig.cookieOf('buyer');
    const before = JSON.stringify(SEED.map(({ id }) => rig.store.get(id)));
    for (const role of ['buyer-admin', 'developer-admin'] as const) {
      expect((await create(rig, 'buyer', `new-${role}`, role)).status).toBe(403);
    }
    for (const target of ['buyer2', 'dev', 'dev2']) {
      for (const action of ACCOUNT_ACTIONS) {
        const response = await rig.as('buyer', accountActionPath(target, action));
        expect({ target, action, status: response.status }).toEqual({
          target,
          action,
          status: 403,
        });
      }
    }
    expect(rig.store.get('new-buyer-admin')).toBeUndefined();
    expect(rig.store.get('new-developer-admin')).toBeUndefined();
    expect(JSON.stringify(SEED.map(({ id }) => rig.store.get(id)))).toBe(before);
    expect(changes(rig)).toEqual([]);
  });
});

describe('開發者管理員管管理員帳號', () => {
  it('建、停、啟、發符記都成功', async () => {
    const rig = await setup();
    expect((await create(rig, 'dev', 'buyer3', 'buyer-admin')).status).toBe(200);
    expect((await create(rig, 'dev', 'dev3', 'developer-admin')).status).toBe(200);
    for (const target of ['buyer', 'dev2']) {
      for (const action of ACCOUNT_ACTIONS) {
        const response = await rig.as('dev', accountActionPath(target, action));
        expect({ target, action, status: response.status }).toEqual({
          target,
          action,
          status: 200,
        });
      }
    }
    expect(rig.store.isDisabled('buyer')).toBe(false);
    expect(rig.store.get('buyer3')?.role).toBe('buyer-admin');
    expect((await list(rig, 'dev')).map(({ id }) => id)).toEqual([
      'alice',
      'bob',
      'buyer',
      'buyer2',
      'dev',
      'dev2',
      'buyer3',
      'dev3',
    ]);
  });

  it('不管一般使用者（卡與 ADR 只寫管管理員帳號）', async () => {
    const rig = await setup();
    expect((await create(rig, 'dev', 'carol', 'user')).status).toBe(403);
    expect((await rig.as('dev', accountActionPath('alice', 'disable'))).status).toBe(403);
  });
});

describe('一般使用者打不到帳號管理', () => {
  it('清單、建立、每個動作都是 403', async () => {
    const rig = await setup();
    expect((await rig.as('alice', ACCOUNTS_PATH, { method: 'GET' })).status).toBe(403);
    expect((await create(rig, 'alice', 'carol', 'user')).status).toBe(403);
    for (const action of ACCOUNT_ACTIONS) {
      expect((await rig.as('alice', accountActionPath('bob', action))).status).toBe(403);
    }
    expect(rig.store.get('carol')).toBeUndefined();
    expect(changes(rig)).toEqual([]);
  });

  it('沒登入是 401；還在「必須改密碼」的登入也是 401', async () => {
    const rig = await setup();
    expect((await rig.call(ACCOUNTS_PATH, { method: 'GET' })).status).toBe(401);
    expect((await create(rig, 'dev', 'fresh', 'developer-admin')).status).toBe(200);
    const login = await rig.call('/auth/login', { body: { id: 'fresh', password: NEW_PASSWORD } });
    expect(await login.json()).toMatchObject({ mustChangePassword: true });
    const cookie = (login.headers.get('set-cookie') ?? '').split(';', 1)[0] as string;
    expect((await rig.call(ACCOUNTS_PATH, { method: 'GET', cookie })).status).toBe(401);
  });
});

describe('沒有任何角色能改自己的角色', () => {
  for (const { id, role } of [
    { id: 'alice', role: 'user' },
    { id: 'buyer', role: 'buyer-admin' },
    { id: 'dev', role: 'developer-admin' },
  ] as const) {
    it(`${role}：對自己停用、啟用、發符記被拒，建立同名帳號、帶 role 欄位、改角色的路徑都不成；角色沒變`, async () => {
      const rig = await setup();
      for (const action of ACCOUNT_ACTIONS) {
        const response = await rig.as(id, accountActionPath(id, action));
        expect({ action, status: response.status }).toEqual({ action, status: 403 });
      }
      for (const other of ['developer-admin', 'buyer-admin', 'user'] as const) {
        const response = await create(rig, id, id, other);
        expect([403, 409]).toContain(response.status);
      }
      const withRole = await rig.as(id, accountActionPath(id, 'enable'), {
        body: { role: 'developer-admin' },
      });
      expect([400, 403]).toContain(withRole.status);
      const withRoleOnPassword = await rig.as(id, '/auth/password', {
        body: { password: NEW_PASSWORD, role: 'developer-admin' },
      });
      expect(withRoleOnPassword.status).toBe(400);
      for (const path of [`${ACCOUNTS_PATH}/${id}/role`, `${ACCOUNTS_PATH}/${id}`]) {
        expect((await rig.as(id, path, { body: { role: 'developer-admin' } })).status).not.toBe(
          200,
        );
      }
      expect(rig.store.get(id)?.role).toBe(role);
      expect(changes(rig)).toEqual([]);
    });
  }
});

describe('重設符記', () => {
  it('只在發它的那一次回應裡；之後清單只看得到「有待用的符記」，稽核裡沒有值也沒有雜湊', async () => {
    const rig = await setup();
    expect((await list(rig, 'buyer')).find(({ id }) => id === 'bob')).toMatchObject({
      hasPendingResetToken: false,
    });
    const issued = await rig.as('buyer', accountActionPath('bob', 'reset-token'));
    expect(issued.headers.get('cache-control')).toBe('no-store');
    const { token } = (await issued.json()) as { token: string };
    const hash = createHash('sha256').update(token).digest('hex');

    const listed = await rig.as('buyer', ACCOUNTS_PATH, { method: 'GET' });
    const text = await listed.text();
    expect(text).not.toContain(token);
    expect(text).not.toContain(hash);
    expect(text).not.toContain('passwordHashes');
    expect(text).not.toContain('scrypt');
    const bob = (JSON.parse(text) as AccountListResponse).accounts.find(({ id }) => id === 'bob');
    expect(bob).toMatchObject({ hasPendingResetToken: true });
    expect(Object.keys(bob ?? {}).sort()).toEqual([
      'canManage',
      'createdAt',
      'disabled',
      'hasPendingResetToken',
      'id',
      'idle',
      'lastLoginAt',
      'role',
    ]);

    expect(rig.auditText()).not.toContain(token);
    expect(rig.auditText()).not.toContain(hash);

    const redeemed = await rig.call('/auth/token-login', { body: { id: 'bob', token } });
    expect(redeemed.status).toBe(200);
    expect((await list(rig, 'buyer')).find(({ id }) => id === 'bob')).toMatchObject({
      hasPendingResetToken: false,
    });
  });

  it('稽核寫不進去：回 500，回應裡沒有符記', async () => {
    let failing = false;
    const rig = await setup({
      audit: (real) => ({
        record: (record) =>
          failing ? Promise.reject(new Error('disk full')) : real.record(record),
        close: () => real.close(),
      }),
    });
    await rig.cookieOf('buyer');
    failing = true;
    const response = await rig.as('buyer', accountActionPath('bob', 'reset-token'));
    expect(response.status).toBe(500);
    expect(await response.text()).toBe('audit unavailable');
  });
});

describe('帳號清單', () => {
  it('帶角色、停用、閒置、最近登入時間與建立時間', async () => {
    const rig = await setup();
    await rig.cookieOf('alice');
    const loggedInAt = rig.clock.now();
    rig.clock.advance(DAY);
    expect((await rig.as('buyer', accountActionPath('bob', 'disable'))).status).toBe(200);
    const created = rig.clock.now() - DAY;
    expect((await list(rig, 'buyer')).slice(0, 2)).toEqual([
      {
        id: 'alice',
        role: 'user',
        disabled: false,
        idle: false,
        lastLoginAt: loggedInAt,
        createdAt: created,
        hasPendingResetToken: false,
        canManage: true,
      },
      {
        id: 'bob',
        role: 'user',
        disabled: true,
        idle: false,
        lastLoginAt: null,
        createdAt: created,
        hasPendingResetToken: false,
        canManage: true,
      },
    ]);
  });

  it('GET 不帶 application/json 回 415', async () => {
    const rig = await setup();
    const response = await rig.as('buyer', ACCOUNTS_PATH, {
      method: 'GET',
      contentType: 'text/plain',
    });
    expect(response.status).toBe(415);
  });
});

describe('審核用的清單：兩種管理員都看得到全部帳號，每列標能不能動', () => {
  const ALL = ['alice', 'bob', 'buyer', 'buyer2', 'dev', 'dev2'];
  for (const { who, manageable } of [
    { who: 'buyer', manageable: ['alice', 'bob'] },
    { who: 'dev', manageable: ['buyer', 'buyer2', 'dev2'] },
  ]) {
    it(`${who}：清單有每一個帳號（含自己），canManage 只在動得了的帳號是 true`, async () => {
      const rig = await setup();
      const rows = await list(rig, who);
      expect(rows.map(({ id, canManage }) => [id, canManage])).toEqual(
        ALL.map((id) => [id, manageable.includes(id)]),
      );
    });

    it(`${who}：標不能動的動不了（403、帳號簿與稽核沒動），標能動的動得了`, async () => {
      const rig = await setup();
      const rows = await list(rig, who);
      for (const { id, canManage } of rows.filter((row) => !row.canManage)) {
        const before = JSON.stringify(rig.store.get(id));
        const response = await rig.as(who, accountActionPath(id, 'disable'));
        expect({ id, canManage, status: response.status }).toEqual({
          id,
          canManage: false,
          status: 403,
        });
        expect(JSON.stringify(rig.store.get(id))).toBe(before);
      }
      expect(changes(rig)).toEqual([]);
      for (const { id } of rows.filter((row) => row.canManage)) {
        const response = await rig.as(who, accountActionPath(id, 'disable'));
        expect({ id, status: response.status }).toEqual({ id, status: 200 });
        expect(rig.store.isDisabled(id)).toBe(true);
      }
    });
  }

  for (const { who, creatable } of [
    { who: 'buyer', creatable: ['user'] as AccountRole[] },
    { who: 'dev', creatable: ['buyer-admin', 'developer-admin'] as AccountRole[] },
  ]) {
    it(`${who}：清單帶得出能建的角色，列出的建得成、沒列的被拒（403）`, async () => {
      const rig = await setup();
      const response = await rig.as(who, ACCOUNTS_PATH, { method: 'GET' });
      const { creatableRoles } = (await response.json()) as AccountListResponse;
      expect(creatableRoles).toEqual(creatable);
      for (const role of ACCOUNT_ROLES) {
        const created = await create(rig, who, `new-${role}`, role);
        expect({ role, status: created.status }).toEqual({
          role,
          status: creatable.includes(role) ? 200 : 403,
        });
      }
    });
  }

  it('清單不帶重設符記的值', async () => {
    const rig = await setup();
    const issued = await rig.as('dev', accountActionPath('buyer', 'reset-token'));
    const { token } = (await issued.json()) as { token: string };
    for (const who of ['buyer', 'dev']) {
      const listed = await rig.as(who, ACCOUNTS_PATH, { method: 'GET' });
      expect(await listed.text()).not.toContain(token);
    }
  });

  it('一般使用者列清單照舊是 403', async () => {
    const rig = await setup();
    expect((await rig.as('alice', ACCOUNTS_PATH, { method: 'GET' })).status).toBe(403);
  });
});

describe('對單一帳號的操作分不出帳號在不在', () => {
  const REFUSED = { status: 403, body: '{"error":"forbidden"}' };
  for (const { who, notYours } of [
    { who: 'alice', notYours: 'bob' },
    { who: 'buyer', notYours: 'dev' },
    { who: 'dev', notYours: 'alice' },
  ]) {
    it(`${who}：不存在的帳號、存在但不歸你管的帳號、自己，回應的狀態碼與本文逐位元組相同`, async () => {
      const rig = await setup();
      await rig.cookieOf(who);
      const before = JSON.stringify(SEED.map(({ id }) => rig.store.get(id)));
      for (const target of ['no-such-account', notYours, who]) {
        for (const action of ACCOUNT_ACTIONS) {
          const response = await rig.as(who, accountActionPath(target, action));
          expect({ target, action, status: response.status, body: await response.text() }).toEqual({
            target,
            action,
            ...REFUSED,
          });
        }
      }
      expect(rig.store.get('no-such-account')).toBeUndefined();
      expect(JSON.stringify(SEED.map(({ id }) => rig.store.get(id)))).toBe(before);
      expect(changes(rig)).toEqual([]);
    });
  }
});
