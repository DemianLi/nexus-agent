/**
 * 產品路徑上的會話日誌下載與原始事件（#3946）：真的 serve、真的帳號登入、真的落盤。
 *
 * 1. 買方管理員下載一般使用者的 thread：位元組跟主機上那一份相同；打開那條的歷史與事件清單仍被擋。
 * 2. 買方管理員下載開發者管理員的被擋（`thread_not_owned`）；開發者管理員下載任何人的都可以。
 * 3. 一般使用者讀得到自己的事件清單，打 `/log` 被拒（連自己的也是）。
 * 4. 每次下載稽核多一筆，`HEAD` 不記。
 * 5. id 不合格式回 400。
 *
 * `NEXUS_E2E_PROCESS_MODEL=per-thread` 時同一份走前台＋對話行程：`/log` 留在前台，`/events` 轉給對話行程。
 */

import { chmodSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createWireClient,
  historyPath,
  THREAD_LOG_MEDIA_TYPE,
  THREAD_NOT_OWNED,
  threadEventsPath,
  threadLogPath,
} from '@nexus/wire';
import type { WireClient } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { runAccountCli } from './account-cli.js';
import { ACCOUNT_AUDIT_FILE } from './accounts/account-audit.js';
import { bodyLog, fetchWithCookie, foldTurn } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { seedHomePatch } from './plugin-journal.fixture.js';
import { startServeUnderTest } from './serve-under-test.fixture.js';
import type { ServeUnderTest } from './serve-under-test.fixture.js';
import { sessionOf } from './session-files.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const { tempDir } = useTempDirs();
let running: ServeUnderTest | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
});

const PASSWORD = 'thread-log-password-0001';

async function serveWith(
  accounts: readonly (readonly [string, string])[],
  { persistence = true } = {},
) {
  const base = tempDir('nexus-thread-log-');
  chmodSync(base, 0o700);
  const home = join(base, 'home');
  const cwd = join(base, 'project');
  const logs = join(base, 'logs');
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
  // 關掉落盤時不能給 --session-log（serve 當場拒那個矛盾）。
  if (!persistence) seedHomePatch(home, '- id: session-persistence\n  disabled: true\n');
  running = (await startServeUnderTest({
    argv: ['--port', '0', ...(persistence ? ['--session-log', logs] : [])],
    log: bodyLog([]),
    env,
    cwd,
  })) as ServeUnderTest;
  return { server: running, home, logs };
}

async function signIn(server: ServeUnderTest, id: string): Promise<string> {
  const response = await fetch(`${server.url}/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id, password: PASSWORD }),
  });
  expect(response.status).toBe(200);
  return (response.headers.get('set-cookie') ?? '').split(';', 1)[0] as string;
}

async function say(client: WireClient, threadId: string): Promise<void> {
  const events = await client.openEvents(threadId);
  await client.runStart(threadId, '說點什麼');
  await foldTurn(events);
  await events.return?.(undefined);
}

function get(server: ServeUnderTest, cookie: string, path: string, method = 'GET') {
  return fetch(`${server.url}${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie },
  });
}

async function errorOf(response: Response): Promise<unknown> {
  return ((await response.json()) as { error?: unknown }).error;
}

/** 日誌檔兩次讀到一樣才回：一輪講完之後還可能補寫（標題這類），比對要等它停。 */
async function settledBytes(path: string): Promise<Buffer> {
  let previous = readFileSync(path);
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const current = readFileSync(path);
    if (current.equals(previous)) return current;
    previous = current;
  }
}

function downloads(home: string): Record<string, unknown>[] {
  return readFileSync(join(home, ACCOUNT_AUDIT_FILE), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.event === 'log_download');
}

describe('會話日誌下載與原始事件：產品路徑', () => {
  it('買方管理員下載一般使用者的、位元組相同；管理員的被擋；開發者管理員全部；一般使用者不行；每次下載記一筆', async () => {
    const { server, home, logs } = await serveWith([
      ['alice', 'user'],
      ['buyer', 'buyer-admin'],
      ['dev', 'developer-admin'],
    ]);
    const alice = await signIn(server, 'alice');
    const buyer = await signIn(server, 'buyer');
    const dev = await signIn(server, 'dev');
    const clientOf = (cookie: string) =>
      createWireClient({ baseUrl: server.url, fetch: fetchWithCookie(cookie) });
    await say(clientOf(alice), 'thread-alice');
    await say(clientOf(dev), 'thread-dev');

    // 一般使用者：自己的事件清單讀得到，`/log` 連自己的也被拒
    const own = await clientOf(alice).threadEvents('thread-alice', { from: 0 });
    expect(own.kind).toBe('ok');
    if (own.kind !== 'ok') return;
    expect(own.result.events.map((event) => event.type)).toContain('turn/end');
    expect(await clientOf(alice).threadLogAccess('thread-alice')).toBe(false);
    expect((await get(server, alice, threadLogPath('thread-alice'))).status).toBe(403);

    // 買方管理員：下載一般使用者的，跟主機上那一份逐位元組相同
    const onDisk = await settledBytes((await sessionOf(logs, 'thread-alice')).logPath);
    expect(await clientOf(buyer).threadLogAccess('thread-alice')).toBe(true);
    const response = await get(server, buyer, threadLogPath('thread-alice'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(THREAD_LOG_MEDIA_TYPE);
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-disposition')).toMatch(
      /^attachment; filename="thread-alice\.session\.v\d+\.jsonl"$/u,
    );
    expect(Buffer.from(await response.arrayBuffer()).equals(onDisk)).toBe(true);
    // 打開那條的對話與事件清單仍被擋
    expect(await errorOf(await get(server, buyer, historyPath('thread-alice')))).toBe(
      THREAD_NOT_OWNED,
    );
    expect(
      await errorOf(await get(server, buyer, `${threadEventsPath('thread-alice')}?from=0`)),
    ).toBe(THREAD_NOT_OWNED);

    // 買方管理員下載開發者管理員的：被擋
    const refused = await get(server, buyer, threadLogPath('thread-dev'));
    expect(refused.status).toBe(403);
    expect(await errorOf(refused)).toBe(THREAD_NOT_OWNED);
    expect(await clientOf(buyer).threadLogAccess('thread-dev')).toBe(false);

    // 開發者管理員：別人的也可以
    const byDev = await clientOf(dev).downloadThreadLog('thread-alice');
    expect(byDev.fileName).toMatch(/^thread-alice\.session\.v\d+\.jsonl$/u);

    // id 不合格式：400
    expect((await get(server, dev, '/threads/..%2Fx/log')).status).toBe(400);

    // 成功的兩次 GET 各一筆；HEAD 與被拒的不記
    expect(downloads(home)).toEqual([
      expect.objectContaining({
        threadId: 'thread-alice',
        bytes: onDisk.length,
        by: 'buyer',
        byLoginId: expect.any(String),
      }),
      expect.objectContaining({
        threadId: 'thread-alice',
        bytes: byDev.bytes.length,
        by: 'dev',
        byLoginId: expect.any(String),
      }),
    ]);
  }, 120_000);

  it('沒有落盤就沒有日誌可下載：開發者管理員也是 404，事件清單照樣讀得到', async () => {
    const { server } = await serveWith([['dev', 'developer-admin']], { persistence: false });
    const dev = await signIn(server, 'dev');
    const client = createWireClient({ baseUrl: server.url, fetch: fetchWithCookie(dev) });
    await say(client, 'thread-dev');
    expect((await get(server, dev, threadLogPath('thread-dev'))).status).toBe(404);
    expect(await client.threadLogAccess('thread-dev')).toBe(false);
    expect((await client.threadEvents('thread-dev', { from: 0 })).kind).toBe('ok');
  }, 120_000);
});
