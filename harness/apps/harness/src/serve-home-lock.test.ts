/**
 * 同一個 home 只能起一個 serve：量的是產品路徑
 * （`runServe` 加真的 wire client），鎖本身是真的 kernel flock（拿鎖的是系統 perl，`test-flock.fixture.ts`）——同一個行程對同一個鎖檔開兩次，
 * flock 一樣互斥（以 open file description 為單位），兩台 `runServe` 就是兩個行程的縮影。
 * 行程死了 kernel 放鎖要真的有另一個行程，在 `kernel-file-lock.integration.test.ts` 與 `verify-packed-install` 的步驟 4。
 */

import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { open } from 'node:fs/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { foldTurn, serveClient } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { HOME_LOCK_FILE_NAME, HomeInUseError } from './home-lock.js';
import { spawnerFlock } from './kernel-file-lock.js';
import type { TryLock } from './kernel-file-lock.js';
import { changePlugin } from './plugin-change.js';
import { PLUGIN_JOURNAL_FILE_NAME } from './plugin-journal.js';
import { PLUGIN_SNAPSHOT_FILE_NAME } from './plugin-snapshot.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import { findSession, sessionEvents } from './session-files.fixture.js';
import { failFirstUnlock, perlFlock } from './test-flock.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { THREAD_ORGANIZATION_FILE } from './thread-organization.js';
import { SERVE_TEST_TIMEOUT_MS } from './serve-under-test.fixture.js';

const probePatch = fileURLToPath(new URL('./home-lock-probe.patch.yml', import.meta.url));
const { tempDir } = useTempDirs();
const servers: RunningServe[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) await server.close().catch(() => undefined);
});

function newHome(): { readonly dir: string; readonly env: NodeJS.ProcessEnv } {
  const dir = tempDir('nexus-home-lock-');
  chmodSync(dir, 0o700);
  return { dir, env: { [HARNESS_HOME_ENV]: dir } };
}

async function start(
  env: NodeJS.ProcessEnv,
  extra: { readonly lines?: string[]; readonly homeLock?: TryLock } = {},
): Promise<RunningServe> {
  const server = await runServe({
    argv: ['--port', '0'],
    log: (line) => extra.lines?.push(line),
    env,
    ...(extra.homeLock !== undefined && { homeLock: extra.homeLock }),
  });
  if (server === undefined) throw new Error('runServe 沒有起來');
  servers.push(server);
  return server;
}

/** 一棵目錄樹的指紋：相對路徑 → 位元組與 mtime。鎖檔不算（見 {@link tree}）。 */
function tree(root: string): Record<string, { readonly bytes: string; readonly mtimeMs: number }> {
  const out: Record<string, { readonly bytes: string; readonly mtimeMs: number }> = {};
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      // 被拒的那一台為了拿鎖會 `open(…, 'w')` 鎖檔一次：它是空的、不帶任何狀態，mtime 會動，不是這一條要擋的寫入。
      if (entry.name === HOME_LOCK_FILE_NAME) continue;
      out[relative(root, path)] = {
        bytes: readFileSync(path).toString('base64'),
        mtimeMs: statSync(path).mtimeMs,
      };
    }
  };
  walk(root);
  return out;
}

/**
 * 某個 thread 的會話紀錄（在 home 底下哪一層不論，經 `session-files.fixture.ts` 找）最後一筆是什麼事件；
 * 還沒有、尾巴只寫了一半都回 `undefined`。
 */
async function lastEventType(root: string, threadId: string): Promise<string | undefined> {
  const session = await findSession(root, threadId);
  if (session === undefined) return undefined;
  const { events, complete } = await sessionEvents(session);
  return complete ? events.at(-1)?.type : undefined;
}

/**
 * 等第一台把這一輪的尾巴寫完。
 *
 * 用戶端收到 `turn/end` 的時候，最後一批事件（`… model/end、context/measure、turn/end`）還在會話紀錄的寫入佇列裡，要再過一小會兒才落盤
 * （本機約 15 ms，CI 的 Node 26 上偶爾更久）。這時候取「之前」的指紋，那一批會在第二台被拒的那幾毫秒裡落下去：位元組與 mtime
 * 都變了，卻不是第二台寫的。所以先等到會話紀錄的最後一筆就是 `turn/end`：這是確定的條件，不是睡一段時間；等不到就逾時丟錯，不會靜靜放行。
 */
async function untilTurnEndIsOnDisk(root: string, threadId: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while ((await lastEventType(root, threadId)) !== 'turn/end') {
    if (Date.now() > deadline) {
      throw new Error(
        `第一台的 ${threadId} 紀錄 5 秒內沒寫到 turn/end（最後一筆：${await lastEventType(root, threadId)}）`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** 等第一台在背景建好統計表：它在開始聽之後才寫，沒等到就取指紋，會把那幾次寫入算到第二台頭上。 */
async function untilStatsSettled(server: RunningServe, lines: readonly string[]): Promise<void> {
  let last: unknown;
  await vi
    .waitFor(
      async () => {
        const result = await server.turnStats!.query({ filter: {} });
        last = result;
        expect(result.state).toBe('ready');
      },
      { timeout: 20_000, interval: 10 },
    )
    .catch((error: unknown) => {
      // 查詢只說 `failed`，原因在伺服器日誌裡。同一行會一直重複，留不同的就好。
      const said = [...new Set(lines.filter((line) => line.includes('[統計]')))];
      throw new Error(
        `統計表一直沒準備好，最後一次：${JSON.stringify(last)}\n${said.slice(0, 20).join('\n')}`,
        { cause: error },
      );
    });
}

/**
 * 模擬寫入佇列慢：把含 `turn/end` 的那一批的 `writeFile` 延後 `ms` 毫秒再真的寫。
 * 產品裡這個延遲是排隊與 fsync 的時間，量不準也壓不住；這裡換成固定值，才能讓「沒等」確定地紅。
 */
async function delayTurnEndFlush(ms: number): Promise<void> {
  const probe = join(tempDir('nexus-fh-'), 'probe');
  writeFileSync(probe, '');
  const handle = await open(probe);
  const proto = Object.getPrototypeOf(handle) as {
    writeFile: (this: unknown, data: unknown, ...rest: unknown[]) => Promise<void>;
  };
  await handle.close();
  const original = proto.writeFile;
  vi.spyOn(proto, 'writeFile').mockImplementation(async function (this: unknown, data, ...rest) {
    if (typeof data === 'string' && data.includes('"type":"turn/end"')) {
      await new Promise((resolve) => setTimeout(resolve, ms));
    }
    return original.call(this, data, ...rest);
  });
}

/** 說一句話並把這一輪折完。 */
async function say(server: RunningServe, threadId: string): Promise<void> {
  const client = await serveClient(server);
  const events = await client.openEvents(threadId);
  await client.runStart(threadId, '說點什麼');
  await foldTurn(events);
  void events.return?.(undefined).catch(() => undefined);
}

describe('同一個 home 起兩台 serve', () => {
  it(
    '第二台丟 HomeInUseError，訊息講出 home、鎖檔、lsof',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const { dir, env } = newHome();
      await start(env);

      const second = start(env);
      await expect(second).rejects.toThrow(HomeInUseError);
      const lockPath = join(dir, HOME_LOCK_FILE_NAME);
      await expect(second).rejects.toThrow(dir);
      await expect(second).rejects.toThrow(`lsof ${lockPath}`);
      await expect(second).rejects.toThrow(HARNESS_HOME_ENV);
    },
  );

  it('第二台被拒之後，home 底下一個位元組、一個 mtime 都沒動（釘選與插件快照都在）', async () => {
    const { dir, env } = newHome();
    const lines: string[] = [];
    const first = await start(env, { lines });
    await say(first, 'pinned');
    const client = await serveClient(first);
    await client.threadPin('pinned');
    expect(existsSync(join(dir, THREAD_ORGANIZATION_FILE))).toBe(true);
    expect(existsSync(join(dir, PLUGIN_SNAPSHOT_FILE_NAME))).toBe(true);
    // 取基線之前要等第一台寫完：用戶端看到 turn/end 的時候，紀錄的尾巴還沒落盤（見 untilTurnEndIsOnDisk）。
    await untilTurnEndIsOnDisk(dir, 'pinned');
    await untilStatsSettled(first, lines);
    const before = tree(dir);

    // 換一組 `--patch` 的話，沒擋住的第二台會把快照換成自己那一份；這裡不給 `--patch` 也一樣要擋。
    await expect(start(env)).rejects.toThrow(HomeInUseError);

    expect(tree(dir)).toEqual(before);
  }, 60000);

  it('寫入佇列慢的時候，取基線會等到 turn/end 落盤才放行（模擬 Node 26 上偶發的競態）', async () => {
    await delayTurnEndFlush(80);
    const { dir, env } = newHome();
    const lines: string[] = [];
    const first = await start(env, { lines });
    await say(first, 'pinned');
    // 前提：用戶端已經折完這一輪，紀錄的尾巴卻還沒到——競態是真的存在，不是這個測試自己捏的。
    expect(await lastEventType(dir, 'pinned')).not.toBe('turn/end');

    await untilTurnEndIsOnDisk(dir, 'pinned');

    expect(await lastEventType(dir, 'pinned')).toBe('turn/end');
    // 之後不再有第一台自己的寫入：隔一段時間，指紋不變。
    await untilStatsSettled(first, lines);
    const settled = tree(dir);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(tree(dir)).toEqual(settled);
  }, 60000);

  it(
    '第二台被拒之前，連變更紀錄都沒建（鎖排在 prepareJournal 之前）',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const { dir, env } = newHome();
      await start(env);
      // 沒有紀錄檔的狀態：沒擋住的第二台會在 prepareJournal 建一個空的。
      const journal = join(dir, PLUGIN_JOURNAL_FILE_NAME);
      rmSync(journal, { force: true });

      await expect(start(env)).rejects.toThrow(HomeInUseError);

      expect(existsSync(journal)).toBe(false);
    },
  );

  it(
    '第一台 close() 之後，同一個 home 第二台起得來',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const { env } = newHome();
      const first = await start(env);
      await first.close();
      servers.length = 0;

      const second = await start(env);
      await say(second, 'a');
    },
  );

  it(
    '第一台在拿鎖之後起不來，也放鎖：修好之後同一個行程裡再起一台，起得來',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const { dir, env } = newHome();
      // 權限過寬的整理檔：`ThreadOrganization.open` 拒絕，發生在拿鎖之後、綁 port 之前。
      const organization = join(dir, THREAD_ORGANIZATION_FILE);
      writeFileSync(organization, '{"version":1,"pinnedThreadIds":[],"archivedThreadIds":[]}');
      chmodSync(organization, 0o644);
      await expect(start(env)).rejects.toThrow(/其他使用者讀得到/u);

      chmodSync(organization, 0o600);
      await say(await start(env), 'a');
    },
  );

  it('不同的 home 互不影響', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    await start(newHome().env);
    await start(newHome().env);
  });
});

describe('放鎖是 close() 的最後一步', () => {
  it('收尾期間（thread、插件、根都在卸載）鎖一直握著；close() 回來之後才放', async () => {
    const { dir, env } = newHome();
    const marker = join(dir, 'probe.marker');
    const arm = join(dir, 'probe.arm');
    process.env['HOME_LOCK_PROBE_MARKER'] = marker;
    process.env['HOME_LOCK_PROBE_ARM'] = arm;
    process.env['HOME_LOCK_PROBE_HOME'] = dir;
    try {
      const server = await runServe({
        argv: ['--port', '0', '--patch', probePatch],
        log: () => undefined,
        env,
      });
      if (server === undefined) throw new Error('runServe 沒有起來');
      servers.push(server);
      await say(server, 'a');

      writeFileSync(arm, '');
      await server.close();
      servers.length = 0;

      const reports = readFileSync(marker, 'utf8')
        .split('\n')
        .filter((l) => l.length > 0);
      // 至少一次收尾回報過，而且每一次鎖都還握著。
      expect(reports.length).toBeGreaterThan(0);
      expect(reports).toEqual(reports.map(() => 'held'));
      // 收完之後鎖放了。
      const after = await start(env);
      await after.close();
    } finally {
      delete process.env['HOME_LOCK_PROBE_MARKER'];
      delete process.env['HOME_LOCK_PROBE_ARM'];
      delete process.env['HOME_LOCK_PROBE_HOME'];
    }
  }, 60000);
});

describe('一次性的 CLI 與 plugin-change 不被 serve 的鎖擋', () => {
  it(
    'serve 跑著時，同一個 home 的 plugin-change 照常寫進變更紀錄',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const { env } = newHome();
      await start(env);
      const result = await changePlugin({ op: 'disable', id: 'todo' }, { env });
      expect(result).toMatchObject({ outcome: 'recorded' });
    },
  );
});

describe('收尾時放鎖失敗', () => {
  it(
    'close 把放鎖的錯拋出來，同一個 home 之後起得來',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const { env } = newHome();
      const server = await start(env, { homeLock: failFirstUnlock(perlFlock(spawnerFlock)) });
      await expect(server.close()).rejects.toThrow('unlock boom');
      await start(env);
    },
  );

  it(
    '起不來時放鎖又失敗：拋起動的錯，日誌看得到放鎖的錯',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const taken = await start(newHome().env);
      const lines: string[] = [];
      const attempt = runServe({
        argv: ['--port', new URL(taken.url).port],
        log: (line) => lines.push(line),
        env: newHome().env,
        homeLock: failFirstUnlock(perlFlock(spawnerFlock)),
      });
      await expect(attempt).rejects.toThrow('EADDRINUSE');
      expect(lines.join('\n')).toContain('unlock boom');
    },
  );
});

describe('平台拿不到 flock 與其他錯誤分得開', () => {
  const failing = (code: string) => async (): Promise<never> => {
    throw Object.assign(new Error(`boom ${code}`), { code });
  };

  it(
    'ERR_FLOCK_UNAVAILABLE：照常起來，伺服器日誌講一行；第二台也不被擋',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const { env } = newHome();
      const lines: string[] = [];
      const first = await start(env, { lines, homeLock: failing('ERR_FLOCK_UNAVAILABLE') });
      const notice = lines.filter((line) => line.includes('[home 鎖]'));
      expect(notice).toHaveLength(1);
      expect(notice[0]).toContain('不擋第二個 serve');
      expect(notice[0]).toContain('boom ERR_FLOCK_UNAVAILABLE');

      await start(env, { homeLock: failing('ERR_FLOCK_UNAVAILABLE') });
      await expect(first.close()).resolves.toBeUndefined();
    },
  );

  it('EACCES：serve 起不來，錯誤原樣，不是 HomeInUseError，也不吞成「退到不鎖」', async () => {
    const { env } = newHome();
    const lines: string[] = [];
    const attempt = start(env, { lines, homeLock: failing('EACCES') });
    await expect(attempt).rejects.toThrow('boom EACCES');
    await expect(attempt).rejects.not.toThrow(HomeInUseError);
    expect(lines.some((line) => line.includes('[home 鎖]'))).toBe(false);
  });
});
