/**
 * 真的 serve、真的 HTTP：瀏覽器的身分在產品路徑上只來自帳號登入。
 *
 * 證明沒有行程啟動 token（啟動輸出沒有、`/?token=` 換不到 cookie）、舊格式的 token cookie 就算用同一把密鑰簽、
 * 跨了重啟也不是擁有者；沒登入的 index 轉到登入頁、wire 401；登出與「必須改密碼」的會話進不了對話。
 * 偽造 `Host: localhost` 仍然沒有身分。**零設定的組裝**（沒有任何 patch）：能力要在產品路徑上，
 * 不是掛著某個 plugin 才有。
 */

import { createHash, createHmac } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { chmod, mkdir, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { THREADS_PATH } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCOUNTS_FILE } from './accounts/account-file.js';
import { AccountStore } from './accounts/account-store.js';
import { encodeBase64Url } from './browser-auth.js';
import {
  BROWSER_SESSION_SECRET_FILE,
  loadOrCreateBrowserSessionSecret,
} from './browser-session-secret.js';
import { listenHttp } from './fake-openai.testkit.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { bodyLog, rawRequest } from './fixtures.js';
import {
  PROCESS_MODEL_UNDER_TEST,
  startServeUnderTest,
  SERVE_TEST_TIMEOUT_MS,
} from './serve-under-test.fixture.js';
import type { ServeUnderTest } from './serve-under-test.fixture.js';
import { accountPolicyConfigSchema } from './settings/account-policy.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const POSIX = process.platform !== 'win32';
const INDEX = '<!doctype html><title>nexus web</title>';
const LOGIN = '<!doctype html><title>nexus login</title>';
const ACCOUNT = 'browser-auth-test';
const PASSWORD = 'browser-auth-password-0001';
const NEW_PASSWORD = 'browser-auth-password-0002';

let running: ServeUnderTest | undefined;

const { tempDir } = useTempDirs();

afterEach(async () => {
  await running?.close();
  running = undefined;
});

async function builtDist(): Promise<string> {
  const dist = join(tempDir('nexus-serve-dist-'), 'dist');
  await mkdir(join(dist, 'assets'), { recursive: true });
  await writeFile(join(dist, 'index.html'), INDEX);
  await writeFile(join(dist, 'login.html'), LOGIN);
  await writeFile(join(dist, 'assets', 'app.js'), 'console.log(1);');
  return dist;
}

async function freePort(): Promise<number> {
  const { port, close } = await listenHttp();
  await close();
  return port;
}

async function start(
  options: {
    readonly home?: string;
    readonly port?: number;
    readonly webDist?: string;
    readonly argv?: readonly string[];
  },
  lines: string[] = [],
): Promise<ServeUnderTest> {
  running = await startServeUnderTest({
    argv: ['--port', String(options.port ?? 0), ...(options.argv ?? [])],
    log: bodyLog(lines),
    env: options.home === undefined ? {} : { [HARNESS_HOME_ENV]: options.home },
    ...(options.webDist === undefined ? {} : { webDist: options.webDist }),
  });
  return running as ServeUnderTest;
}

function accountStore(home: string): AccountStore {
  return AccountStore.load(join(home, ACCOUNTS_FILE), {
    policy: accountPolicyConfigSchema.parse({}),
  });
}

/** 同命令列的 `account add`：直接寫那台 serve 的帳號簿，serve 下一次動帳號簿時讀回來。 */
async function addAccount(home: string): Promise<AccountStore> {
  const store = accountStore(home);
  const created = await store.create({ id: ACCOUNT, role: 'developer-admin', password: PASSWORD });
  if (!created.ok) throw new Error(`測試帳號建不起來：${created.reason}`);
  return store;
}

interface RawResponse {
  readonly status: number;
  readonly body: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

/** 用 node:http 打，才帶得了任意的 `Host`（fetch 會照網址自己填）。 */
function raw(
  url: string,
  path: string,
  headers: Record<string, string>,
  init: { readonly method?: string; readonly body?: string } = {},
): Promise<RawResponse> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      { host: target.hostname, port: target.port, path, method: init.method ?? 'GET', headers },
      (incoming) => {
        let body = '';
        incoming.setEncoding('utf8');
        incoming.on('data', (chunk: string) => {
          body += chunk;
        });
        incoming.on('end', () =>
          resolve({ status: incoming.statusCode ?? 0, body, headers: incoming.headers }),
        );
      },
    );
    outgoing.on('error', reject);
    outgoing.end(init.body);
  });
}

const JSON_HEADERS = { 'content-type': 'application/json' };

function post(server: ServeUnderTest, path: string, body: unknown, cookie?: string) {
  return fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { ...JSON_HEADERS, ...(cookie !== undefined && { cookie }) },
    body: JSON.stringify(body),
  });
}

const cookieOf = (response: Response): string =>
  (response.headers.get('set-cookie') ?? '').split(';', 1)[0]!;

async function login(server: ServeUnderTest, password = PASSWORD): Promise<string> {
  const response = await post(server, '/auth/login', { id: ACCOUNT, password });
  expect(response.status).toBe(200);
  return cookieOf(response);
}

function wire(server: ServeUnderTest, cookie?: string): Promise<Response> {
  return fetch(`${server.url}${THREADS_PATH}`, {
    headers: { ...JSON_HEADERS, ...(cookie !== undefined && { cookie }) },
  });
}

function index(server: ServeUnderTest, cookie?: string, path = '/'): Promise<Response> {
  return fetch(`${server.url}${path}`, {
    redirect: 'manual',
    ...(cookie !== undefined && { headers: { cookie } }),
  });
}

async function expectToLoginPage(response: Response): Promise<void> {
  expect(response.status).toBe(303);
  expect(response.headers.get('location')).toBe('./login');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('set-cookie')).toBeNull();
  expect(await response.text()).toBe('');
}

/**
 * 舊的啟動 token 換來的 cookie 的格式：名字是 `nexus-auth-` 加 `sha256(authority)`，值是
 * `v1.<body>.<HMAC-SHA256(密鑰, body)>`。用這台 serve 自己那把密鑰簽，簽章本身是對的——擋下它的只能是「沒有這種身分」。
 */
function legacyTokenCookie(secret: Buffer, authority: string): string {
  const now = Date.now();
  const body = encodeBase64Url(
    Buffer.from(
      JSON.stringify({
        version: 1,
        authority,
        issuedAt: now - 1000,
        expiresAt: now + 24 * 60 * 60 * 1000,
      }),
      'utf8',
    ),
  );
  const name = `nexus-auth-${encodeBase64Url(createHash('sha256').update(authority).digest())}`;
  const signature = encodeBase64Url(createHmac('sha256', secret).update(body).digest());
  return `${name}=v1.${body}.${signature}`;
}

/** 要指定網頁 dist（`webDist`，行程內的接縫，per-thread 跨不了行程）的幾支：per-thread 底下跳過，其餘照跑。 */
const itWithWebDist = it.skipIf(PROCESS_MODEL_UNDER_TEST === 'per-thread');

describe('serve 的瀏覽器身分', () => {
  itWithWebDist(
    '沒有啟動 token：輸出不帶 token，/?token= 換不到 cookie，沒登入就轉登入頁',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const home = tempDir('nexus-serve-home-');
      const lines: string[] = [];
      const server = await start({ home, webDist: await builtDist() }, lines);

      expect(lines[0]?.replace(/\/$/u, '')).toBe(`nexus-agent 在 ${server.url}`);
      expect(lines[0]).not.toContain('token');
      expect(lines[0]).not.toContain('?');
      expect(lines.filter((line) => /[?&]token=/u.test(line))).toEqual([]);
      // 帳號簿是空的：講得出怎麼建第一個帳號。
      expect(
        lines.some((line) => line.includes('還沒有任何帳號') && line.includes('account add')),
      ).toBe(true);

      const anyToken = encodeBase64Url(Buffer.alloc(32, 9));
      for (const path of [
        `/?token=${anyToken}`,
        '/?token=wrong',
        `/index.html?token=${anyToken}`,
      ]) {
        await expectToLoginPage(await index(server, undefined, path));
      }
      const threadsWithToken = await fetch(`${server.url}${THREADS_PATH}?token=${anyToken}`, {
        headers: JSON_HEADERS,
      });
      expect(threadsWithToken.status).toBe(401);
      expect(threadsWithToken.headers.get('set-cookie')).toBeNull();
    },
  );

  itWithWebDist(
    '沒登入：wire 401、index 轉登入頁；偽造 loopback Host 沒用；登入頁與資產公開',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const home = tempDir('nexus-serve-home-');
      const server = await start({ home, webDist: await builtDist() });

      // 同機別的使用者：loopback 的 Host 過得了圍欄，過不了登入。
      for (const host of ['localhost', 'localhost:8787', new URL(server.url).host]) {
        const forged = await raw(server.url, THREADS_PATH, { host, ...JSON_HEADERS });
        expect({ host, status: forged.status }).toEqual({ host, status: 401 });
      }
      expect((await wire(server)).status).toBe(401);
      await expectToLoginPage(await index(server));
      await expectToLoginPage(await index(server, undefined, '/index.html'));

      const page = await fetch(`${server.url}/login`);
      expect(page.status).toBe(200);
      expect(page.headers.get('cache-control')).toBe('no-store');
      expect(await page.text()).toBe(LOGIN);
      expect((await fetch(`${server.url}/assets/app.js`)).status).toBe(200);
      expect((await fetch(`${server.url}/livez`)).status).toBe(200);
    },
  );

  itWithWebDist(
    '帳號登入之後 wire 通、index 給畫面且不快取；登出之後同一顆 cookie 打 index 轉登入頁、打 wire 401',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const home = tempDir('nexus-serve-home-');
      const server = await start({ home, webDist: await builtDist() });
      await addAccount(home);
      const cookie = await login(server);

      expect((await wire(server, cookie)).status).toBe(200);
      for (const path of ['/', '/index.html']) {
        const page = await index(server, cookie, path);
        expect(page.status).toBe(200);
        expect(page.headers.get('cache-control')).toBe('no-store');
        expect(await page.text()).toBe(INDEX);
      }
      // cookie 綁 authority：同一顆拿去配別的 Host 不認。
      expect(
        (await raw(server.url, THREADS_PATH, { host: 'localhost', cookie, ...JSON_HEADERS }))
          .status,
      ).toBe(401);

      expect((await post(server, '/auth/logout', {}, cookie)).status).toBe(200);
      await expectToLoginPage(await index(server, cookie));
      expect((await wire(server, cookie)).status).toBe(401);
    },
  );

  itWithWebDist(
    '重設符記登入的會話必須先改密碼：改之前 index 轉登入頁、wire 401；改完都通',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const home = tempDir('nexus-serve-home-');
      const server = await start({ home, webDist: await builtDist() });
      const store = await addAccount(home);
      const token = await store.issueResetToken(ACCOUNT);
      if (token === null) throw new Error('發不出重設符記');

      const redeemed = await post(server, '/auth/token-login', { id: ACCOUNT, token });
      expect(redeemed.status).toBe(200);
      expect(await redeemed.json()).toMatchObject({ id: ACCOUNT, mustChangePassword: true });
      const cookie = cookieOf(redeemed);

      await expectToLoginPage(await index(server, cookie));
      expect((await wire(server, cookie)).status).toBe(401);

      const changed = await post(server, '/auth/password', { password: NEW_PASSWORD }, cookie);
      expect(changed.status).toBe(200);
      const page = await index(server, cookie);
      expect(page.status).toBe(200);
      expect(await page.text()).toBe(INDEX);
      expect((await wire(server, cookie)).status).toBe(200);
      // 新密碼登得進去。
      expect((await wire(server, await login(server, NEW_PASSWORD))).status).toBe(200);
    },
  );

  itWithWebDist(
    '同一個 home、同一個 port 重啟：帳號 cookie 要重登；用 home 的密鑰簽的舊 token cookie 也不是擁有者',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const home = tempDir('nexus-serve-home-');
      const port = await freePort();
      const webDist = await builtDist();
      const first = await start({ home, port, webDist });
      await addAccount(home);
      const before = await login(first);
      expect((await wire(first, before)).status).toBe(200);
      await first.close();
      running = undefined;

      const second = await start({ home, port, webDist });
      expect((await wire(second, before)).status).toBe(401);
      await expectToLoginPage(await index(second, before));

      const secret = await loadOrCreateBrowserSessionSecret(home);
      const authority = new URL(second.url).host;
      const forged = legacyTokenCookie(secret, authority);
      expect((await wire(second, forged)).status).toBe(401);
      await expectToLoginPage(await index(second, forged));
      // 簽給 loopback 別名、配上那個 Host 送：一樣不行。
      expect(
        (
          await raw(second.url, THREADS_PATH, {
            host: 'localhost',
            cookie: legacyTokenCookie(secret, 'localhost'),
            ...JSON_HEADERS,
          })
        ).status,
      ).toBe(401);
      // 對照：同樣的請求帶帳號 cookie 就過——上面的 401 擋的是那顆 cookie，不是請求的其他部分。
      expect((await wire(second, await login(second))).status).toBe(200);
    },
  );

  itWithWebDist(
    '放在反向代理後面：指名的 Host 過得了圍欄、印的是公開網址；沒指名的照樣 403（#2369）',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const home = tempDir('nexus-serve-home-');
      const lines: string[] = [];
      const server = await start(
        {
          home,
          webDist: await builtDist(),
          argv: ['--trusted-host', 'app.example', '--public-url', 'https://app.example/nexus'],
        },
        lines,
      );
      expect(lines[0]).toBe('nexus-agent 在 https://app.example/nexus/');
      await addAccount(home);

      // 代理剝掉 `/nexus` 之後轉給 serve，Host 原樣保留。
      const proxied = { host: 'app.example', 'x-forwarded-proto': 'https' };
      const toLogin = await raw(server.url, '/', proxied);
      expect(toLogin.status).toBe(303);
      expect(new URL(String(toLogin.headers['location']), 'https://app.example/nexus/').href).toBe(
        'https://app.example/nexus/login',
      );

      const signedIn = await raw(
        server.url,
        '/auth/login',
        { ...proxied, origin: 'https://app.example', ...JSON_HEADERS },
        { method: 'POST', body: JSON.stringify({ id: ACCOUNT, password: PASSWORD }) },
      );
      expect(signedIn.status).toBe(200);
      const setCookie = String(signedIn.headers['set-cookie']);
      // 代理說前面是 https 也不加 `Secure`：只看 serve 自己的 listener。
      expect(setCookie).not.toContain('Secure');
      const cookie = setCookie.split(';', 1)[0]!;

      const sameOrigin = { ...proxied, cookie, origin: 'https://app.example', ...JSON_HEADERS };
      expect((await raw(server.url, THREADS_PATH, sameOrigin)).status).toBe(200);
      expect((await raw(server.url, '/', { ...proxied, cookie })).status).toBe(200);
      expect((await raw(server.url, '/livez', proxied)).status).toBe(200);

      // 沒指名的代理名字：同一顆 cookie 也進不來，圍欄先擋。
      for (const host of ['other.example', 'app.example.evil', 'evil.example']) {
        // Origin 跟著 Host 走，只剩 Host 這一道在判。
        const refused = await raw(server.url, THREADS_PATH, {
          ...sameOrigin,
          host,
          origin: `https://${host}`,
        });
        expect({ host, status: refused.status }).toEqual({ host, status: 403 });
      }
      // 指名只放行 Host，Origin 照樣要同源。
      expect(
        (await raw(server.url, THREADS_PATH, { ...sameOrigin, origin: 'https://evil.example' }))
          .status,
      ).toBe(403);
    },
  );

  it('--trusted-host、--public-url 寫錯就起不來，不留到請求一律 403 才發現', async () => {
    for (const argv of [
      ['--trusted-host', 'app.example/nexus'],
      ['--trusted-host', 'user@app.example'],
      ['--public-url', 'app.example/nexus'],
      ['--public-url', 'ftp://app.example/'],
      ['--public-url', 'https://app.example/nexus?x=1'],
    ]) {
      await expect(start({ argv }), argv.join(' ')).rejects.toThrow(/--trusted-host|--public-url/);
    }
  });

  it(
    '密鑰檔落在 home：目錄 0700、檔案 0600；沒設 home 就在家目錄底下',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const home = join(tempDir('nexus-serve-home-'), 'nested', 'home');
      await start({ home });
      const file = join(home, BROWSER_SESSION_SECRET_FILE);
      if (POSIX) {
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect((await stat(home)).mode & 0o777).toBe(0o700);
      } else {
        expect((await stat(file)).isFile()).toBe(true);
      }
      await running?.close();
      running = undefined;

      // `env: {}`：退回 `~/.nexus-agent`。這裡的家目錄是 setup 換過的暫存目錄（`test-home.setup.ts`）。
      await start({});
      expect(
        (await stat(join(homedir(), '.nexus-agent', BROWSER_SESSION_SECRET_FILE))).isFile(),
      ).toBe(true);
    },
  );

  it.skipIf(!POSIX)('密鑰檔別人讀得到或內容認不得：serve 起不來，也沒有在聽', async () => {
    const port = await freePort();
    const wide = tempDir('nexus-serve-home-');
    await writeFile(
      join(wide, BROWSER_SESSION_SECRET_FILE),
      JSON.stringify({ version: 1, secret: Buffer.alloc(32, 1).toString('base64url') }),
    );
    await chmod(join(wide, BROWSER_SESSION_SECRET_FILE), 0o644);
    await expect(start({ home: wide, port })).rejects.toThrow(/chmod 600/);

    const broken = tempDir('nexus-serve-home-');
    await writeFile(join(broken, BROWSER_SESSION_SECRET_FILE), '{壞的', { mode: 0o600 });
    await expect(start({ home: broken, port })).rejects.toThrow(/格式認不得/);

    // 兩次都在開 port 之前就停了：那個 port 還空著。
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  });

  itWithWebDist(
    '同機的人送畸形請求打不掉 serve：absolute-form、壞掉的百分比編碼都只收在那個請求上',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const home = tempDir('nexus-serve-home-');
      const lines: string[] = [];
      const server = await start({ home, webDist: await builtDist() }, lines);
      const port = Number(new URL(server.url).port);
      const status = (reply: string) => reply.split('\r\n', 1)[0];

      // absolute-form：只取路徑，照樣走圍欄與登入——沒有 cookie 就是 401，不是崩潰。
      const absolute = await rawRequest(
        port,
        `GET http://evil.example/threads HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
      expect(status(absolute)).toBe('HTTP/1.1 401 Unauthorized');
      const badEscape = await rawRequest(
        port,
        `GET /%E0%A4%A HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
      expect(status(badEscape)).toBe('HTTP/1.1 400 Bad Request');
      // 畸形的百分比編碼照樣印得出方法與路徑（用切的、不解析）。
      expect(lines.some((line) => line.startsWith('[請求] GET /%E0%A4%A 處理失敗，回 400'))).toBe(
        true,
      );

      // 沒帶 content-type、不存在的路徑：401 排在 415、404 前面。
      expect(
        (await raw(server.url, '/threads/nope', { host: new URL(server.url).host })).status,
      ).toBe(401);
      // 行程還活著。
      await expectToLoginPage(await index(server));
    },
  );

  itWithWebDist(
    '沒 build 過的 dist：照樣起得來，畫面上講得出要先 build',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const home = tempDir('nexus-serve-home-');
      const lines: string[] = [];
      const server = await start({ home, webDist: join(tempDir('nexus-no-dist-'), 'dist') }, lines);
      expect(lines.some((line) => line.startsWith('網頁：') && line.includes('pnpm build'))).toBe(
        true,
      );
      await addAccount(home);
      const cookie = await login(server);
      expect((await index(server, cookie)).status).toBe(404);
      expect((await fetch(`${server.url}/login`)).status).toBe(404);
    },
  );
});
