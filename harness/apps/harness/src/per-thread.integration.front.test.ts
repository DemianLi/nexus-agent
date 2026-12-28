/**
 * per-thread 整合測試：前台、監督行程與對話行程的起動、重起、寫入限制、列表與快照。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';
import { signalPid } from '@nexus/core/src/test-pids.fixture.js';

import { fakeEndpoint, mainOnly } from './log-derived-history.fixture.js';
import { HARNESS_HOME_ENV, harnessSessionsDir } from './harness-home.js';
import { projectKey, sessionPathsIn } from './jsonl-session-store.js';
import {
  childrenRunning,
  liveThreadsOf,
  replies,
  settled,
  SUPERVISOR,
  turn,
  usePerThread,
  WARM,
} from './per-thread.fixture.js';
import type { ScriptedTurn } from './scripted-model.js';

const { temps, start, clientOf, muxClientOf } = usePerThread();

describe.skipIf(SUPERVISOR === undefined)('per-thread：監督行程、前台與對話行程', () => {
  it('一條 thread 一個對話行程；前台被殺，監督行程重起它，對話行程不斷、下一輪照常；起好過的前台再死超過起動失敗上限次也照樣重起', async () => {
    const running = await start([{ content: '第一輪的回覆。' }, { content: '第二輪的回覆。' }]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));

    expect(replies(await turn(client, 'thread-a', '你好'))).toEqual(['第一輪的回覆。']);
    const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
    expect(conversations).toHaveLength(1 + WARM);

    const [front] = childrenRunning(supervisor, 'front-process');
    expect(front).toBeDefined();
    signalPid(front!, 'SIGKILL');
    const again = await clientOf(await running.loginUrl(2));
    expect(childrenRunning(supervisor, 'front-process')).not.toContain(front);
    expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);

    // 腳本吃到第二輪：是同一個對話行程、同一份組裝接著答，不是重起的。
    expect(replies(await turn(again, 'thread-a', '再一輪'))).toEqual(['第二輪的回覆。']);
    expect(childrenRunning(supervisor, 'conversation-process')).toEqual(conversations);

    for (let login = 3; login <= 7; login += 1) {
      const [next] = childrenRunning(supervisor, 'front-process');
      signalPid(next!, 'SIGKILL');
      await running.loginUrl(login);
    }
    expect(running.child.exitCode).toBeNull();
  }, 180_000);

  it('對話行程起在自己的暫存目錄、上了寫入限制，起動時那一行講出來；照樣講得完一輪', async () => {
    const running = await start([{ content: '受限也答得出來。' }]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    expect(replies(await turn(client, 'thread-a', '你好'))).toEqual(['受限也答得出來。']);
    const conversations = await settled(supervisor, 'conversation-process', 1 + WARM);
    expect(conversations).toHaveLength(1 + WARM);
    const line = running
      .log()
      .split('\n')
      .find((text) => text.includes('對話行程：'));
    expect(line).toBeDefined();
    const required = process.env.NEXUS_REQUIRE_LANDLOCK === '1';
    if (required) expect(line).not.toContain('沒有 Landlock');
    const confined = !line!.includes('沒有 Landlock');
    const tmpdirs = conversations.map((pid) => {
      const environ = readFileSync(`/proc/${String(pid)}/environ`, 'utf8').split('\0');
      const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
      // 上 Landlock 之前先設 no_new_privs：設了就是規則那一段跑過了（套用失敗的話行程根本起不來）。
      expect(/^NoNewPrivs:\s+(\d)$/mu.exec(status)?.[1]).toBe(confined ? '1' : '0');
      return environ.find((entry) => entry.startsWith('TMPDIR='))?.slice('TMPDIR='.length);
    });
    for (const tmpdir of tmpdirs) {
      expect(tmpdir).toMatch(new RegExp(`^${join(running.home, 'run')}/t\\d+$`, 'u'));
    }
    expect(new Set(tmpdirs).size).toBe(tmpdirs.length);
  }, 180_000);

  it('舊 thread（header 記的根就是 --workspace）在寫入限制下寫得進工作區，新 thread 照樣在私有根', async () => {
    const dir = realpathSync(await mkdtemp(join(tmpdir(), 'nexus-per-thread-legacy-')));
    temps.trackTemp(dir);
    const workspace = join(dir, 'workspace');
    await mkdir(workspace);
    const serveArgs = ['--workspace', workspace];
    const write = (path: string): ScriptedTurn => ({
      content: '',
      toolCalls: [{ name: 'write_file', args: { file_path: path, content: 'x' } }],
    });

    const first = await start([{ content: '先開一條。' }], '', undefined, [], { dir, serveArgs });
    await turn(await clientOf(await first.loginUrl(1)), 'thread-old', '你好');
    signalPid(first.pid, 'SIGTERM');
    await new Promise((resolve) => first.child.once('exit', resolve));

    const log = sessionPathsIn(
      join(harnessSessionsDir({ [HARNESS_HOME_ENV]: first.home }), projectKey(dir)),
      'thread-old',
    ).log;
    const [header, ...rest] = (await readFile(log, 'utf8')).split('\n');
    const parsed = JSON.parse(header!) as { workspaceRoot?: string };
    expect(parsed.workspaceRoot).toContain(join(first.home, 'thread-roots'));
    parsed.workspaceRoot = workspace;
    await writeFile(log, [JSON.stringify(parsed), ...rest].join('\n'), 'utf8');

    const second = await start([write('/legacy.txt'), { content: '寫好了。' }], '', undefined, [], {
      dir,
      serveArgs,
    });
    const client = await clientOf(await second.loginUrl(1));
    expect(replies(await turn(client, 'thread-old', '寫一個檔'))).toContain('寫好了。');
    expect(await readFile(join(workspace, 'legacy.txt'), 'utf8')).toBe('x');
    rmSync(join(workspace, 'legacy.txt'));
    expect(replies(await turn(client, 'thread-new', '寫一個檔'))).toContain('寫好了。');
    expect(existsSync(join(workspace, 'legacy.txt'))).toBe(false);
    const newLog = sessionPathsIn(
      join(harnessSessionsDir({ [HARNESS_HOME_ENV]: second.home }), projectKey(dir)),
      'thread-new',
    ).log;
    const newHeader = JSON.parse((await readFile(newLog, 'utf8')).split('\n')[0]!) as {
      workspaceRoot: string;
    };
    expect(await readFile(join(newHeader.workspaceRoot, 'legacy.txt'), 'utf8')).toBe('x');
  }, 240_000);

  it('前台被殺時有一輪在跑：重新登入之後，全域下行重開得了，新前台從對話行程接回在跑與跑完', async () => {
    const reply = `慢慢串的回覆${'，還在串'.repeat(10)}。`;
    let finishReply = (): void => {};
    const held = new Promise<void>((resolve) => (finishReply = resolve));
    const model = await fakeEndpoint(
      mainOnly(() => ({ content: reply, delayUntil: held })),
      true,
    );
    onTestFinished(async () => {
      finishReply();
      await model.close();
    });
    const running = await start([], '', undefined, [], { liveBaseUrl: model.baseURL });
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    const downlink = new AbortController();
    await client.openEvents('thread-r', { signal: downlink.signal });
    await client.runStart('thread-r', '你好');

    const [front] = childrenRunning(supervisor, 'front-process');
    signalPid(front!, 'SIGKILL');
    // 登入的狀態住在前台的記憶體：新前台不認重啟之前那顆 cookie，網頁要重新登入（對話行程與那一輪照跑）。
    const reconnected = await clientOf(await running.loginUrl(2));
    const runningInList = async (): Promise<boolean | undefined> => {
      const outcome = await reconnected.listThreads();
      if (outcome.kind !== 'ok') return undefined;
      return outcome.result.items.find(({ threadId }) => threadId === 'thread-r')?.running;
    };
    const feedLine = new AbortController();
    const feed = await reconnected.openThreadFeed(feedLine.signal);
    const statuses: boolean[] = [];
    void (async () => {
      for await (const frame of feed) {
        if (frame.type === 'status' && frame.threadId === 'thread-r') statuses.push(frame.running);
      }
    })().catch(() => {});
    // 狀態不補送（`openThreadFeed` 的契約）：線開好之後的「在跑」從列表拿，跑完那一顆由新前台的線送。
    await expect.poll(runningInList, { timeout: 20_000 }).toBe(true);
    finishReply();
    await expect.poll(() => statuses.at(-1), { timeout: 30_000 }).toBe(false);
    await expect.poll(runningInList, { timeout: 20_000 }).toBe(false);

    const history = await reconnected.threadHistory('thread-r');
    expect(history.kind).toBe('ok');
    expect(JSON.stringify(history)).toContain('還在串');
    downlink.abort();
    feedLine.abort();
  }, 180_000);

  it('下行走 WebSocket mux：經前台轉給對話行程，一輪照常串完', async () => {
    const running = await start([{ content: '經 mux 串過來的回覆。', tokenDelayMs: 10 }]);
    const client = await muxClientOf(await running.loginUrl(1));
    expect(replies(await turn(client, 'thread-mux', '你好'))).toEqual(['經 mux 串過來的回覆。']);
  }, 180_000);

  it('兩條 thread 各一個對話行程', async () => {
    const running = await start([{ content: '回覆。' }]);
    const client = await clientOf(await running.loginUrl(1));
    expect(replies(await turn(client, 'thread-a', '你好'))).toEqual(['回覆。']);
    expect(replies(await turn(client, 'thread-b', '你好'))).toEqual(['回覆。']);
    expect(await settled(running.pid, 'conversation-process', 2 + WARM)).toHaveLength(2 + WARM);
  }, 180_000);

  it('列表讀前台的索引（#725）：日誌是對話行程寫的，講完、改名之後立刻列就看得到', async () => {
    const running = await start([{ content: '回覆。' }]);
    const client = await clientOf(await running.loginUrl(1));
    const listed = async () => {
      const outcome = await client.listThreads();
      if (outcome.kind !== 'ok') throw new Error(`列表失敗：${outcome.message}`);
      return outcome.result.items;
    };
    // 不 poll：前台的存放處看不到對話行程的寫入，靠轉送與全域下行標起來、重讀前請對話行程排空。
    // 漏了其中一環就要等 30 秒的背景重掃，這裡立刻就紅。
    await turn(client, 'thread-a', '第一條');
    expect((await listed()).map(({ threadId }) => threadId)).toEqual(['thread-a']);
    await turn(client, 'thread-b', '第二條');
    expect((await listed()).map(({ threadId }) => threadId)).toEqual(['thread-b', 'thread-a']);
    expect(await client.threadRename('thread-a', '改過的名字')).toMatchObject({
      kind: 'ok',
      result: { ok: true },
    });
    expect((await listed()).find(({ threadId }) => threadId === 'thread-a')?.title).toBe(
      '改過的名字',
    );
  }, 180_000);

  it('plugin 對照快照：前台列出對話行程裡活著的 thread（只看過歷史的也算），行程收掉就拿掉', async () => {
    const running = await start([{ content: '回覆。' }], '', undefined, [
      '--read-only-idle-ms',
      '1500',
    ]);
    const client = await clientOf(await running.loginUrl(1));
    const liveThreads = (): Promise<string[]> => liveThreadsOf(running.home);
    expect(await liveThreads()).toEqual([]);

    expect((await client.threadHistory('thread-p')).kind).toBe('ok');
    await expect.poll(liveThreads, { timeout: 15_000 }).toEqual(['thread-p']);
    // 只讀的閒置時間一到，監督行程收掉那個行程（`down`）：快照不再列它。
    await expect.poll(liveThreads, { timeout: 15_000 }).toEqual([]);
  }, 180_000);
});
