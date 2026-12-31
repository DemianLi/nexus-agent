/**
 * 補貼標籤的產品路徑（#4657），單行程：從 `runServe --live` 起量，管理員經 `/admin/label-backfill` 操作，對手方是本機假端點。
 * 舊對話直接寫進會話目錄。per-thread 的見 `../per-thread.integration.label-backfill.test.ts`。
 *
 * **零憑證、零外部連線。**
 */

import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  LABEL_BACKFILL_PATH,
  LABEL_BACKFILL_PREVIEW_PATH,
  TURN_LABEL_CORRECTIONS_PATH,
  TURN_TOPICS_PATH,
  USAGE_STATS_PATH,
} from '@nexus/wire';
import type {
  LabelBackfillJob,
  LabelBackfillPreview,
  LabelBackfillPreviewResponse,
  LabelBackfillStatus,
  TurnTopicList,
  UsageStatsReady,
} from '@nexus/wire';
import { buildForkSeed } from '@nexus/core';
import type { SessionEvent } from '@nexus/core';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { ACCOUNT_AUDIT_FILE } from '../accounts/account-audit.js';
import { bodyLog, fetchWithCookie, loginToServe, serveClient } from '../fixtures.js';
import { HARNESS_HOME_ENV } from '../harness-home.js';
import { projectKey, sessionPathsIn } from '../jsonl-session-store.js';
import { runLabelBackfillCli } from '../label-backfill-cli.js';
import { LIVE_API_KEY_ENV } from '../live-model.js';
import { runServe } from '../serve-run.js';
import type { RunningServe } from '../serve-run.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { ThreadDeletions } from '../thread-deletion.js';
import { LogScript, writeLog } from '../turn-stats/turn-stats.fixture.js';
import type { HeaderFields } from '../turn-stats/turn-stats.fixture.js';
import { FAKE_KEY, patchFor, startEndpoint, until } from './turn-label-serve.fixture.js';

const { tempDir } = useTempDirs();
const LABELED = '{"topics":["policy"],"status":"answered"}';
const EMPTY = { labeled: 0, skipped: 0, failed: 0, deleted: 0 };
const DAY = 86_400_000;
/** 舊對話的提問時間：昨天這時候。 */
const PAST = Date.now() - DAY;

let endpoint: Awaited<ReturnType<typeof startEndpoint>>;
let running: RunningServe | undefined;
let home: string;
let logged: string[];
/** 有的話，serve 用這個 `--workspace` 起。 */
let workspace: string | undefined;

beforeEach(async () => {
  vi.stubEnv(LIVE_API_KEY_ENV, FAKE_KEY);
  endpoint = await startEndpoint();
  endpoint.setLabelReply(LABELED);
  home = tempDir('nx-fill-');
  logged = [];
  workspace = undefined;
});
afterEach(async () => {
  await running?.close();
  running = undefined;
  await endpoint.close();
  vi.unstubAllEnvs();
});

const sessionsDir = (): string => join(home, 'sessions', projectKey(process.cwd()));

function seed(id: string, events: readonly SessionEvent[], header: HeaderFields = {}): void {
  writeLog(sessionsDir(), id, events, { cwd: process.cwd(), createdAt: PAST, ...header });
}

/** 一條舊對話，每一題都答完、沒有標籤。 */
function asked(id: string, questions: readonly string[], at = PAST): LogScript {
  const script = new LogScript([], at, id);
  for (const question of questions) script.wait(1_000).answered(question, '答');
  seed(id, script.events);
  return script;
}

async function boot(labels = true, persistence = true): Promise<RunningServe> {
  running = (await runServe({
    argv: [
      '--port',
      '0',
      '--live',
      '--patch',
      await patchFor(tempDir('nx-fill-patch-'), endpoint.baseUrl, labels, persistence),
      ...(workspace === undefined ? [] : ['--workspace', workspace]),
    ],
    log: bodyLog(logged),
    env: { [HARNESS_HOME_ENV]: home },
  })) as RunningServe;
  return running;
}

async function shut(): Promise<void> {
  const serve = running;
  running = undefined;
  await serve?.close();
}

type Role = 'user' | 'buyer-admin' | 'developer-admin';

/** 用某個角色打管理路由。 */
async function as(role: Role = 'buyer-admin') {
  const fetch = fetchWithCookie(await loginToServe(running!, { as: { id: role, role } }));
  const send = (path: string, body?: unknown) =>
    fetch(new URL(path, `${running!.url}/`), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const read = async <T>(path: string): Promise<T> => (await send(path)).json() as Promise<T>;
  const preview = (askedBefore = Date.now() + 1) =>
    vi.waitFor(
      async () => {
        const answer = await read<LabelBackfillPreviewResponse>(
          `${LABEL_BACKFILL_PREVIEW_PATH}?askedBefore=${String(askedBefore)}`,
        );
        expect(answer.state).toBe('ready');
        return { ...(answer as LabelBackfillPreview), askedBefore };
      },
      { timeout: 15_000, interval: 20 },
    );
  const start = async () => {
    const { unlabeled, relabel, askedBefore } = await preview();
    const response = await send(LABEL_BACKFILL_PATH, {
      action: 'start',
      askedBefore,
      expected: unlabeled + relabel,
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as LabelBackfillStatus).job!;
  };
  const job = async (): Promise<LabelBackfillJob> =>
    (await read<LabelBackfillStatus>(LABEL_BACKFILL_PATH)).job!;
  const ended = (state = 'done') =>
    vi.waitFor(
      async () => {
        const now = await job();
        expect(now.state).toBe(state);
        return now;
      },
      { timeout: 30_000, interval: 20 },
    );
  return { send, read, preview, start, job, ended };
}

const sentQuestions = (): (string | undefined)[] =>
  endpoint.seen.filter(({ label }) => label).map(({ question }) => question);

async function eventsOf(id: string): Promise<Record<string, unknown>[]> {
  const text = await readFile(sessionPathsIn(sessionsDir(), id).log, 'utf8');
  return text
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const labelsOf = async (id: string) =>
  (await eventsOf(id)).filter(({ type }) => type === 'turn/label').map(({ data }) => data);

async function auditOf(event: string): Promise<Record<string, unknown>[]> {
  return (await readFile(join(home, ACCOUNT_AUDIT_FILE), 'utf8'))
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((record) => record['event'] === event);
}

describe('補貼：按下就定了', () => {
  it('顯示要送 12 次；按下之後又問 3 題、又新增標籤，補貼送的就是那 12 題', async () => {
    const twelve = Array.from({ length: 12 }, (_, index) => `舊的 ${String(index)}`);
    asked('a', twelve.slice(0, 5));
    asked('b', twelve.slice(5));
    await boot();
    const admin = await as();
    expect(await admin.preview()).toMatchObject({ unlabeled: 12, relabel: 0, deleted: 0, open: 0 });
    const release = endpoint.holdLabels();
    const { total } = await admin.start();
    expect(total).toBe(12);
    // 新問的那三題，線上的分類全部失敗：留著沒標籤，補貼也不可以撿走。
    await until(() => sentQuestions().length === 1, '第一題到端點');
    const client = await serveClient(running!);
    endpoint.failLabelsFor(/新的/u);
    release();
    for (const index of [0, 1, 2])
      await client.runStart(`new-${String(index)}`, `新的 ${String(index)}`);
    await admin.send(TURN_TOPICS_PATH, { action: 'add', label: '薪資' });
    expect((await admin.ended()).counts).toEqual({ ...EMPTY, labeled: 12 });
    await until(
      () =>
        sentQuestions().filter((question) => question?.startsWith('新的') === true).length === 3,
      '三題新的各自分類過',
    );
    const old = sentQuestions().filter((question) => question?.startsWith('舊的') === true);
    expect(new Set(old)).toEqual(new Set(twelve));
    expect(await admin.preview()).toMatchObject({ unlabeled: 3, relabel: 0 });
    expect((await labelsOf('a')).length + (await labelsOf('b')).length).toBe(12);
  }, 60_000);

  it('按之前又多了題目：不開始、回 changed，也沒有送', async () => {
    asked('a', ['一']);
    await boot();
    const admin = await as();
    const { askedBefore } = await admin.preview();
    const response = await admin.send(LABEL_BACKFILL_PATH, {
      action: 'start',
      askedBefore,
      expected: 1,
    });
    expect(response.status).toBe(200);
    await admin.ended();
    asked('b', ['二', '三']);
    const more = await admin.send(LABEL_BACKFILL_PATH, {
      action: 'start',
      askedBefore,
      expected: 1,
    });
    expect(more.status).toBe(409);
    expect(await more.json()).toEqual({ error: 'changed' });
    expect(sentQuestions()).toEqual(['一']);
  }, 60_000);

  it('分叉、分叉的分叉：只送分叉之後新問的；子代理的會話不送', async () => {
    const root = asked('root', ['根的']);
    const fork = (parent: LogScript, id: string, question: string): LogScript => {
      const cut = parent.events.findLast(({ type }) => type === 'turn/end')!;
      const script = new LogScript(buildForkSeed(parent.events, cut.seq), PAST + DAY / 2, id);
      script.answered(question, '答');
      return script;
    };
    const child = fork(root, 'child', '分叉後問的');
    const grandchild = fork(child, 'grandchild', '再分叉後問的');
    seed('child', child.events, { parentSession: 'root', isSeeded: true } as HeaderFields);
    seed('grandchild', grandchild.events, {
      parentSession: 'child',
      isSeeded: true,
    } as HeaderFields);
    seed('root/task', new LogScript([], PAST).events, { parentSession: 'root' });
    await boot();
    const admin = await as();
    expect(await admin.preview()).toMatchObject({ unlabeled: 3 });
    await admin.start();
    expect((await admin.ended()).counts).toEqual({ ...EMPTY, labeled: 3 });
    expect(sentQuestions().sort()).toEqual(['再分叉後問的', '分叉後問的', '根的']);
    expect(await admin.preview()).toMatchObject({ unlabeled: 0 });
  }, 60_000);

  it('「其他」重貼：新增標籤之後才有得送；人工更正過的前後一樣', async () => {
    const script = new LogScript([], PAST, 'a');
    const other = script.answered('貼成其他的', '答');
    script.label(other, ['other'], 'partial');
    const fixed = script.wait(5).answered('人工改過的', '答');
    script.label(fixed, ['other']);
    script.label(fixed, ['other'], 'unanswered', 'turn/label-correction');
    seed('a', script.events);
    await boot();
    const admin = await as();
    expect(await admin.preview()).toMatchObject({ unlabeled: 0, relabel: 0 });
    const list = (await (
      await admin.send(TURN_TOPICS_PATH, { action: 'add', label: '薪資' })
    ).json()) as TurnTopicList;
    const { id } = list.topics.at(-1)!;
    endpoint.setLabelReply(JSON.stringify({ topics: [id], status: 'answered' }));
    expect(await admin.preview()).toMatchObject({ unlabeled: 0, relabel: 1 });
    await admin.start();
    await admin.ended();
    expect(sentQuestions()).toEqual(['貼成其他的']);
    expect((await labelsOf('a')).at(-1)).toMatchObject({
      turnSeq: other,
      topic: id,
      status: 'partial',
    });
    const stats = await admin.read<UsageStatsReady>(USAGE_STATS_PATH);
    expect(stats.topics).toMatchObject([
      { id: 'other', turns: 1, unanswered: 1 },
      { id, label: '薪資', turns: 1 },
    ]);
  }, 60_000);

  it('送模型的期間有人更正：以人工的為準，記成跳過', async () => {
    const script = asked('a', ['一']);
    await boot();
    const admin = await as('developer-admin');
    const release = endpoint.holdLabels();
    await admin.start();
    await until(() => sentQuestions().length === 1, '到端點');
    const turnSeq = script.events[0]!.seq;
    const corrected = await admin.send(TURN_LABEL_CORRECTIONS_PATH, {
      threadId: 'a',
      turnSeq,
      topics: ['data'],
      status: 'unanswered',
    });
    expect(corrected.status).toBe(200);
    release();
    expect((await admin.ended()).counts).toEqual({ ...EMPTY, skipped: 1 });
    expect(await labelsOf('a')).toEqual([]);
  }, 60_000);

  it('跑到一半 serve 死掉的那一題：預覽算進去，也真的補得到', async () => {
    const script = new LogScript([], PAST, 'a');
    script.ask('跑到一半的');
    script.add('model/start');
    seed('a', script.events);
    await boot();
    const admin = await as();
    expect(await admin.preview()).toMatchObject({ unlabeled: 1, open: 0 });
    await admin.start();
    expect((await admin.ended()).counts).toEqual({ ...EMPTY, labeled: 1 });
  }, 60_000);
});

describe('補貼：重啟、停止、刪除', () => {
  it('做到一半重啟：接著做完，做過的不再送，稽核同一個 id', async () => {
    asked('a', ['一', '二', '三']);
    await boot();
    let admin = await as();
    const release = endpoint.holdLabels(/二/u);
    const { id } = await admin.start();
    await until(() => sentQuestions().includes('二'), '第二題扣住');
    await shut();
    release();
    await boot();
    admin = await as();
    expect((await admin.ended()).counts).toEqual({ ...EMPTY, labeled: 3 });
    const sent = sentQuestions();
    expect(sent.filter((question) => question === '一')).toHaveLength(1);
    expect(sent.filter((question) => question === '三')).toHaveLength(1);
    expect(await labelsOf('a')).toHaveLength(3);
    await vi.waitFor(async () =>
      expect(
        (await auditOf('turn_label_backfill')).map((each) => [each['action'], each['jobId']]),
      ).toEqual([
        ['start', id],
        ['end', id],
      ]),
    );
  }, 60_000);

  it('按停止之後重啟：不再送；關掉功能之後看得到狀態，開始回 disabled', async () => {
    asked('a', ['一', '二', '三']);
    await boot();
    const release = endpoint.holdLabels(/二/u);
    const admin = await as();
    const { id } = await admin.start();
    await until(() => sentQuestions().includes('二'), '第二題扣住');
    const stopped = await (
      await as('developer-admin')
    ).send(LABEL_BACKFILL_PATH, { action: 'stop', id });
    expect(((await stopped.json()) as LabelBackfillStatus).job).toMatchObject({
      state: 'stopped',
      counts: { ...EMPTY, labeled: 1 },
    });
    release();
    await shut();
    const sent = sentQuestions().length;
    await boot(false);
    const off = await as();
    expect(await off.read(LABEL_BACKFILL_PATH)).toMatchObject({
      enabled: false,
      job: { id, state: 'stopped', total: 3, counts: { labeled: 1 } },
    });
    const refused = await off.send(LABEL_BACKFILL_PATH, {
      action: 'start',
      askedBefore: Date.now(),
      expected: 9,
    });
    expect([refused.status, await refused.json()]).toEqual([409, { error: 'disabled' }]);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(sentQuestions()).toHaveLength(sent);
    expect(await auditOf('turn_label_backfill')).toMatchObject([
      { action: 'start', by: 'buyer-admin' },
      { action: 'stop', by: 'developer-admin' },
      { action: 'end', outcome: 'stopped', labeled: 1 },
    ]);
  }, 60_000);

  it('正在補的那條被刪掉：刪得掉、不用等；剩下的記成已刪除，別條照做；已刪除的預覽另外數', async () => {
    asked('a', ['一', '二', '三']);
    asked('b', ['四'], PAST - DAY);
    await boot();
    const admin = await as();
    const release = endpoint.holdLabels(/一/u);
    await admin.start();
    await until(() => sentQuestions().includes('一'), '第一題扣住');
    const client = await serveClient(running!);
    const began = Date.now();
    await client.threadDelete('a');
    expect(Date.now() - began).toBeLessThan(5_000);
    release();
    expect((await admin.ended()).counts).toEqual({ ...EMPTY, labeled: 1, deleted: 3 });
    expect(sentQuestions()).toEqual(['一', '四']);
    expect(await admin.preview()).toMatchObject({ unlabeled: 0, deleted: 3 });
  }, 60_000);

  it('工作區搬過的舊對話打不開：當場記成失敗，不擋住別條，馬上可以再開一份', async () => {
    workspace = tempDir('nx-fill-ws-');
    // 日誌照放在這個行程的目錄底下，另一條沒記工作區的照樣接得回來。
    asked('ok', ['好的']);
    const script = new LogScript([], PAST - DAY, 'moved');
    script.answered('搬過的', '答');
    seed('moved', script.events, { workspaceRoot: '/srv/old-workspace' });
    await boot();
    const admin = await as();
    await admin.start();
    expect((await admin.ended()).counts).toEqual({ ...EMPTY, labeled: 1, failed: 1 });
    expect(sentQuestions()).toEqual(['好的']);
    await admin.start();
    expect((await admin.ended()).counts).toEqual({ ...EMPTY, failed: 1 });
  }, 60_000);

  it('載入那一刻剛好開始刪除：記成已刪除，不是失敗', async () => {
    asked('a', ['一', '二']);
    asked('b', ['四'], PAST - DAY);
    await boot();
    const admin = await as();
    const client = await serveClient(running!);
    const real = ThreadDeletions.prototype.hiddenReason;
    let deleting: Promise<unknown> | undefined;
    // 固定時間點：第一次問「在不在」答在之後，等刪除記下來才放行。刪除走產品的路。
    const spy = vi.spyOn(ThreadDeletions.prototype, 'hiddenReason');
    onTestFinished(() => spy.mockRestore());
    spy.mockImplementation(async function (this: ThreadDeletions, key, id) {
      const answer = await real.call(this, key, id);
      if (id === 'a' && deleting === undefined && sentQuestions().length === 0) {
        deleting = client.threadDelete('a');
        await vi.waitFor(async () => expect(await real.call(this, key, id)).toBeDefined(), {
          interval: 1,
        });
      }
      return answer;
    });
    await admin.start();
    const { counts } = await admin.ended();
    await deleting;
    expect(counts).toEqual({ ...EMPTY, labeled: 1, deleted: 2 });
  }, 60_000);

  it('重啟時那一條的檔頭壞了：當場記成失敗，不擋住整份', async () => {
    asked('a', ['一', '二']);
    asked('b', ['四'], PAST - DAY);
    await boot();
    endpoint.holdLabels(/一/u);
    await (await as()).start();
    await until(() => sentQuestions().includes('一'), '第一題到端點');
    await shut();
    const { log } = sessionPathsIn(sessionsDir(), 'a');
    await writeFile(log, `x${await readFile(log, 'utf8')}`);
    await boot();
    expect((await (await as()).ended()).counts).toEqual({ ...EMPTY, labeled: 1, failed: 2 });
  }, 60_000);

  it('命令列開的：網頁看得到、停得掉；命令列說被停止了', async () => {
    asked('a', ['一', '二']);
    await boot();
    endpoint.holdLabels();
    const err: string[] = [];
    const cli = runLabelBackfillCli({
      argv: ['--from', '2000-01-01', '--to', '2100-01-01'],
      env: { [HARNESS_HOME_ENV]: home },
      printer: { log: () => undefined, error: (line) => void err.push(line) },
    });
    const admin = await as();
    await until(() => sentQuestions().length === 1, '命令列的第一題到端點');
    const job = await admin.job();
    expect(job).toMatchObject({ state: 'running', by: null, total: 2 });
    const second = await admin.send(LABEL_BACKFILL_PATH, {
      action: 'start',
      askedBefore: Date.now(),
      expected: 2,
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ error: 'busy', status: { job: { id: job.id } } });
    await admin.send(LABEL_BACKFILL_PATH, { action: 'stop', id: job.id });
    expect(await cli).toBe(1);
    expect(err).toEqual(['這份補標被停止了，下面是停下時的數字。']);
  }, 60_000);
});

describe('補貼：新題先走', () => {
  it('名額只有 1，大量補貼時新問的 5 題都貼得上，補貼也一題不少', async () => {
    const many = Array.from({ length: 40 }, (_, index) => `舊的 ${String(index)}`);
    for (let index = 0; index < 4; index += 1) {
      asked(`old-${String(index)}`, many.slice(index * 10, index * 10 + 10), PAST - index * DAY);
    }
    endpoint.delayLabels(120);
    await boot();
    const admin = await as();
    await admin.start();
    await until(() => sentQuestions().length >= 2, '補貼開始');
    const client = await serveClient(running!);
    const before = sentQuestions().length;
    for (const thread of ['n1', 'n2', 'n3', 'n4', 'n5'])
      await client.runStart(thread, `新的 ${thread}`);
    const fresh = () =>
      sentQuestions()
        .slice(before)
        .filter((question) => question?.startsWith('新的') === true);
    await until(() => new Set(fresh()).size === 5, '五題新的都到端點');
    // 五題都到的時候，補貼還有一大半沒送：新題沒有排在它後面。
    expect(
      new Set(sentQuestions().filter((each) => each?.startsWith('舊的') === true)).size,
    ).toBeLessThan(30);
    expect((await admin.ended()).counts).toEqual({ ...EMPTY, labeled: 40 });
    await vi.waitFor(async () => {
      const stats = await admin.read<UsageStatsReady>(USAGE_STATS_PATH);
      expect([stats.turns, stats.unlabeledTurns]).toEqual([45, 0]);
    });
    expect(logged.filter((line) => line.includes('排不到名額'))).toEqual([]);
  }, 120_000);
});

describe('清單改了之後的統計', () => {
  it('新增、改名、停用、合併、解除合併：名稱與次數都對，一題都沒有重送', async () => {
    const script = new LogScript([], PAST, 'a');
    script.label(script.answered('一', '答'), ['policy']);
    script.label(script.answered('二', '答'), ['procedure', 'policy']);
    script.label(script.answered('三', '答'), ['procedure'], 'unanswered');
    seed('a', script.events);
    await boot();
    const admin = await as();
    let list = await admin.read<TurnTopicList>(TURN_TOPICS_PATH);
    const topic = (id: string) => list.topics.find((each) => each.id === id)!;
    const act = async (body: unknown): Promise<void> => {
      const response = await admin.send(TURN_TOPICS_PATH, body);
      expect(response.status).toBe(200);
      list = (await response.json()) as TurnTopicList;
    };
    const rank = () =>
      vi.waitFor(
        async () => {
          const stats = await admin.read<UsageStatsReady>(USAGE_STATS_PATH);
          expect(stats.state).toBe('ready');
          return stats.topics.map(({ label, turns, unanswered, disabled }) => [
            label,
            turns,
            unanswered,
            disabled,
          ]);
        },
        { timeout: 15_000, interval: 20 },
      );
    const start = [
      ['法規與政策', 2, 0, false],
      ['申辦流程', 2, 1, false],
    ];
    expect(await rank()).toEqual(start);
    await act({ action: 'rename', topic: topic('policy'), label: '法規' });
    expect(await rank()).toEqual([['法規', 2, 0, false], start[1]]);
    await act({ action: 'merge', topic: topic('policy'), into: topic('procedure') });
    expect(await rank()).toEqual([['申辦流程', 3, 1, false]]);
    await act({ action: 'unmerge', topic: topic('policy') });
    await act({ action: 'disable', topic: topic('policy') });
    expect(await rank()).toEqual([['法規', 2, 0, true], start[1]]);
    await act({ action: 'add', label: '薪資' });
    expect(await rank()).toEqual([['法規', 2, 0, true], start[1]]);
    expect(await admin.preview()).toMatchObject({ unlabeled: 0, relabel: 0 });
    expect(sentQuestions()).toEqual([]);
  }, 60_000);
});

describe('補貼的路由', () => {
  it('不保存對話的 serve：沒有這條路由，照樣起得來', async () => {
    await boot(true, false);
    expect((await (await as()).send(LABEL_BACKFILL_PATH)).status).toBe(404);
  }, 60_000);

  it('一般使用者 403、沒登入 401、方法與本文不對各自拒絕；兩種管理員看到的一樣，沒有對話的 id', async () => {
    asked('secret-thread', ['一']);
    await boot();
    const user = await as('user');
    for (const path of [LABEL_BACKFILL_PATH, `${LABEL_BACKFILL_PREVIEW_PATH}?askedBefore=1`]) {
      expect((await user.send(path)).status, path).toBe(403);
    }
    expect((await user.send(LABEL_BACKFILL_PATH, { action: 'stop', id: 'x' })).status).toBe(403);
    expect((await user.send(TURN_TOPICS_PATH, { action: 'add', label: '薪資' })).status).toBe(403);
    expect((await fetch(new URL(LABEL_BACKFILL_PATH, `${running!.url}/`))).status).toBe(401);

    const buyer = await as('buyer-admin');
    const dev = await as('developer-admin');
    const now = Date.now();
    expect(await buyer.preview(now)).toEqual(await dev.preview(now));
    await buyer.start();
    await buyer.ended();
    const status = await buyer.read(LABEL_BACKFILL_PATH);
    expect(status).toEqual(await dev.read(LABEL_BACKFILL_PATH));
    expect(JSON.stringify(status)).not.toContain('secret-thread');
    expect(await readdir(join(home, 'label-backfill'))).toContain('job.json');
  }, 60_000);
});
