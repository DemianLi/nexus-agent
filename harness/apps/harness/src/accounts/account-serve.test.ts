import { chmodSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runAccountCli } from '../account-cli.js';
import { bodyLog } from '../fixtures.js';
import { HARNESS_HOME_ENV } from '../harness-home.js';
import { startServeUnderTest, SERVE_TEST_TIMEOUT_MS } from '../serve-under-test.fixture.js';
import type { ServeUnderTest } from '../serve-under-test.fixture.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { ACCOUNT_AUDIT_FILE } from './account-audit.js';
import { ACCOUNTS_FILE } from './account-file.js';

const { tempDir } = useTempDirs();
let running: ServeUnderTest | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
});

const PASSWORD = 'first-admin-password-01';

function layout() {
  const base = tempDir('nexus-account-serve-');
  chmodSync(base, 0o700);
  const home = join(base, 'home');
  const cwd = join(base, 'project');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(cwd);
  return { home, cwd, env: { [HARNESS_HOME_ENV]: home } };
}

async function addAccount(
  where: ReturnType<typeof layout>,
  id: string,
  role: string,
  password = PASSWORD,
): Promise<{ code: number; out: string[] }> {
  const out: string[] = [];
  const printer = {
    log: (line: string) => out.push(line),
    error: (line: string) => out.push(line),
  };
  const code = await runAccountCli({
    argv: ['add', '--id', id, '--role', role],
    env: where.env,
    readPassword: () => Promise.resolve(password),
    printer,
  });
  return { code, out };
}

async function start(where: ReturnType<typeof layout>, lines: string[] = []) {
  running = (await startServeUnderTest({
    argv: ['--port', '0'],
    log: bodyLog(lines),
    env: where.env,
    cwd: where.cwd,
  })) as ServeUnderTest;
  return running;
}

function post(server: ServeUnderTest, path: string, body: unknown, cookie?: string) {
  return fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie !== undefined && { cookie }) },
    body: JSON.stringify(body),
  });
}

function threads(server: ServeUnderTest, cookie?: string): Promise<Response> {
  return fetch(`${server.url}/threads`, {
    headers: { 'content-type': 'application/json', ...(cookie !== undefined && { cookie }) },
  });
}

const cookieOf = (response: Response): string =>
  (response.headers.get('set-cookie') ?? '').split(';', 1)[0] as string;

describe('空的 home：命令列建第一個開發者管理員，然後用它登入', () => {
  it(
    '建好之後登入得了；登入後打得到 wire、登出之後打不到；密碼不出現在輸出、稽核與日誌',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const where = layout();
      const created = await addAccount(where, 'admin', 'developer-admin');
      expect(created).toEqual({ code: 0, out: ['已建帳號 admin（developer-admin）。'] });
      if (process.platform !== 'win32') {
        expect(statSync(join(where.home, ACCOUNTS_FILE)).mode & 0o777).toBe(0o600);
      }

      const lines: string[] = [];
      const server = await start(where, lines);
      expect((await threads(server)).status).toBe(401);

      const response = await post(server, '/auth/login', { id: 'admin', password: PASSWORD });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        id: 'admin',
        role: 'developer-admin',
        mustChangePassword: false,
      });
      const cookie = cookieOf(response);
      expect((await threads(server, cookie)).status).toBe(200);

      await post(server, '/auth/logout', {}, cookie);
      expect((await threads(server, cookie)).status).toBe(401);

      await running?.close();
      running = undefined;
      const audit = readFileSync(join(where.home, ACCOUNT_AUDIT_FILE), 'utf8');
      expect(audit).toContain('"event":"login"');
      expect(audit).toContain('"event":"logout"');
      for (const output of [audit, lines.join('\n'), created.out.join('\n')]) {
        expect(output).not.toContain(PASSWORD);
      }
      expect(lines.join('\n')).not.toContain('/auth/login');
    },
  );

  it(
    'serve 開著時，命令列再建的帳號馬上能登入，也不會被 serve 之後的寫入蓋掉',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const where = layout();
      await addAccount(where, 'admin', 'developer-admin');
      const server = await start(where);
      await post(server, '/auth/login', { id: 'admin', password: 'wrong-password-99' });
      expect((await addAccount(where, 'second', 'user', 'second-password-01')).code).toBe(0);
      const second = await post(server, '/auth/login', {
        id: 'second',
        password: 'second-password-01',
      });
      expect(second.status).toBe(200);
      await post(server, '/auth/login', { id: 'admin', password: 'wrong-password-99' });
      const text = readFileSync(join(where.home, ACCOUNTS_FILE), 'utf8');
      expect(text).toContain('"id": "second"');
      expect(text).toContain('"id": "admin"');
    },
  );
});

describe('沒登入時放行的範圍', () => {
  it(
    'wire 一律 401、index 轉到登入頁；登入端點與登入頁打得到',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const where = layout();
      const server = await start(where);
      for (const path of ['/', '/index.html']) {
        const response = await fetch(`${server.url}${path}`, { redirect: 'manual' });
        expect({ path, status: response.status }).toEqual({ path, status: 303 });
        expect(response.headers.get('location')).toBe('./login');
      }
      for (const [method, path] of [
        ['GET', '/threads'],
        ['GET', '/threads/t1/history'],
        ['POST', '/threads/t1/commands/state.get'],
      ] as const) {
        const response = await fetch(`${server.url}${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
          ...(method === 'POST' && { body: '{}' }),
        });
        expect({ path, status: response.status }).toEqual({ path, status: 401 });
      }
      expect((await post(server, '/auth/login', { id: 'x', password: 'y' })).status).toBe(401);
      expect((await post(server, '/auth/token-login', { id: 'x', token: 'y' })).status).toBe(401);
      expect((await post(server, '/auth/password', { password: 'y' })).status).toBe(401);
      expect((await post(server, '/auth/logout', {})).status).toBe(200);
      expect((await fetch(`${server.url}/login`)).status).not.toBe(401);
    },
  );
});

describe('壞掉的登入本文', () => {
  it('回 400，伺服器日誌與稽核都沒有那段密碼', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    const where = layout();
    const lines: string[] = [];
    const server = await start(where, lines);
    const leaky = 'leaky-password-0001';
    const truncated = await fetch(`${server.url}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: `{"id":"admin","password":"${leaky}"`,
    });
    expect(truncated.status).toBe(400);
    expect(await truncated.text()).not.toContain(leaky);
    const wrongType = await fetch(`${server.url}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: `id=admin&password=${leaky}`,
    });
    expect(wrongType.status).toBe(400);
    await running?.close();
    running = undefined;
    expect(lines.join('\n')).not.toContain(leaky);
    expect(readFileSync(join(where.home, ACCOUNT_AUDIT_FILE), 'utf8')).not.toContain(leaky);
  });
});

describe('啟動輸出', () => {
  it(
    '第一行只有網址、沒有 token；帳號簿空著時講得出怎麼建帳號，有帳號就不講；不印任何帳號憑證',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const empty = layout();
      const emptyLines: string[] = [];
      const first = await start(empty, emptyLines);
      expect(emptyLines[0]?.replace(/\/$/u, '')).toBe(`nexus-agent 在 ${first.url}`);
      expect(emptyLines.join('\n')).not.toMatch(/[?&]token=/u);
      expect(emptyLines.some((line) => line.includes('還沒有任何帳號'))).toBe(true);
      await running?.close();
      running = undefined;

      const where = layout();
      await addAccount(where, 'admin', 'developer-admin');
      const lines: string[] = [];
      const server = await start(where, lines);
      expect(lines.some((line) => line.includes('還沒有任何帳號'))).toBe(false);
      const login = await post(server, '/auth/login', { id: 'admin', password: PASSWORD });
      expect((await threads(server, cookieOf(login))).status).toBe(200);
      expect(lines.join('\n')).not.toContain(PASSWORD);
    },
  );
});

describe('真的 serve：帳號管理路由與角色閘門（#3752）', () => {
  it(
    '買方管理員從前台建一般使用者；一般使用者打帳號管理與不在表上的 wire 路由拿 403，對話列表照常 200',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const where = layout();
      await addAccount(where, 'buyer', 'buyer-admin');
      await addAccount(where, 'alice', 'user');
      const server = await start(where);
      const buyer = cookieOf(
        await post(server, '/auth/login', { id: 'buyer', password: PASSWORD }),
      );
      const alice = cookieOf(
        await post(server, '/auth/login', { id: 'alice', password: PASSWORD }),
      );

      const created = await post(
        server,
        '/auth/accounts',
        { id: 'carol', role: 'user', password: 'carol-initial-password-01' },
        buyer,
      );
      expect(created.status).toBe(200);
      const listed = await fetch(`${server.url}/auth/accounts`, {
        headers: { 'content-type': 'application/json', cookie: buyer },
      });
      expect(listed.status).toBe(200);
      const rows = (
        (await listed.json()) as { accounts: { id: string; canManage: boolean }[] }
      ).accounts.map(({ id, canManage }) => [id, canManage]);
      expect(rows).toEqual([
        ['buyer', false],
        ['alice', true],
        ['carol', true],
      ]);

      const denied = await fetch(`${server.url}/auth/accounts`, {
        headers: { 'content-type': 'application/json', cookie: alice },
      });
      expect(denied.status).toBe(403);
      expect((await post(server, '/threads/t1/bogus', {}, alice)).status).toBe(403);
      expect((await threads(server, alice)).status).toBe(200);
    },
  );
});
