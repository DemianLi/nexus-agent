import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect, createServer as createTcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ACCOUNTS_FILE } from './accounts/account-file.js';
import { AccountStore } from './accounts/account-store.js';
import { testLoginSessions } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { createOpsEndpoints } from './ops-endpoints.js';
import { parseServeArgs, runServe } from './serve-run.js';
import { accountPolicyConfigSchema } from './settings/account-policy.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import type { WireHandler } from './wire-handler.js';
import { startWireServer } from './wire-server.js';
import type { WireServer } from './wire-server.js';

const serveEntry = fileURLToPath(new URL('./serve.ts', import.meta.url));
const harnessDir = fileURLToPath(new URL('../', import.meta.url));

const { tempDir } = useTempDirs();
let pki: { readonly dir: string; readonly cert: string; readonly key: string };
let running: WireServer | undefined;
let child: ChildProcess | undefined;

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'nx-tls-'));
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes'],
      ...['-days', '1', '-subj', '/CN=127.0.0.1', '-keyout', key, '-out', cert],
    ],
    { stdio: 'pipe' },
  );
  pki = { dir, cert, key };
});

afterAll(() => {
  rmSync(pki.dir, { recursive: true, force: true });
});

afterEach(async () => {
  await running?.close();
  running = undefined;
  if (child !== undefined && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
  }
  child = undefined;
});

const hello: WireHandler = {
  handle: async (request) => Response.json({ url: request.url }),
  close: async () => undefined,
};

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
}

function httpsGet(url: string, headers: Record<string, string> = {}): Promise<Reply> {
  return httpsSend(url, 'GET', headers);
}

function httpsSend(
  url: string,
  method: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const outgoing = httpsRequest(
      url,
      {
        method,
        ca: readFileSync(pki.cert),
        checkServerIdentity: () => undefined,
        headers,
      },
      (incoming) => {
        let body = '';
        incoming.setEncoding('utf8');
        incoming.on('data', (chunk: string) => (body += chunk));
        incoming.on('end', () =>
          resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body }),
        );
      },
    );
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

function httpGet(url: string): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(url, (incoming) => {
      let body = '';
      incoming.setEncoding('utf8');
      incoming.on('data', (chunk: string) => (body += chunk));
      incoming.on('end', () =>
        resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body }),
      );
    });
    outgoing.on('error', reject);
    outgoing.end();
  });
}

function portOf(url: string): number {
  return Number(new URL(url).port);
}

async function freePort(): Promise<number> {
  const probe = createTcpServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function connectionError(port: number): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
    socket.once('connect', () => {
      socket.destroy();
      resolve('connected');
    });
  });
}

describe('TLS 材料有問題：reject、點名欄位與路徑、不退回明文', () => {
  it.each([
    ['certFile', ''],
    ['certFile', '  \n\t\n'],
    ['keyFile', ''],
    ['keyFile', ' \n'],
  ] as const)('%s 是空檔（%j）時 reject，訊息含欄位名與絕對路徑', async (field, content) => {
    const empty = join(pki.dir, `empty-${field}.pem`);
    writeFileSync(empty, content);
    const files = {
      certFile: field === 'certFile' ? empty : pki.cert,
      keyFile: field === 'keyFile' ? empty : pki.key,
    };

    const error = await startWireServer({ handler: hello, tls: files }).then(
      () => undefined,
      (caught: unknown) => caught as Error,
    );

    expect(error?.message).toContain(field);
    expect(error?.message).toContain(empty);
    expect(error?.message).toContain('空檔');
  });

  it('讀不到的檔：reject，訊息含欄位名與路徑', async () => {
    const missing = join(pki.dir, 'nope.pem');
    await expect(
      startWireServer({ handler: hello, tls: { certFile: missing, keyFile: pki.key } }),
    ).rejects.toThrow(new RegExp(`certFile ${missing}`, 'u'));
  });

  it('壞掉的 PEM：reject，之後連那個 port 是 ECONNREFUSED（沒有綁出任何 listener）', async () => {
    const broken = join(pki.dir, 'broken.pem');
    writeFileSync(
      broken,
      '-----BEGIN CERTIFICATE-----\nnot a certificate\n-----END CERTIFICATE-----\n',
    );
    const port = await freePort();

    await expect(
      startWireServer({
        handler: hello,
        port,
        tls: { certFile: broken, keyFile: pki.key },
      }),
    ).rejects.toThrow(/不是可用的憑證與私鑰組合/u);

    expect(await connectionError(port)).toBe('ECONNREFUSED');
  });

  it('憑證與私鑰不成對：reject，不綁 port', async () => {
    const otherKey = join(pki.dir, 'other-key.pem');
    execFileSync(
      'openssl',
      ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-out', otherKey],
      { stdio: 'pipe' },
    );
    const port = await freePort();

    await expect(
      startWireServer({ handler: hello, port, tls: { certFile: pki.cert, keyFile: otherKey } }),
    ).rejects.toThrow(/不是可用的憑證與私鑰組合/u);

    expect(await connectionError(port)).toBe('ECONNREFUSED');
  });
});

describe('TLS 起得來之後', () => {
  it('server.url 與 handler 拿到的 origin 都是 https://', async () => {
    running = await startWireServer({
      handler: hello,
      tls: { certFile: pki.cert, keyFile: pki.key },
    });

    expect(running.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/u);
    const reply = await httpsGet(`${running.url}/x?y=1`);
    expect((JSON.parse(reply.body) as { url: string }).url).toBe(`${running.url}/x?y=1`);
  });

  it('沒有 TLS 時 origin 照舊是 http://', async () => {
    running = await startWireServer({ handler: hello });

    expect(running.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    const reply = await httpGet(`${running.url}/x`);
    expect((JSON.parse(reply.body) as { url: string }).url).toBe(`${running.url}/x`);
  });

  it('TLS 下換到的 cookie 帶 Secure，同一組 HTTP 不帶', async () => {
    const sessions = testLoginSessions();
    const handler: WireHandler = {
      handle: async (request) => {
        const issued = sessions.issue(
          'localhost',
          { id: 'test-user', mustChangePassword: false },
          new URL(request.url).protocol === 'https:',
        );
        return new Response(null, { status: 303, headers: { 'set-cookie': issued!.setCookie } });
      },
      close: async () => undefined,
    };

    running = await startWireServer({ handler, tls: { certFile: pki.cert, keyFile: pki.key } });
    const secure = await httpsGet(running.url);
    await running.close();
    running = await startWireServer({ handler });
    const plain = await httpGet(running.url);

    expect(secure.status).toBe(303);
    expect(String(secure.headers['set-cookie'])).toContain('; Secure');
    expect(plain.status).toBe(303);
    expect(String(plain.headers['set-cookie'])).toContain('HttpOnly');
    expect(String(plain.headers['set-cookie'])).not.toContain('Secure');
  });

  it('握手中的連線（TCP 連上、不送 ClientHello）不拖住 close()：1 秒內 resolve', async () => {
    running = await startWireServer({
      handler: hello,
      tls: { certFile: pki.cert, keyFile: pki.key },
    });
    const socket = connect(portOf(running.url), '127.0.0.1');
    socket.on('error', () => undefined);
    await new Promise<void>((resolve) => socket.once('connect', () => resolve()));
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    // 等 serve 真的 accept 了這條連線；沒等的話 close() 只是把還沒 accept 的連線一起丟掉，量不到握手中的那一種。
    await new Promise((resolve) => setTimeout(resolve, 200));

    const started = Date.now();
    await running.close();
    running = undefined;
    await closed;

    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe('旗標在綁 port 與寫檔之前就拒絕', () => {
  it.each([
    [['--host', '0.0.0.0'], /wildcard/u],
    [['--host', '::'], /wildcard/u],
    [['--host', '::ffff:0.0.0.0'], /wildcard/u],
    [['--host', '0:0:0:0:0:0:0:0'], /wildcard/u],
    [['--tls-cert', '/c.pem'], /要一起給/u],
    [['--tls-key', '/k.pem'], /要一起給/u],
    [['--host', '10.0.0.7'], /要配 --tls-cert 與 --tls-key/u],
    [['--host', '::ffff:10.0.0.7'], /要配 --tls-cert 與 --tls-key/u],
    [['--host', 'example.internal', '--tls-cert', '/c', '--tls-key', '/k'], /具體的 IPv4 或 IPv6/u],
    [['--host', 'fe80::1%en0', '--tls-cert', '/c', '--tls-key', '/k'], /具體的 IPv4 或 IPv6/u],
    [['--tls-cert', '', '--tls-key', '/k'], /要給一個檔案路徑/u],
    [
      [
        ...['--host', '127.0.0.1', '--unix-socket', '/s', '--socket-group', '1'],
        ...['--public-url', 'https://a.example/'],
      ],
      /不能配 --unix-socket/u,
    ],
    [
      [
        ...['--tls-cert', '/c', '--tls-key', '/k', '--unix-socket', '/s', '--socket-group', '1'],
        ...['--public-url', 'https://a.example/'],
      ],
      /不能配 --unix-socket/u,
    ],
  ] as const)('parseServeArgs %j 是 usage error', (argv, message) => {
    expect(() => parseServeArgs(argv)).toThrow(message);
  });

  it('runServe 拒絕時 harness home 底下沒有新檔', async () => {
    const home = tempDir('nx-home-');
    const before = readdirSync(home);

    for (const argv of [
      ['--host', '0.0.0.0'],
      ['--host', '::'],
      ['--host', '::ffff:0.0.0.0'],
      ['--tls-cert', pki.cert],
      ['--host', '10.0.0.7'],
    ]) {
      await expect(
        runServe({ argv: ['--port', '0', ...argv], env: { [HARNESS_HOME_ENV]: home } }),
      ).rejects.toThrow();
    }

    expect(readdirSync(home)).toEqual(before);
  });

  it('具體的 loopback 位址收，帶 TLS 的內網位址收', () => {
    expect(parseServeArgs(['--host', '127.0.0.1']).host).toBe('127.0.0.1');
    expect(parseServeArgs(['--host', '::1']).host).toBe('::1');
    const invocation = parseServeArgs([
      ...['--host', '10.0.0.7', '--tls-cert', 'c.pem', '--tls-key', 'k.pem'],
    ]);
    expect(invocation.host).toBe('10.0.0.7');
    expect(invocation.tls).toEqual({ certFile: 'c.pem', keyFile: 'k.pem' });
    expect(parseServeArgs([]).host).toBeUndefined();
  });
});

describe('探針走同一道圍欄：Host 等於綁定的 IP 就放行', () => {
  const ops = createOpsEndpoints({
    isClosing: () => false,
    bindHost: '10.0.0.7',
    metrics: { token: 'T'.repeat(43), render: async () => 'metrics' },
  });
  const request = (path: string, host: string, headers: Record<string, string> = {}): Request =>
    new Request(`https://${host}${path}`, { headers: { host, ...headers } });

  it('/livez 回 200 ok；不是綁定 IP 的非 loopback Host 照舊 403', async () => {
    const live = await ops.handle(request('/livez', '10.0.0.7'));
    expect(live.status).toBe(200);
    expect(await live.text()).toBe('ok');
    expect((await ops.handle(request('/livez', '10.0.0.8'))).status).toBe(403);
  });

  it('/metrics 沒帶 token 照舊被拒，帶了才給', async () => {
    expect((await ops.handle(request('/metrics', '10.0.0.7'))).status).toBe(401);
    const authorized = await ops.handle(
      request('/metrics', '10.0.0.7', { authorization: `Bearer ${'T'.repeat(43)}` }),
    );
    expect(authorized.status).toBe(200);
  });
});

interface Spawned {
  readonly process: ChildProcess;
  readonly stdout: () => string;
  readonly exited: Promise<number | null>;
}

function spawnServe(args: readonly string[]): Spawned {
  const spawned = spawn(
    process.execPath,
    ['--import', 'tsx', serveEntry, '--port', '0', '--process-model', 'single', ...args],
    {
      cwd: harnessDir,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  child = spawned;
  let stdout = '';
  spawned.stdout.setEncoding('utf8');
  spawned.stdout.on('data', (chunk: string) => (stdout += chunk));
  spawned.stderr.resume();
  const exited = new Promise<number | null>((resolve) =>
    spawned.once('exit', (code) => resolve(code)),
  );
  return { process: spawned, stdout: () => stdout, exited };
}

async function listeningUrl(spawned: Spawned): Promise<string> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const match = /nexus-agent 在 (\S+)/u.exec(spawned.stdout());
    if (match !== null) return match[1]!;
    if (spawned.process.exitCode !== null) throw new Error('serve 沒有起來就結束了');
    if (Date.now() > deadline) throw new Error('serve 沒在期限內印出網址');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('真行程', () => {
  it('帶 --host 與 --tls-*：印出的網址是 https://、沒登入的首頁轉到登入頁、登入換到的 cookie 帶 Secure、http:// 打同一個 port 拿不到 HTTP 回應', async () => {
    const spawned = spawnServe([
      ...['--host', '127.0.0.1', '--tls-cert', pki.cert, '--tls-key', pki.key],
    ]);

    const url = await listeningUrl(spawned);

    expect(url.startsWith('https://127.0.0.1:')).toBe(true);
    expect(url).not.toContain('?');
    const origin = new URL(url).origin;
    const home = process.env[HARNESS_HOME_ENV];
    expect(home).toBeDefined();
    const store = AccountStore.load(join(home!, ACCOUNTS_FILE), {
      policy: accountPolicyConfigSchema.parse({}),
    });
    await store.create({ id: 'tls-user', role: 'user', password: 'tls-user-password-0001' });
    const index = await httpsGet(`${origin}/`);
    expect(index.status).toBe(303);
    expect(index.headers.location).toBe('./login');
    const login = await httpsSend(
      `${origin}/auth/login`,
      'POST',
      { 'content-type': 'application/json', origin },
      JSON.stringify({ id: 'tls-user', password: 'tls-user-password-0001' }),
    );
    expect(login.status).toBe(200);
    expect(String(login.headers['set-cookie'])).toContain('; Secure');
    await expect(httpGet(origin.replace('https:', 'http:'))).rejects.toThrow();
  }, 90_000);

  it('只給 --tls-cert：行程以非 0 結束，沒有印出任何網址', async () => {
    const spawned = spawnServe(['--tls-cert', pki.cert]);

    const code = await spawned.exited;

    expect(code).not.toBe(0);
    expect(code).not.toBeNull();
    expect(spawned.stdout()).not.toContain('nexus-agent 在');
  }, 90_000);

  it('憑證與私鑰不成對（旗標都給了）：行程以非 0 結束，沒有印出任何網址', async () => {
    const otherKey = join(pki.dir, 'real-other-key.pem');
    execFileSync(
      'openssl',
      ['genpkey', '-algorithm', 'EC', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-out', otherKey],
      { stdio: 'pipe' },
    );
    const spawned = spawnServe(['--tls-cert', pki.cert, '--tls-key', otherKey]);

    const code = await spawned.exited;

    expect(code).not.toBe(0);
    expect(code).not.toBeNull();
    expect(spawned.stdout()).not.toContain('nexus-agent 在');
  }, 90_000);

  it('非 loopback 的 --host 不帶 TLS：行程以非 0 結束，沒有印出任何網址', async () => {
    const spawned = spawnServe(['--host', '10.0.0.7']);

    const code = await spawned.exited;

    expect(code).not.toBe(0);
    expect(spawned.stdout()).not.toContain('nexus-agent 在');
  }, 90_000);
});
