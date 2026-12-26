/**
 * `serve` 那條路上的會話日誌落盤。
 *
 * CLI 那半在 [`session-log-durability.test.ts`](./session-log-durability.test.ts)，
 * 上游那半在 `@nexus/core` 的 `session-persistence.test.ts`。這一檔只問 `serve` 獨有的
 * 三件事，而三件都不是 CLI 那條路上存在的問題：
 *
 * 1. **一個專案目錄一格、一條 thread 一個檔，重開 server 之後接得回來。** 會話根按目錄分，
 *    檔名就是 thread id，所以同一條 thread 重開之後找得回自己那一份。CLI 的
 *    root 固定叫 `cli`，放在固定的地方會每次都撞，所以它每次一個 run 目錄。
 * 2. **thread id 是呼叫端給的。** 它會出現在檔名裡，所以兩個壓平後同名的 id 必須落成
 *    兩個檔——不然第二條 thread 的日誌會安靜地消失（`jsonl-session-store.ts` 的
 *    `safeBaseName`）。
 * 3. **披露那一行**：一台正在把每一條 thread 的對話寫上磁碟的 server，畫面上要看得出來。
 */

import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeliverableClient, createWireClient, THREAD_ROOT_MISMATCH } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';
import { openJsonlSessionStore, projectKey, sessionPathsIn } from './jsonl-session-store.js';
import { SESSION_LOG_OFF_DISCLOSURE } from './assembly-root.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import {
  closedSessionEvents,
  orphanLogsUnder,
  rewriteSessionHeader,
  sessionEventsOf,
  sessionHeaderOf,
  sessionsUnder,
} from './session-files.fixture.js';
import { generationLogFilename, SESSION_LOG_FORMAT_VERSION } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { bodyLog, loginToServe, fetchWithCookie, foldTurn, serveClient } from './fixtures.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { SERVE_TEST_TIMEOUT_MS } from './serve-under-test.fixture.js';

let running: RunningServe | undefined;

const { tempDir } = useTempDirs();

afterEach(async () => {
  await running?.close();
  running = undefined;
});

/** 會話根底下，這個專案的那一格。`runServe` 沒給 `cwd`，所以是這個行程的。 */
function projectDirOf(root: string): string {
  return join(root, projectKey(process.cwd()));
}

/** 會話根底下只有這個專案那一格，回它。 */
async function onlyProjectDir(root: string): Promise<string> {
  expect(await readdir(root)).toEqual([projectKey(process.cwd())]);
  return projectDirOf(root);
}

/**
 * 跑完一整輪，讓 `turn/start` 與 `turn/end` 都落地。
 *
 * 折疊器的 `status` 是收線條件——同 `serve.test.ts` 那條，理由也一樣：這一層沒有
 * 「這一輪完了」的單一封包，有的是折出來的狀態。
 */
async function driveTurn(server: RunningServe, threadId: string): Promise<void> {
  const client = await serveClient(server);
  const events = await client.openEvents(threadId);
  const prompt = '把這句話回聲一次。';
  await client.runStart(threadId, prompt);
  await foldTurn(events);
  await events.return?.(undefined);
}

/**
 * 打一次命令通道上的交付預覽（`deliverable.read`），座標固定在 `seq 0`——**接回來的 thread 上，`seq 0` 一定在續接線以下**。
 *
 * 回的是那一次拒絕的文字：兩條路都是 `deliverable_no_anchor`，分得開它們的只有訊息。
 */
async function deliverableRefusal(server: RunningServe, threadId: string): Promise<string> {
  const cookie = await loginToServe(server);
  const withCookie = fetchWithCookie(cookie);
  // **拿歷史就把 thread 建起來了**，`ready` 有它，路由才問得到錨（同 `deliverable-files.test.ts`）。
  const page = await createWireClient({ baseUrl: server.url, fetch: withCookie }).threadHistory(
    threadId,
  );
  if (page.kind !== 'ok') throw new Error(`歷史拿不到：${page.message}`);
  const read = await createDeliverableClient({ baseUrl: server.url, fetch: withCookie }).read(
    threadId,
    { seq: 0, index: 0 },
  );
  if (read.kind !== 'ok' || read.result.ok) throw new Error('應該被拒');
  return read.result.error.message;
}

/** 這個專案那一格裡 `threadId` 那一份的事件，經 `session-files.fixture.ts`。 */
function eventsOn(root: string, threadId: string): Promise<SessionEvent[]> {
  return sessionEventsOf(projectDirOf(root), threadId);
}

/** 同一份的日誌檔（世代檔：第一行是 header 行，事件從第二行起）。只給要動位元組的（補行、改行、比原文）。 */
function logOn(root: string, threadId: string): string {
  return sessionPathsIn(projectDirOf(root), threadId).log;
}

/** 世代檔的 header 行（不含換行）。 */
async function headerLineOn(root: string, threadId: string): Promise<string> {
  const text = await readFile(logOn(root, threadId), 'utf8');
  return text.slice(0, text.indexOf('\n'));
}

describe('serve 的 --session-log', () => {
  it('每條 thread 一個檔，seq 各自從 0 連續', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    const root = tempDir('nexus-serve-log-');
    running = await runServe({
      argv: ['--port', '0', '--session-log', root],
      log: () => undefined,
      env: {},
    });
    const started = running as RunningServe;
    await driveTurn(started, 'alpha');
    await driveTurn(started, 'beta');
    // 收線會排空並關檔——落盤的驗收只有在 `close()` 之後才成立。
    await started.close();
    running = undefined;

    const runDir = await onlyProjectDir(root);
    const sessions = (await sessionsUnder(runDir)).sort((a, b) => a.id.localeCompare(b.id));
    expect(sessions.map((session) => session.id)).toEqual(['alpha', 'beta']);

    for (const session of sessions) {
      const events = await closedSessionEvents(session);
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
      expect(events.map((event) => event.type)).toContain('turn/start');
      expect(events.map((event) => event.type)).toContain('turn/end');
    }
  });

  it('header 記的是 thread id', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    const root = tempDir('nexus-serve-log-');
    running = await runServe({
      argv: ['--port', '0', '--session-log', root],
      log: () => undefined,
      env: {},
    });
    const started = running as RunningServe;
    await driveTurn(started, 'gamma');
    await started.close();
    running = undefined;

    const runDir = await onlyProjectDir(root);
    const { header } = await sessionHeaderOf(runDir, 'gamma');
    expect(header.id).toBe('gamma');
    expect(header.parentSession).toBeUndefined();
  });

  /**
   * **這一條擋的是把 `wx` 誤當成護欄。**
   *
   * `thread id` 從 `/threads/:id/...` 進來，是呼叫端給的。`~` 在 URL 路徑段裡是合法的 unreserved
   * 字元；壓平規則要是把 `a~b` 與 `a_b`（線上兩條不同的 thread）壓成同一個檔名，第二條的第一次
   * 寫入撞上 `open(..., 'wx')` 而失敗。**而協調器按設計吞掉那個失敗**（暫停自動路徑、
   * 一行 warn），所以那條 thread 的日誌就這麼沒了，沒有人會發現。
   *
   * `wx` 那條拒絕是留給「未來的 resume 誤開了已存的會話」的絆索
   * （`session-store.ts` 檔頭），不是拿來擋這個的。
   */
  it('壓平後同名的兩條 thread 各自落成一個檔', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    const root = tempDir('nexus-serve-log-');
    running = await runServe({
      argv: ['--port', '0', '--session-log', root],
      log: () => undefined,
      env: {},
    });
    const started = running as RunningServe;
    await driveTurn(started, 'a~b');
    await driveTurn(started, 'a_b');
    await started.close();
    running = undefined;

    const runDir = await onlyProjectDir(root);
    const sessions = await sessionsUnder(runDir);
    expect(sessions).toHaveLength(2);
    // 兩份都真的有內容——「開得起來」與「寫得進去」是兩件事。
    for (const session of sessions) {
      expect((await closedSessionEvents(session)).length).toBeGreaterThan(0);
    }
  });

  /**
   * `env: {}` 沒有 `NEXUS_AGENT_HOME`，所以走的是 `~/.nexus-agent` 那條退路——`HOME` 由
   * `test-home.setup.ts` 逐條換成暫存目錄，這裡當場再確認一次。
   */
  it(
    '沒給旗標就寫進 harness home 底下的 sessions，畫面上講得出那一格',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      expect(homedir().startsWith(tmpdir())).toBe(true);
      const root = join(homedir(), '.nexus-agent', 'sessions');
      const lines: string[] = [];
      running = await runServe({
        argv: ['--port', '0'],
        log: bodyLog(lines),
        env: {},
      });
      await driveTurn(running as RunningServe, 'delta');
      await (running as RunningServe).close();
      running = undefined;

      expect(lines.join('\n')).toContain(`會話日誌：${projectDirOf(root)}`);
      expect(lines.join('\n')).not.toContain('只在記憶體裡');
      const runDir = await onlyProjectDir(root);
      expect((await sessionEventsOf(runDir, 'delta')).length).toBeGreaterThan(0);
    },
  );

  it('NEXUS_AGENT_HOME 給了就落在它底下', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    const home = tempDir('nexus-serve-home-');
    const lines: string[] = [];
    running = await runServe({
      argv: ['--port', '0'],
      log: bodyLog(lines),
      env: { [HARNESS_HOME_ENV]: home },
    });
    expect(lines.join('\n')).toContain(`會話日誌：${projectDirOf(join(home, 'sessions'))}`);
  });

  // 預設的根落在 `--workspace` 底下，就是 home 落在工作區裡：serve 先被 home 跟工作區重疊那一道擋下（它排在 home 鎖之前），
  // 日誌根那一道到不了。日誌根那一道自己的訊息由 CLI 那邊守（`session-log-durability.test.ts`）。
  it('預設的根落在 --workspace 底下時起不來：home 跟工作區重疊那一道先擋', async () => {
    const workspace = tempDir('nexus-serve-ws-');
    await expect(
      runServe({
        argv: ['--port', '0', '--workspace', workspace],
        log: () => undefined,
        env: { [HARNESS_HOME_ENV]: join(workspace, 'home') },
      }),
    ).rejects.toThrow(
      /serve 起不來：下面這些跟 --workspace .*重疊.*harness home（NEXUS_AGENT_HOME）/su,
    );
  });

  it('給了旗標就把落腳處印出來', { timeout: SERVE_TEST_TIMEOUT_MS }, async () => {
    const root = tempDir('nexus-serve-log-');
    const lines: string[] = [];
    running = await runServe({
      argv: ['--port', '0', '--session-log', root],
      log: bodyLog(lines),
      env: {},
    });
    // 印的要是**那一格**，不只是根：根是那一格的前綴，斷言根的話印哪一個都綠。
    expect(lines.join('\n')).toContain(`會話日誌：${projectDirOf(root)}`);
  });

  it('--session-log 不能落在 --workspace 底下', async () => {
    const workspace = tempDir('nexus-serve-ws-');
    await expect(
      runServe({
        argv: ['--port', '0', '--workspace', workspace, '--session-log', join(workspace, 'logs')],
        log: () => undefined,
        env: {},
      }),
    ).rejects.toThrow('--session-log 不能在 --workspace 底下');
  });

  it('--session-log 給空字串是錯的，不是「沒給」', async () => {
    await expect(
      runServe({ argv: ['--port', '0', '--session-log', '  '], log: () => undefined, env: {} }),
    ).rejects.toThrow('--session-log 要給一個目錄路徑');
  });

  // 會話根讀不了在啟動時就報，不等第一條 thread 第一次寫、在背景路徑上變成一行 warn。
  it('--session-log 指到一般檔案：起不來', async () => {
    const file = join(tempDir('nexus-serve-file-'), 'not-a-directory');
    await writeFile(file, '');
    await expect(
      runServe({ argv: ['--port', '0', '--session-log', file], log: () => undefined, env: {} }),
    ).rejects.toThrow(expect.objectContaining({ code: 'ENOTDIR' }));
  });
});

/** 把落盤那一列關掉的夾具。 */
const PERSISTENCE_OFF_PATCH = fileURLToPath(
  new URL('./settings/persistence-off.patch.yml', import.meta.url),
);

/**
 * 清單把落盤關掉，serve 那一半。
 * 不掛 `session-persistence-jsonl`：一條 thread 都不寫、列表列不出來、以前寫過的也不接回來。
 */
describe('serve：清單把落盤關掉', () => {
  it(
    '跑完一輪 sessions 底下什麼都沒有，畫面講只在記憶體裡，列表回列不出來',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      expect(homedir().startsWith(tmpdir())).toBe(true);
      const lines: string[] = [];
      const server = (await runServe({
        argv: ['--port', '0', '--patch', PERSISTENCE_OFF_PATCH],
        log: bodyLog(lines),
        env: {},
      })) as RunningServe;
      running = server;
      await driveTurn(server, 'delta');
      const listed = await (await serveClient(server)).listThreads();
      await server.close();
      running = undefined;

      expect(lines.join('\n')).toContain(SESSION_LOG_OFF_DISCLOSURE);
      expect(listed.kind).toBe('rejected');
      expect(listed.kind === 'rejected' && listed.message).toContain('session-persistence');
      // home 會有（瀏覽器會話的密鑰住在那裡），**`sessions` 不會**。
      await expect(readdir(join(homedir(), '.nexus-agent', 'sessions'))).rejects.toThrow();
    },
  );

  it(
    '以前寫過的 thread 不接回來，那個檔一個位元組都沒動',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      // **兩台都用預設的根**——同一個家、同一格。第一台用 `--session-log` 的話，第二台根本不看那裡，
      // 落盤沒關也碰不到那個檔，這一條就永遠綠。
      const first = (await runServe({
        argv: ['--port', '0'],
        log: () => undefined,
        env: {},
      })) as RunningServe;
      running = first;
      await driveTurn(first, 'echo');
      await first.close();
      const path = sessionPathsIn(
        projectDirOf(join(homedir(), '.nexus-agent', 'sessions')),
        'echo',
      ).log;
      const before = await readFile(path, 'utf8');

      const second = (await runServe({
        argv: ['--port', '0', '--patch', PERSISTENCE_OFF_PATCH],
        log: () => undefined,
        env: {},
      })) as RunningServe;
      running = second;
      await driveTurn(second, 'echo');
      await second.close();
      running = undefined;
      expect(await readFile(path, 'utf8')).toBe(before);
    },
  );

  it('--session-log 跟它矛盾：起不來', async () => {
    const root = join(tempDir('nexus-serve-log-'), 'not-yet');
    await expect(
      runServe({
        argv: ['--port', '0', '--patch', PERSISTENCE_OFF_PATCH, '--session-log', root],
        log: () => undefined,
        env: {},
      }),
    ).rejects.toThrow(/--session-log 跟設定矛盾.*session-persistence/su);
    await expect(readdir(root)).rejects.toThrow();
  });

  // 落盤關掉時日誌根根本不解析，所以日誌根那一道不擋；但 home 裡還有憑證檔、會話密鑰、附件，serve 照樣起不來。
  // 「關掉時不解析預設的根」這件事在 serve 上量不到（預設的根在工作區裡就是 home 在工作區裡），由 CLI 那條守
  // （`session-log-durability.test.ts` 的「預設的根落在 --workspace 底下也不擋」）。
  it('預設的根落在 --workspace 底下：關掉落盤也起不來，home 跟工作區重疊那一道不看落盤', async () => {
    const workspace = tempDir('nexus-serve-ws-');
    await expect(
      runServe({
        argv: ['--port', '0', '--patch', PERSISTENCE_OFF_PATCH, '--workspace', workspace],
        log: () => undefined,
        env: { [HARNESS_HOME_ENV]: join(workspace, 'home') },
      }),
    ).rejects.toThrow(
      /serve 起不來：下面這些跟 --workspace .*重疊.*harness home（NEXUS_AGENT_HOME）/su,
    );
    expect(await readdir(workspace)).toEqual([]);
  });
});

/**
 * 重開 server、同一條 thread——serve 那一半的續接（碰到一個已存的 session id 就
 * resume）。回來的是日誌上推得出來的，對話也從日誌推回模型（門 B 照舊不開；那一半的驗收在
 * `conversation-restore.test.ts`）。
 *
 * **失敗的那幾條都要斷言兩件事**：這條 thread 起不來，而且檔案一個位元組都沒動。只斷言
 * 前一件的話，「退到新開、撞上 `wx`、被收成一行 warn」那條路一樣起不來——而那正是要擋的
 * 靜默遺失。
 */
describe('重開 server 之後接得回同一條 thread', () => {
  async function start(
    root: string,
    extra: readonly string[] = [],
    log: (line: string) => void = () => undefined,
  ): Promise<RunningServe> {
    // 這一檔守的是續接守衛（header 記的根跟這一次的比），要的是「`--workspace` 就是可寫根」那個形狀：
    // 用測試接縫 `workspaceRootOf` 固定成這樣。產品預設（新 thread 配私有根）的續接分類在 `thread-private-root.test.ts`。
    const at = extra.indexOf('--workspace');
    const workspace = at === -1 ? undefined : resolve(extra[at + 1] as string);
    running = await runServe({
      argv: ['--port', '0', '--session-log', root, ...extra],
      log,
      env: {},
      ...(workspace !== undefined && { workspaceRootOf: () => workspace }),
    });
    return running as RunningServe;
  }

  async function stop(server: RunningServe): Promise<void> {
    await server.close();
    running = undefined;
  }

  function count(events: readonly SessionEvent[], type: string): number {
    return events.filter((event) => event.type === type).length;
  }

  it(
    '同一個 thread id：同一個檔接著寫，seq 連續，中間只有一顆 end-seed',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const first = await start(root);
      await driveTurn(first, 'alpha');
      await stop(first);
      const second = await start(root);
      await driveTurn(second, 'alpha');
      await stop(second);

      const dir = await onlyProjectDir(root);
      expect((await sessionsUnder(dir)).map((session) => session.id)).toEqual(['alpha']);
      const events = await sessionEventsOf(dir, 'alpha');
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
      expect(count(events, 'session/end-seed')).toBe(1);
      expect(count(events, 'turn/start')).toBe(2);
      expect(await orphanLogsUnder(root)).toEqual([]);
    },
  );

  /**
   * 當掉那一輪的收尾寫回檔上：上一個行程死在
   * 一輪中間、一次工具呼叫沒結果，續接之後檔上依序是原有事件、補的 `tool/result`、`turn/end {interrupted}`、
   * `session/end-seed`；再重開一次，不再補。
   */
  it(
    '當掉的那一輪：補結與 turn/end interrupted 寫在 end-seed 前面，再重開不重補',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const first = await start(root);
      await driveTurn(first, 'alpha');
      await stop(first);

      const log = logOn(root, 'alpha');
      const before = await eventsOn(root, 'alpha');
      const tail = [
        { type: 'turn/start', data: { kind: 'message', text: '跑到一半' } },
        { type: 'tool/call', data: { callId: 'dead-1', name: 'write_file', arguments: '{}' } },
      ].map((event, index) => ({ ...event, seq: before.length + index, time: 1 }));
      await appendFile(log, `${tail.map((event) => JSON.stringify(event)).join('\n')}\n`);

      const second = await start(root);
      await driveTurn(second, 'alpha');
      await stop(second);
      const third = await start(root);
      await driveTurn(third, 'alpha');
      await stop(third);

      const events = await eventsOn(root, 'alpha');
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
      const at = before.length + 2;
      expect(events.slice(at, at + 3).map((event) => event.type)).toEqual([
        'tool/result',
        'turn/end',
        'session/end-seed',
      ]);
      expect(events[at]).toMatchObject({
        data: { callId: 'dead-1', isError: true, error: { code: 'TOOL_OUTCOME_UNKNOWN' } },
      });
      expect(events[at + 1]).toMatchObject({ data: { reason: { kind: 'interrupted' } } });
      expect(
        events.filter(
          (event) => event.type === 'turn/end' && event.data.reason?.kind === 'interrupted',
        ),
      ).toHaveLength(1);
    },
  );

  /** 日誌上 root 的核准政策事件，照 seq 排。 */
  function policies(events: readonly SessionEvent[]) {
    return events.filter((event) => event.type === 'approval/policy').map((event) => event.data);
  }

  it(
    '核准政策跨重啟（#437）：記著 never 的日誌，重開之後仍是 never，而且空轉的續接不讓日誌長',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const first = await start(root);
      await driveTurn(first, 'alpha');
      await stop(first);
      const log = logOn(root, 'alpha');
      const before = await eventsOn(root, 'alpha');
      expect(policies(before)).toEqual([{ policy: 'ask' }]);

      // 上一次跑到一半切成 never（這一步的切換入口在 `/permission`，這裡直接把那一顆寫進檔，量的是續接這一半）。
      await appendFile(
        log,
        `${JSON.stringify({ type: 'approval/policy', data: { policy: 'never' }, seq: before.length, time: 1 })}\n`,
      );

      const second = await start(root);
      await driveTurn(second, 'alpha');
      await stop(second);
      const third = await start(root);
      await driveTurn(third, 'alpha');
      await stop(third);

      // 重開兩次之後，日誌上還是 [ask, never]：續接從最後一顆起算，沒有被預設的 ask 蓋回去，也沒有每次重釘一顆。
      const events = await eventsOn(root, 'alpha');
      expect(policies(events)).toEqual([{ policy: 'ask' }, { policy: 'never' }]);
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
    },
  );

  it(
    '核准政策跨重啟（#437）：#437 以前的日誌沒有這一顆，照 ask 起算並補上一顆',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const first = await start(root);
      await driveTurn(first, 'alpha');
      await stop(first);
      const log = logOn(root, 'alpha');
      // 把這一顆從檔上拿掉，重排 seq：等於一份沒有核准政策事件的舊日誌。
      const [headerLine, head, ...rest] = (await readFile(log, 'utf8'))
        .split('\n')
        .filter((line) => line !== '');
      const kept = rest
        .map((line) => JSON.parse(line) as SessionEvent)
        .filter((event) => event.type !== 'approval/policy')
        .map((event, index) => ({ ...event, seq: index + 1 })); // header 行之後的第一顆佔 seq 0
      await writeFile(
        log,
        `${[headerLine, head, ...kept.map((event) => JSON.stringify(event))].join('\n')}\n`,
      );

      const second = await start(root);
      await driveTurn(second, 'alpha');
      await stop(second);
      const events = await eventsOn(root, 'alpha');
      expect(policies(events)).toEqual([{ policy: 'ask' }]);
      expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index));
    },
  );

  it(
    '日誌壞了：這條 thread 起不來，檔案一個位元組都沒動',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const first = await start(root);
      await driveTurn(first, 'alpha');
      await stop(first);
      const log = logOn(root, 'alpha');
      const lines = (await readFile(log, 'utf8')).split('\n');
      // lines[0] 是 header 行：壞的是第一顆事件。
      lines[1] = '{壞的';
      await writeFile(log, lines.join('\n'));
      const before = await readFile(log, 'utf8');

      const second = await start(root);
      await expect(driveTurn(second, 'alpha')).rejects.toThrow();
      await stop(second);
      expect(await readFile(log, 'utf8')).toBe(before);
    },
  );

  /**
   * 這一版讀不懂的日誌：原始檔的位置記進伺服器日誌，
   * 讓管理員找得到；**回給瀏覽器的錯誤不帶路徑**——多人共用的主機不把目錄結構交給每一個打開那條 thread 的人。
   */
  it(
    '日誌比這一版新：起不來，伺服器日誌有原始日誌的路徑，回給 client 的錯誤沒有',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const first = await start(root);
      await driveTurn(first, 'alpha');
      await stop(first);
      // 會話目錄裡多一份比這一版新的世代：這一版的世代檔原樣抄過去，只把 header 行的版號換成下一版。
      const current = await readFile(logOn(root, 'alpha'), 'utf8');
      const newline = current.indexOf('\n');
      const stored = JSON.parse(current.slice(0, newline)) as Record<string, unknown>;
      const log = join(
        sessionPathsIn(projectDirOf(root), 'alpha').sessionDirectory,
        generationLogFilename(SESSION_LOG_FORMAT_VERSION + 1),
      );
      await writeFile(
        log,
        `${JSON.stringify({ ...stored, version: SESSION_LOG_FORMAT_VERSION + 1 })}${current.slice(newline)}`,
      );

      const serverLines: string[] = [];
      const second = await start(root, [], bodyLog(serverLines));
      const cookie = await loginToServe(second);
      const page = await createWireClient({
        baseUrl: second.url,
        fetch: fetchWithCookie(cookie),
      }).threadHistory('alpha');
      await stop(second);
      expect(page.kind).not.toBe('ok');
      // client 拿到固定訊息，原因與路徑只在 serve 的日誌。
      expect(JSON.stringify(page)).toContain('原因記在 serve 的日誌');
      expect(JSON.stringify(page)).not.toContain(log);
      expect(serverLines.some((line) => line.includes(log) && line.includes('alpha'))).toBe(true);
      expect(serverLines.some((line) => line.includes('是比這一版新'))).toBe(true);
    },
  );

  it(
    '別的把手握著：起不來；它放了之後同一台 server 重試接得回來',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const first = await start(root);
      await driveTurn(first, 'alpha');
      await stop(first);
      const holder = await openJsonlSessionStore({ directory: projectDirOf(root) }).resume('alpha');

      const second = await start(root);
      await expect(driveTurn(second, 'alpha')).rejects.toThrow();
      await holder.stored.close();
      await driveTurn(second, 'alpha');
      await stop(second);

      const events = await eventsOn(root, 'alpha');
      expect(count(events, 'turn/start')).toBe(2);
    },
  );

  /**
   * **租約在失敗時放掉了。** 目錄比對在讀回之後、已經拿了租約；擋下之後沒放的話，同一台
   * server 下一次請求（`wire-handler.ts` 說好的重試）撞上的是自己上一次留下的租約。
   */
  it(
    '目錄對不上：擋下；改回來之後同一台 server 重試接得回來',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const first = await start(root);
      await driveTurn(first, 'alpha');
      await stop(first);
      const restore = await rewriteSessionHeader(projectDirOf(root), 'alpha', (header) => ({
        ...header,
        cwd: '/別的地方',
      }));
      const log = logOn(root, 'alpha');
      const before = await readFile(log, 'utf8');

      const second = await start(root);
      await expect(driveTurn(second, 'alpha')).rejects.toThrow();
      expect(await readFile(log, 'utf8')).toBe(before);
      await restore();
      await driveTurn(second, 'alpha');
      await stop(second);
    },
  );

  /**
   * **第二道守衛也接在 serve 上**。
   *
   * 這一條要單獨存在的理由：`cwd` 那一格在這裡**全程一樣**（`runServe` 沒給 `cwd`，兩台
   * server 都是這個行程的目錄），所以上面那條目錄守衛從頭到尾放行——紅起來的只可能是工作區
   * 那一道。只在 CLI 那側測的話，「serve 也接上了」這個宣稱會無聲失效。
   *
   * 租約那一半同上一條：擋下之後要放掉，同一台 server 換回對的根才重試得了。
   */
  it(
    '換了 --workspace：擋下；換回來之後同一台 server 重試接得回來',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const workspace = tempDir('nexus-serve-resume-ws-');
      const other = tempDir('nexus-serve-resume-ws2-');
      const first = await start(root, ['--workspace', workspace]);
      await driveTurn(first, 'alpha');
      await stop(first);
      // 前提：header 真的記了那一格。沒記的日誌照設計是放行的，下面那句證不了東西。
      expect((await sessionHeaderOf(projectDirOf(root), 'alpha')).header.workspaceRoot).toBe(
        workspace,
      );
      const log = logOn(root, 'alpha');
      const before = await readFile(log, 'utf8');

      const lines: string[] = [];
      const second = await start(root, ['--workspace', other], (line) => lines.push(line));
      await expect(driveTurn(second, 'alpha')).rejects.toThrow();
      expect(await readFile(log, 'utf8')).toBe(before);
      // **碼要活著到瀏覽器那端，兩個根留在 serve 的日誌**。只斷言「拋了」的話，有人把 `threadOrError` 的錯
      // 包成一句通用的「thread 不可用」，這一條照樣綠。形狀同下面那條沙箱檢查：協定層回 `rejected`，不是拋。
      const refused = await (await serveClient(second)).slashRun('alpha', '/permission');
      expect(refused).toMatchObject({ kind: 'rejected', code: THREAD_ROOT_MISMATCH });
      expect(JSON.stringify(refused)).not.toContain(workspace);
      expect(JSON.stringify(refused)).not.toContain(other);
      expect(lines.join('\n')).toContain(workspace);
      expect(lines.join('\n')).toContain(other);
      await stop(second);

      const third = await start(root, ['--workspace', workspace]);
      await driveTurn(third, 'alpha');
      await stop(third);
      expect(count(await eventsOn(root, 'alpha'), 'turn/start')).toBe(2);
    },
  );

  /**
   * **`serve-run.ts` 把 header 記的工作區根轉交給路由那一行，唯一的觀察點**。`deliverable-files.test.ts`
   * 那一組全部自己手搭 `createAgent`、直接交那一格，所以拔掉 `serve-run.ts` 那三行它一條都不紅，
   * 而真的 serve 上每一顆重播的交付都會 404。
   *
   * **兩條臂只差 header 有沒有那一格**，其餘一個位元組都不動；兩條都是 404，分得開它們的只有
   * 訊息。順帶把「判準是那一格在不在，不是 `version >= 13`」釘在產品路徑上：第二臂跑完之後
   * 那份 header 的 `version` 已經被續接覆寫成今天這一版，而那一格仍然不在。
   */
  it(
    '接回來之後線以下那些的錨：header 記著就錨得住，沒記就拒——判準不是 version',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const workspace = tempDir('nexus-serve-resume-ws-');
      const first = await start(root, ['--workspace', workspace]);
      await driveTurn(first, 'alpha');
      await stop(first);
      // 前提：第一次真的把那一格寫下去了。沒有這一條，下面兩臂的對比證不了東西。
      expect((await sessionHeaderOf(projectDirOf(root), 'alpha')).header.workspaceRoot).toBe(
        workspace,
      );

      // 第一臂：header 記著根。錨過得了，於是問得到下一道閘——那個 seq 上沒有交付宣告。
      const second = await start(root, ['--workspace', workspace]);
      expect(await deliverableRefusal(second, 'alpha')).toContain('沒有交付宣告');
      await stop(second);

      // 第二臂：把那一格拿掉（13 以前的日誌就長這樣），其餘原封不動。
      await rewriteSessionHeader(
        projectDirOf(root),
        'alpha',
        ({ workspaceRoot: dropped, ...rest }) => {
          expect(dropped).toBe(workspace);
          return rest;
        },
      );

      const third = await start(root, ['--workspace', workspace]);
      expect(await deliverableRefusal(third, 'alpha')).toContain('header 沒記工作區根');
      await stop(third);

      // **續接把 version 覆寫成今天這一版，那一格仍然不在。** 照版本號判的實作會在上一句放行，
      // 然後拿這一次的 `--workspace` 去讀一個沒人驗證過的錨——靜默錯檔。
      // 比磁碟上的版號：經接縫讀出來的 `header.version` 永遠是這一版。
      const rewritten = await sessionHeaderOf(projectDirOf(root), 'alpha');
      expect(rewritten.storedFormatVersion).toBe(SESSION_LOG_FORMAT_VERSION);
      expect(rewritten.header).not.toHaveProperty('workspaceRoot');
    },
  );

  it(
    '沙箱模式跟著回來；日誌記著模式而這一次沒給 --workspace：擋下',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const workspace = tempDir('nexus-serve-resume-ws-');
      const first = await start(root, ['--workspace', workspace]);
      const client = await serveClient(first);
      await client.slashRun('alpha', '/permission read-only');
      await stop(first);

      const lines: string[] = [];
      const bare = await start(root, [], bodyLog(lines));
      // 建不起這條 thread 是協定層的錯（`wire-handler.ts` 的 `threadOrError`）：斜線命令回
      // `rejected`，不是拋。serve 的日誌要講到 `--workspace`——那是人唯一改得動的東西。
      const refused = await (await serveClient(bare)).slashRun('alpha', '/permission');
      expect(refused).toMatchObject({ kind: 'rejected' });
      expect(lines.join('\n')).toContain('--workspace');
      await stop(bare);

      const second = await start(root, ['--workspace', workspace]);
      const reported = await (await serveClient(second)).slashRun('alpha', '/permission');
      await stop(second);
      // 前提：預設是 workspace-write，所以看得到 read-only 才證明是從日誌回來的。
      expect(JSON.stringify(reported)).toContain('read-only');
    },
  );

  /**
   * 日誌裡的模式名認不得：讀回時
   * 不擋，接得回來，照日誌上的值起算。
   */
  it(
    '最後一顆 `sandbox/mode` 被改成 bogus：接得回來，照日誌上的值起算',
    { timeout: SERVE_TEST_TIMEOUT_MS },
    async () => {
      const root = tempDir('nexus-serve-resume-');
      const workspace = tempDir('nexus-serve-resume-ws-');
      const first = await start(root, ['--workspace', workspace]);
      await (await serveClient(first)).slashRun('alpha', '/permission read-only');
      await stop(first);

      // 逐行改，只動最後一顆的 `data.mode`（命令參數裡也有 `read-only`）。
      const log = logOn(root, 'alpha');
      const events = await eventsOn(root, 'alpha');
      const last = events.findLastIndex((event) => event.type === 'sandbox/mode');
      expect(events[last]).toMatchObject({ data: { mode: 'read-only' } });
      const rewritten = events.map((event, index) =>
        index === last ? { ...event, data: { mode: 'bogus' } } : event,
      );
      await writeFile(
        log,
        `${[await headerLineOn(root, 'alpha'), ...rewritten.map((event) => JSON.stringify(event))].join('\n')}\n`,
      );

      const second = await start(root, ['--workspace', workspace]);
      const reported = await (await serveClient(second)).slashRun('alpha', '/permission');
      await stop(second);
      // 前提：真的接回來了，那一格是日誌上的 bogus。
      expect(JSON.stringify(reported)).toContain('bogus');
    },
  );
});
