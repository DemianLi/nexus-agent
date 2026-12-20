import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  ACCOUNT_PASSWORD_PATH,
  accountActionPath,
  THREAD_FEED_PATH,
  WIRE_MUX_PATH,
} from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';

import { runAccountCli } from '../account-cli.js';
import { bodyLog } from '../fixtures.js';
import { HARNESS_HOME_ENV } from '../harness-home.js';
import { startServeUnderTest, SERVE_TEST_TIMEOUT_MS } from '../serve-under-test.fixture.js';
import type { ServeUnderTest } from '../serve-under-test.fixture.js';
import { useTempDirs } from '../temp-dirs.testkit.js';

const { tempDir } = useTempDirs();
let running: ServeUnderTest | undefined;
const sockets: WebSocket[] = [];
const readers: ReadableStreamDefaultReader<Uint8Array>[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const reader of readers.splice(0)) await reader.cancel().catch(() => undefined);
  await running?.close();
  running = undefined;
});

const PASSWORD = 'first-admin-password-01';

async function serveWith(
  accounts: readonly (readonly [string, string])[],
): Promise<ServeUnderTest> {
  const base = tempDir('nexus-downlink-revoke-');
  chmodSync(base, 0o700);
  const home = join(base, 'home');
  const cwd = join(base, 'project');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(cwd);
  const env = { [HARNESS_HOME_ENV]: home };
  for (const [id, role] of accounts) {
    const code = await runAccountCli({
      argv: ['add', '--id', id, '--role', role],
      env,
      readPassword: () => Promise.resolve(PASSWORD),
      printer: { log: () => undefined, error: () => undefined },
    });
    expect(code).toBe(0);
  }
  running = (await startServeUnderTest({
    argv: ['--port', '0'],
    log: bodyLog([]),
    env,
    cwd,
  })) as ServeUnderTest;
  return running;
}

function post(server: ServeUnderTest, path: string, body: unknown, cookie: string) {
  return fetch(`${server.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  });
}

async function signIn(server: ServeUnderTest, id: string, password = PASSWORD): Promise<string> {
  const response = await fetch(`${server.url}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, password }),
  });
  expect(response.status).toBe(200);
  return (response.headers.get('set-cookie') ?? '').split(';', 1)[0] as string;
}

async function openMux(server: ServeUnderTest, cookie: string): Promise<WebSocket> {
  const socket = new WebSocket(`${server.url.replace('http:', 'ws:')}${WIRE_MUX_PATH}`, {
    headers: { origin: server.url, cookie },
  });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => {
      resolve();
    });
    socket.once('unexpected-response', (_request, response) => {
      reject(new Error(`升級被拒：${String(response.statusCode)}`));
    });
  });
  const head = new Promise<{ t: string; status?: number }>((resolve) => {
    socket.once('message', (raw: WebSocket.RawData) => {
      resolve(JSON.parse(String(raw)) as { t: string; status?: number });
    });
  });
  socket.send(JSON.stringify({ t: 'open', id: 'feed', method: 'GET', path: THREAD_FEED_PATH }));
  expect(await head).toMatchObject({ t: 'head', status: 200 });
  return socket;
}

async function openSse(
  server: ServeUnderTest,
  cookie: string,
): Promise<{ readonly ended: Promise<void> }> {
  const response = await fetch(`${server.url}${THREAD_FEED_PATH}`, {
    headers: { 'content-type': 'application/json', cookie },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/event-stream');
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  readers.push(reader);
  const ended = (async () => {
    try {
      for (;;) if ((await reader.read()).done) return;
    } catch {
      // 斷線跟結束同一種結果：這條下行收不到了。
    }
  })();
  return { ended };
}

const closed = (socket: WebSocket): Promise<void> =>
  socket.readyState === WebSocket.CLOSED
    ? Promise.resolve()
    : new Promise((resolve) => {
        socket.once('close', () => {
          resolve();
        });
      });

function within<T>(promise: Promise<T>, what: string, ms = 2000): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      setTimeout(() => {
        reject(new Error(`${what}：${String(ms)} 毫秒內沒發生`));
      }, ms).unref();
    }),
  ]);
}

/** 還開著：回 pong 才算，readyState 只是本機這一端的看法。 */
async function stillOpen(socket: WebSocket): Promise<void> {
  expect(socket.readyState).toBe(WebSocket.OPEN);
  const pong = new Promise<void>((resolve) => {
    socket.once('pong', () => {
      resolve();
    });
  });
  socket.ping();
  await within(pong, '還開著的那條回 pong');
}

describe('登入被撤銷，serve 關掉這個登入開著的下行（#3845）', () => {
  it(
    '登出：這個登入的 mux 與 SSE 都斷，同帳號的另一個登入與別的帳號照常',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const server = await serveWith([
        ['admin', 'developer-admin'],
        ['buyer', 'buyer-admin'],
      ]);
      const first = await signIn(server, 'admin');
      const second = await signIn(server, 'admin');
      const other = await signIn(server, 'buyer');
      const firstMux = await openMux(server, first);
      const firstSse = await openSse(server, first);
      const secondMux = await openMux(server, second);
      const otherMux = await openMux(server, other);

      expect((await post(server, '/auth/logout', {}, first)).status).toBe(200);

      await within(closed(firstMux), '登出的那個登入的 mux 被關');
      await within(firstSse.ended, '登出的那個登入的 SSE 被關');
      await stillOpen(secondMux);
      await stillOpen(otherMux);
    },
  );

  it(
    '改密碼：同帳號其他登入的下行斷，改密碼的這一個照常',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const server = await serveWith([['admin', 'developer-admin']]);
      const keeper = await signIn(server, 'admin');
      const stale = await signIn(server, 'admin');
      const keeperMux = await openMux(server, keeper);
      const staleMux = await openMux(server, stale);
      const staleSse = await openSse(server, stale);

      const changed = await post(
        server,
        ACCOUNT_PASSWORD_PATH,
        { password: 'second-admin-password-02' },
        keeper,
      );
      expect(changed.status).toBe(200);

      await within(closed(staleMux), '被作廢的登入的 mux 被關');
      await within(staleSse.ended, '被作廢的登入的 SSE 被關');
      await stillOpen(keeperMux);
    },
  );

  it(
    '停用帳號：那個帳號的下行斷，重新啟用之後舊 cookie 也不復活；動手的管理員與啟用後的新登入照常',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const server = await serveWith([
        ['admin', 'developer-admin'],
        ['buyer', 'buyer-admin'],
      ]);
      const admin = await signIn(server, 'admin');
      const target = await signIn(server, 'buyer');
      const adminMux = await openMux(server, admin);
      const targetMux = await openMux(server, target);

      expect((await post(server, accountActionPath('buyer', 'disable'), {}, admin)).status).toBe(
        200,
      );

      await within(closed(targetMux), '停用帳號的 mux 被關');
      await stillOpen(adminMux);
      expect((await post(server, accountActionPath('buyer', 'enable'), {}, admin)).status).toBe(
        200,
      );
      const revived = await fetch(`${server.url}/threads`, {
        headers: { 'content-type': 'application/json', cookie: target },
      });
      expect(revived.status).toBe(401);

      const fresh = await openMux(server, await signIn(server, 'buyer'));
      expect((await post(server, accountActionPath('buyer', 'enable'), {}, admin)).status).toBe(
        200,
      );
      await stillOpen(fresh);
    },
  );
});
