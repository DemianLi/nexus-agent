/**
 * 補貼的那一份工作（#4657）：名單按下時定死、停了不復活、暫時做不了的再試、稽核的先後。寫者、統計表與稽核都是假的；
 * 真的 serve 上的見 `label-backfill-serve.test.ts`。
 */

import { appendFile, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { LabelBackfillJob, LabelBackfillOutcome } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { LabelBackfillRecord } from '../accounts/account-audit.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import type { TurnBacklogQuery, TurnBacklogReady } from '../turn-stats/turn-stats-query.js';
import {
  JOB_FILE,
  LABEL_BACKFILL_DIR,
  openLabelBackfill,
  threadFate,
} from './label-backfill-job.js';
import type { BackfillTiming, LabelBackfill, LabelBackfillOptions } from './label-backfill-job.js';
import { createTurnTopicStore, DEFAULT_TURN_TOPICS } from './topic-list.js';
import type { BackfillResult, TurnLabelWriter } from './turn-label-writer.js';

const { tempDir } = useTempDirs();
const opened: LabelBackfill[] = [];
afterEach(async () => {
  await Promise.all(opened.splice(0).map((each) => each.close()));
});

const DEV = { accountId: 'dev', loginId: 'login-dev' };
const FAST: BackfillTiming = { retryMinMs: 20, retryMaxMs: 40, giveUpMs: 200, settleMs: 20 };

type Threads = Readonly<Record<string, readonly number[]>>;
type Fill = TurnLabelWriter['backfill'];

function backlogOf(threads: Threads, extra: Partial<TurnBacklogReady> = {}): TurnBacklogReady {
  const conversations = Object.entries(threads).map(([threadId, turnSeqs]) => ({
    threadId,
    turnSeqs,
  }));
  const unlabeled = conversations.reduce((total, each) => total + each.turnSeqs.length, 0);
  return {
    state: 'ready',
    conversations,
    unlabeled,
    relabel: 0,
    deleted: 0,
    open: 0,
    unreadable: 0,
    ...extra,
  };
}

/** 每一題都貼上。 */
const labelAll: Fill = async (_threadId, { turnSeqs }, onTurn) => {
  for (const turnSeq of turnSeqs) onTurn(turnSeq, 'labeled');
  return { ok: true };
};

/** 不回，等到中止。 */
const untilAborted = (signal: AbortSignal): Promise<BackfillResult> =>
  new Promise((resolve) => {
    const end = () => resolve({ ok: false, error: 'unavailable' });
    if (signal.aborted) end();
    else signal.addEventListener('abort', end, { once: true });
  });

function world(threads: Threads = { a: [1, 5], b: [3] }, home = tempDir('nx-backfill-')) {
  const audits: LabelBackfillRecord[] = [];
  const warnings: string[] = [];
  const calls: [threadId: string, turnSeqs: readonly number[], addedVersion?: number][] = [];
  const queries: TurnBacklogQuery[] = [];
  const state = {
    backlog: backlogOf(threads) as Awaited<ReturnType<LabelBackfillOptions['stats']['backlog']>>,
    fill: labelAll as Fill,
    fate: (async () => 'live') as LabelBackfillOptions['fate'],
    audit: async (_record: LabelBackfillRecord): Promise<void> => undefined,
    enabled: true,
    timing: FAST,
  };
  const open = async (): Promise<LabelBackfill> => {
    const backfill = await openLabelBackfill({
      home,
      enabled: state.enabled,
      stats: {
        backlog: async (query) => {
          queries.push(query);
          return state.backlog;
        },
      },
      writer: {
        backfill: (threadId, order, onTurn, signal) => {
          calls.push([
            threadId,
            order.turnSeqs,
            ...(order.addedVersion === undefined ? ([] as const) : ([order.addedVersion] as const)),
          ]);
          return state.fill(threadId, order, onTurn, signal);
        },
      },
      fate: (threadId) => state.fate(threadId),
      audit: {
        record: async (record) => {
          await state.audit(record as LabelBackfillRecord);
          audits.push(record as LabelBackfillRecord);
        },
        close: async () => undefined,
      },
      warn: (line) => void warnings.push(line),
      timing: state.timing,
    });
    opened.push(backfill);
    return backfill;
  };
  const dir = join(home, LABEL_BACKFILL_DIR);
  const stored = async () =>
    JSON.parse(await readFile(join(dir, JOB_FILE), 'utf8')) as {
      state: string;
      unaudited: unknown[];
    };
  return { state, open, audits, warnings, calls, queries, home, dir, stored };
}

const start = (
  backfill: LabelBackfill,
  extra: Partial<Parameters<LabelBackfill['start']>[0]> = {},
) => backfill.start({ range: {}, askedBefore: 1_000, actor: DEV, id: 'job', ...extra });

const jobOf = (backfill: LabelBackfill): LabelBackfillJob => backfill.status().job!;

const counts = (part: Partial<Record<LabelBackfillOutcome, number>> = {}) => ({
  labeled: 0,
  skipped: 0,
  failed: 0,
  deleted: 0,
  ...part,
});

const NONE = counts();

const finished = (backfill: LabelBackfill, state = 'done') =>
  vi.waitFor(() => expect(jobOf(backfill).state).toBe(state), { timeout: 5_000, interval: 5 });

describe('開始', () => {
  it('照按下那一刻的名單與清單版本一條一條做，做完記三個數；同一份的稽核 id 一樣', async () => {
    const w = world();
    await createTurnTopicStore(w.home).write(1, [
      ...DEFAULT_TURN_TOPICS.topics,
      { id: 'x', label: '甲' },
    ]);
    const backfill = await w.open();
    expect(backfill.status()).toEqual({ enabled: true, job: null });
    expect(w.warnings).toEqual([]);
    expect(await start(backfill, { range: { from: 10, to: 5_000 } })).toEqual({ ok: true });
    await finished(backfill);
    await backfill.close();
    expect(w.queries).toEqual([{ from: 10, to: 1_000, addedVersion: 2 }]);
    expect(w.calls).toEqual([
      ['a', [1, 5], 2],
      ['b', [3], 2],
    ]);
    expect(jobOf(backfill)).toEqual({
      id: 'job',
      state: 'done',
      by: 'dev',
      from: 10,
      to: 5_000,
      startedAt: expect.any(Number) as number,
      total: 3,
      counts: counts({ labeled: 3 }),
      waiting: false,
      auditPending: false,
    });
    expect(w.audits).toEqual([
      {
        event: 'turn_label_backfill',
        action: 'start',
        jobId: 'job',
        from: 10,
        to: 5_000,
        threads: 2,
        requests: 3,
        by: 'dev',
        byLoginId: 'login-dev',
      },
      {
        event: 'turn_label_backfill',
        action: 'end',
        jobId: 'job',
        outcome: 'done',
        ...counts({ labeled: 3 }),
      },
    ]);
  });

  it('範圍的結尾早於按下的時刻就用結尾；都不給就到按下為止', async () => {
    const w = world();
    const backfill = await w.open();
    await backfill.plan({ to: 400 }, 1_000);
    await backfill.plan({}, 1_000);
    expect(w.queries).toEqual([{ to: 400 }, { to: 1_000 }]);
  });

  it('還在整理原樣回；範圍不限的寫 null，不是缺一格', async () => {
    const w = world();
    const building = { state: 'building', done: 1, total: 2 } as const;
    w.state.backlog = building;
    const backfill = await w.open();
    expect(await backfill.plan({}, 1)).toStrictEqual(building);
    w.state.backlog = backlogOf({ a: [1] });
    await start(backfill);
    expect(jobOf(backfill)).toMatchObject({ from: null, to: null });
    expect(w.audits[0]).toMatchObject({ from: null, to: null });
  });

  it.each([
    ['重算出來更多', { expected: 2 }, 'changed'],
    ['一題都沒有', { backlog: backlogOf({}) }, 'nothing'],
    ['還在整理', { backlog: { state: 'building', done: 0, total: null } }, 'not_ready'],
    ['讀不到', { backlog: { state: 'unavailable', reason: 'failed' } }, 'not_ready'],
    ['功能關著', { enabled: false }, 'disabled'],
  ] as const)('%s：不開始、不記稽核、不留檔', async (_, how, error) => {
    const w = world();
    if ('backlog' in how) w.state.backlog = how.backlog;
    if ('enabled' in how) w.state.enabled = how.enabled;
    const backfill = await w.open();
    const expected = 'expected' in how ? { expected: how.expected } : {};
    expect(await start(backfill, expected)).toEqual({ ok: false, error });
    expect(backfill.status().job).toBeNull();
    expect(w.audits).toEqual([]);
    expect(await readdir(w.home)).toEqual([]);
  });

  it('題數一樣或更少就開始', async () => {
    for (const expected of [3, 4]) {
      const w = world();
      expect(await start(await w.open(), { expected })).toEqual({ ok: true });
    }
  });

  it('稽核記不進去就不開始：一題都不送、不留工作檔', async () => {
    const w = world();
    w.state.audit = () => Promise.reject(new Error('磁碟滿了'));
    const backfill = await w.open();
    expect(await start(backfill)).toEqual({ ok: false, error: 'unavailable' });
    expect(w.calls).toEqual([]);
    expect(await readdir(w.home)).toEqual([]);
  });

  it('工作檔寫不進去也不開始', async () => {
    const w = world();
    await writeFile(w.dir, '擋住目錄');
    const backfill = await w.open();
    expect(await start(backfill)).toEqual({ ok: false, error: 'unavailable' });
    expect(w.calls).toEqual([]);
    expect(backfill.status().job).toBeNull();
  });

  it('兩個人同時按：只有一份；第二個看到的是第一個開的那份。做完可以再開一份', async () => {
    const w = world();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    w.state.fill = async (...args) => {
      await held;
      return labelAll(...args);
    };
    const backfill = await w.open();
    const results = await Promise.all([start(backfill), start(backfill, { id: 'second' })]);
    expect(results).toEqual([{ ok: true }, { ok: false, error: 'busy' }]);
    expect(jobOf(backfill).id).toBe('job');
    release();
    await finished(backfill);
    expect(await start(backfill, { id: 'second' })).toEqual({ ok: true });
    await finished(backfill);
    // 狀態先變，檔後寫好：收完才看檔。
    await backfill.close();
    expect((await readdir(w.dir)).sort()).toEqual([JOB_FILE, 'second.done.jsonl']);
  });

  it('命令列開的：沒有帳號，做完把結果交出去', async () => {
    const w = world();
    const backfill = await w.open();
    await start(backfill, { actor: 'host' });
    await finished(backfill);
    await backfill.close();
    expect(jobOf(backfill).by).toBeNull();
    expect(w.audits[0]).toMatchObject({ action: 'start', byHostOwner: true });
    expect(w.audits[0]).not.toHaveProperty('by');
    expect(JSON.parse(await readFile(join(w.dir, 'job.result.json'), 'utf8'))).toEqual({
      threads: 2,
      requests: 3,
      ...counts({ labeled: 3 }),
      stopped: false,
      errors: [],
    });
  });

  it('管理網頁開的不留結果檔', async () => {
    const w = world();
    const backfill = await w.open();
    await start(backfill);
    await finished(backfill);
    await backfill.close();
    expect((await readdir(w.dir)).sort()).toEqual(['job.done.jsonl', JOB_FILE]);
  });
});

describe('重啟', () => {
  it('做到一半收尾：同一份接著做，做過的不再送；收尾不記停止', async () => {
    const w = world();
    w.state.fill = async (_threadId, _order, onTurn, signal) => {
      onTurn(1, 'labeled');
      return untilAborted(signal);
    };
    const first = await w.open();
    await start(first);
    await vi.waitFor(() => expect(jobOf(first).counts.labeled).toBe(1));
    await first.close();
    expect((await w.stored()).state).toBe('running');
    expect(w.audits.map((each) => each.action)).toEqual(['start']);

    w.state.fill = labelAll;
    w.calls.length = 0;
    // 名單不重算：之後才問的不算進來。
    w.state.backlog = backlogOf({ a: [1, 5, 99], late: [7] });
    const second = await w.open();
    expect(jobOf(second)).toMatchObject({ id: 'job', total: 3, counts: counts({ labeled: 1 }) });
    await finished(second);
    await second.close();
    expect(w.calls).toEqual([
      ['a', [5]],
      ['b', [3]],
    ]);
    expect(jobOf(second).counts).toEqual(counts({ labeled: 3 }));
    expect(w.audits.map((each) => [each.action, each.jobId])).toEqual([
      ['start', 'job'],
      ['end', 'job'],
    ]);
  });

  it('進度檔最後一行只寫了一半：接著寫的不會黏在後面，再重啟不重送做過的', async () => {
    const w = world({ a: [1, 2, 3] });
    let doing = 0;
    const upTo =
      (last: number): Fill =>
      async (_threadId, { turnSeqs }, onTurn, signal) => {
        for (const turnSeq of turnSeqs) if (turnSeq <= last) onTurn(turnSeq, 'failed');
        doing += 1;
        return untilAborted(signal);
      };
    w.state.fill = upTo(1);
    const first = await w.open();
    await start(first);
    await vi.waitFor(() => expect(doing).toBe(1));
    await first.close();
    const file = join(w.dir, 'job.done.jsonl');
    await writeFile(file, (await readFile(file, 'utf8')).slice(0, -6));
    w.state.fill = upTo(2);
    const second = await w.open();
    await vi.waitFor(() => expect(doing).toBe(2));
    await second.close();
    const third = await w.open();
    await vi.waitFor(() => expect(doing).toBe(3));
    expect(w.calls.map(([, turnSeqs]) => turnSeqs)).toEqual([[1, 2, 3], [1, 2, 3], [3]]);
    expect(jobOf(third).counts).toEqual(counts({ failed: 2 }));
  });

  it('按停止之後重啟：不再開始，數字留著', async () => {
    const w = world();
    w.state.fill = async (_threadId, _order, onTurn, signal) => {
      onTurn(1, 'labeled');
      return untilAborted(signal);
    };
    const first = await w.open();
    await start(first);
    await vi.waitFor(() => expect(jobOf(first).counts.labeled).toBe(1));
    expect(await first.stop('job', DEV)).toBe(true);
    expect(jobOf(first)).toMatchObject({ state: 'stopped', counts: counts({ labeled: 1 }) });
    await first.close();
    w.calls.length = 0;
    const second = await w.open();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(w.calls).toEqual([]);
    expect(jobOf(second)).toMatchObject({ state: 'stopped', counts: counts({ labeled: 1 }) });
    expect(w.audits.map((each) => each.action)).toEqual(['start', 'stop', 'end']);
    expect(w.audits.at(-1)).toMatchObject({ outcome: 'stopped', labeled: 1 });
    // 停過的不擋新的一份。
    w.state.fill = labelAll;
    expect(await start(second, { id: 'next' })).toEqual({ ok: true });
    await finished(second);
  });

  it('寫下「已停止」之後、還沒收完就死了：重啟不做，補記結束、交結果', async () => {
    const w = world();
    w.state.fill = (_threadId, _order, _onTurn, signal) => untilAborted(signal);
    const first = await w.open();
    await start(first, { actor: 'host' });
    await first.close();
    const file = JSON.parse(await readFile(join(w.dir, JOB_FILE), 'utf8')) as object;
    await writeFile(join(w.dir, JOB_FILE), JSON.stringify({ ...file, state: 'stopped' }));
    w.calls.length = 0;
    const second = await w.open();
    await vi.waitFor(() =>
      expect(w.audits.at(-1)).toMatchObject({ action: 'end', outcome: 'stopped' }),
    );
    await second.close();
    expect(w.calls).toEqual([]);
    expect(await readdir(w.dir)).toContain('job.result.json');
    const third = await w.open();
    await third.close();
    expect(w.audits.filter((each) => each.action === 'end')).toHaveLength(1);
  });

  it('功能關掉再重啟：不前進，看得到狀態、停得掉；停掉之後再打開也不會續送', async () => {
    const w = world();
    w.state.fill = (_threadId, _order, _onTurn, signal) => untilAborted(signal);
    const first = await w.open();
    await start(first);
    await first.close();
    w.calls.length = 0;
    w.state.enabled = false;
    const off = await w.open();
    expect(off.status()).toMatchObject({ enabled: false, job: { state: 'running', total: 3 } });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(w.calls).toEqual([]);
    expect(await off.stop('job', DEV)).toBe(true);
    expect(jobOf(off).state).toBe('stopped');
    await off.close();
    w.state.enabled = true;
    const on = await w.open();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(w.calls).toEqual([]);
    expect(jobOf(on).state).toBe('stopped');
  });

  it('進度檔最後一行只寫了一半、混了認不得的行：那一題重做，其餘照算', async () => {
    const w = world();
    w.state.fill = (_threadId, _order, _onTurn, signal) => untilAborted(signal);
    const first = await w.open();
    await start(first);
    await first.close();
    await appendFile(
      join(w.dir, 'job.done.jsonl'),
      '["a",1,"skipped"]\n["a",1,"labeled"]\n["zzz",1,"labeled"]\n["a",5,"weird"]\nnull\n["b",3,"labeled"]\n["a",5,"lab',
    );
    w.calls.length = 0;
    w.state.fill = labelAll;
    const second = await w.open();
    await finished(second);
    expect(w.calls).toEqual([['a', [5]]]);
    expect(jobOf(second).counts).toEqual(counts({ labeled: 2, skipped: 1 }));
  });

  const GOOD = { v: 1, id: 'x', state: 'running', unaudited: [], turns: [['a', [1]]] };
  it.each([
    '{壞',
    'null',
    ...[
      { v: 2 },
      { id: 5 },
      { id: '../x' },
      { state: 'odd' },
      { unaudited: null },
      { turns: {} },
      { turns: [null] },
      { turns: [{ 0: 'a', 1: [1] }] },
      { turns: [[1, [1]]] },
      { turns: [['a', 1]] },
    ].map((bad) => JSON.stringify({ ...GOOD, ...bad })),
  ])('工作檔讀不懂（%s）：serve 照樣起來，講一聲，可以重新開始', async (text) => {
    const w = world();
    await mkdir(w.dir, { recursive: true });
    await writeFile(join(w.dir, JOB_FILE), text);
    const backfill = await w.open();
    expect(backfill.status().job).toBeNull();
    expect(w.warnings).toHaveLength(1);
    expect(await start(backfill)).toEqual({ ok: true });
  });
});

describe('停止', () => {
  it('稽核慢的時候剛好做完：只算停止，結束只記一次', async () => {
    const w = world({ a: [1] });
    let finish = (): void => undefined;
    w.state.fill = (_threadId, _order, onTurn) =>
      new Promise((resolve) => {
        finish = () => {
          onTurn(1, 'labeled');
          resolve({ ok: true });
        };
      });
    const backfill = await w.open();
    await start(backfill);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    let audited = (): void => undefined;
    w.state.audit = (record) =>
      record.action === 'stop' ? new Promise((resolve) => (audited = resolve)) : Promise.resolve();
    const stopping = backfill.stop('job', DEV);
    await vi.waitFor(() => expect(audited.name).not.toBe('audited'));
    finish();
    await new Promise((resolve) => setTimeout(resolve, 30));
    audited();
    expect(await stopping).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(jobOf(backfill).state).toBe('stopped');
    expect(w.audits.map((each) => each.action)).toEqual(['start', 'stop', 'end']);
  });

  it('正在查那條在不在時按停止：一題都不送', async () => {
    const w = world();
    let answer = (_: 'live'): void => undefined;
    let asked = false;
    w.state.fate = () =>
      new Promise((resolve) => {
        asked = true;
        answer = resolve;
      });
    const backfill = await w.open();
    await start(backfill);
    await vi.waitFor(() => expect(asked).toBe(true));
    const stopping = backfill.stop('job', DEV);
    await vi.waitFor(async () => expect((await w.stored()).state).toBe('stopped'));
    answer('live');
    await stopping;
    expect(w.calls).toEqual([]);
  });

  it('早就打不開的那條正在再試時按停止：沒做的不記成失敗', async () => {
    const w = world({ a: [1] });
    w.state.timing = { ...FAST, giveUpMs: 0 };
    w.state.fill = (_threadId, _order, _onTurn, signal) => untilAborted(signal);
    const backfill = await w.open();
    await start(backfill);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    await backfill.stop('job', DEV);
    expect(jobOf(backfill).counts).toEqual(NONE);
  });

  it('工作檔寫不進去也照停，標出來；寫得進去之後補寫，重啟不復活', async () => {
    const w = world();
    w.state.fill = (_threadId, _order, _onTurn, signal) => untilAborted(signal);
    const backfill = await w.open();
    await start(backfill);
    const file = join(w.dir, JOB_FILE);
    await rm(file);
    await mkdir(join(file, 'blocked'), { recursive: true });
    expect(await backfill.stop('job', DEV)).toBe(true);
    expect(jobOf(backfill)).toMatchObject({ state: 'stopped', auditPending: true });
    await rm(file, { recursive: true });
    await vi.waitFor(() => expect(jobOf(backfill).auditPending).toBe(false));
    expect((await w.stored()).state).toBe('stopped');
  });

  it('只有停止那一筆沒記成：補記一次就清掉', async () => {
    const w = world();
    w.state.fill = (_threadId, _order, _onTurn, signal) => untilAborted(signal);
    const backfill = await w.open();
    await start(backfill);
    let first = true;
    w.state.audit = async ({ action }) => {
      if (action !== 'stop' || !first) return;
      first = false;
      throw new Error('磁碟滿了');
    };
    await backfill.stop('job', DEV);
    await vi.waitFor(() => expect(jobOf(backfill).auditPending).toBe(false));
    expect(w.audits.map((each) => each.action)).toEqual(['start', 'end', 'stop']);
  });

  it('先寫下「已停止」才中止手上那一題；之後的不送', async () => {
    const w = world();
    const seen: string[] = [];
    w.state.fill = async (_threadId, _order, _onTurn, signal) => {
      const result = await untilAborted(signal);
      seen.push((await w.stored()).state);
      return result;
    };
    const backfill = await w.open();
    await start(backfill);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    expect(await backfill.stop('job', DEV)).toBe(true);
    expect(seen).toEqual(['stopped']);
    expect(w.calls).toHaveLength(1);
  });

  it('回來時手上那一題也停了：等寫者放手', async () => {
    const w = world({ a: [1] });
    let letGo = false;
    w.state.fill = async (_threadId, _order, _onTurn, signal) => {
      const result = await untilAborted(signal);
      await new Promise((resolve) => setTimeout(resolve, 200));
      letGo = true;
      return result;
    };
    const backfill = await w.open();
    await start(backfill);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    await backfill.stop('job', DEV);
    expect(letGo).toBe(true);
  });

  it('id 對不上、已經停了、從沒開始過：回 false，什麼都不動', async () => {
    const w = world();
    const backfill = await w.open();
    expect(await backfill.stop('job', DEV)).toBe(false);
    w.state.fill = (_threadId, _order, _onTurn, signal) => untilAborted(signal);
    await start(backfill);
    expect(await backfill.stop('other', DEV)).toBe(false);
    expect(jobOf(backfill).state).toBe('running');
    expect(await backfill.stop('job', DEV)).toBe(true);
    expect(await backfill.stop('job', DEV)).toBe(false);
  });

  it('稽核寫不進去照停，標出還沒記；之後補記，帶發生的時刻、重啟也補', async () => {
    const w = world();
    w.state.fill = (_threadId, _order, _onTurn, signal) => untilAborted(signal);
    const backfill = await w.open();
    await start(backfill);
    w.state.audit = () => Promise.reject(new Error('磁碟滿了'));
    const before = Date.now();
    expect(await backfill.stop('job', DEV)).toBe(true);
    expect(jobOf(backfill)).toMatchObject({ state: 'stopped', auditPending: true });
    await backfill.close();
    expect((await w.stored()).unaudited).toHaveLength(2);
    const again = await w.open();
    expect(jobOf(again).auditPending).toBe(true);
    w.state.audit = async () => undefined;
    await vi.waitFor(() => expect(jobOf(again).auditPending).toBe(false));
    expect(w.audits.slice(1)).toMatchObject([
      { action: 'stop', by: 'dev', jobId: 'job' },
      { action: 'end', outcome: 'stopped' },
    ]);
    const [, stop] = w.audits as { occurredAt?: number }[];
    expect(stop!.occurredAt).toBeGreaterThanOrEqual(before);
    await vi.waitFor(async () => expect((await w.stored()).unaudited).toEqual([]));
  });

  it('補記成了、工作檔卻寫不進去：記得還沒寫，寫得進去就補，重啟不重複記', async () => {
    const w = world({ a: [1] });
    w.state.fill = (_threadId, _order, _onTurn, signal) => untilAborted(signal);
    const backfill = await w.open();
    await start(backfill);
    let refuse = true;
    w.state.audit = async () => {
      if (refuse) throw new Error('磁碟滿');
    };
    await backfill.stop('job', DEV);
    const file = join(w.dir, JOB_FILE);
    await rm(file);
    await mkdir(join(file, 'blocked'), { recursive: true });
    refuse = false;
    await vi.waitFor(() => expect(w.audits).toHaveLength(3));
    // 再補幾次都寫不進去。
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(jobOf(backfill).auditPending).toBe(true);
    await rm(file, { recursive: true });
    await vi.waitFor(async () => expect((await w.stored()).unaudited).toEqual([]));
    expect(w.audits).toHaveLength(3);
  });

  it('沒補記完就開了新的一份：舊的那幾筆跟著走，不會不見', async () => {
    const w = world();
    w.state.fill = (_threadId, _order, _onTurn, signal) => untilAborted(signal);
    w.state.timing = { ...FAST, settleMs: 300 };
    const backfill = await w.open();
    await start(backfill);
    w.state.audit = async (record) => {
      if (record.action !== 'start') throw new Error('磁碟滿了');
    };
    await backfill.stop('job', DEV);
    await start(backfill, { id: 'next' });
    w.state.audit = async () => undefined;
    await vi.waitFor(() => expect(w.audits).toHaveLength(4));
    expect(w.audits.map((each) => [each.action, each.jobId])).toEqual([
      ['start', 'job'],
      ['start', 'next'],
      ['stop', 'job'],
      ['end', 'job'],
    ]);
  });
});

describe('暫時做不了的', () => {
  it('名額滿、連不上：先做別條，過一會再試，做完的不再送；等的時候標出來', async () => {
    const w = world();
    let refusals = 0;
    w.state.fill = async (threadId, order, onTurn, signal) => {
      if (threadId === 'a' && refusals < 3) {
        refusals += 1;
        if (refusals === 2) onTurn(1, 'skipped');
        return { ok: false, error: refusals === 1 ? 'thread_not_found' : 'unavailable' };
      }
      return labelAll(threadId, order, onTurn, signal);
    };
    w.state.timing = { ...FAST, retryMinMs: 60, retryMaxMs: 60 };
    const backfill = await w.open();
    await start(backfill);
    await vi.waitFor(() => expect(jobOf(backfill).waiting).toBe(true));
    await finished(backfill);
    expect(w.calls).toEqual([
      ['a', [1, 5]],
      ['b', [3]],
      ['a', [1, 5]],
      ['a', [5]],
      ['a', [5]],
    ]);
    expect(jobOf(backfill)).toMatchObject({
      counts: counts({ labeled: 2, skipped: 1 }),
      waiting: false,
    });
  });

  it('交過去拋了也再試，不當成做完', async () => {
    const w = world({ a: [1] });
    let first = true;
    w.state.fill = async (...args) => {
      if (first) {
        first = false;
        throw new Error('斷線');
      }
      return labelAll(...args);
    };
    const backfill = await w.open();
    await start(backfill);
    await finished(backfill);
    expect(jobOf(backfill).counts).toEqual(counts({ labeled: 1 }));
  });

  it('一直打不開：放棄，剩下的記成失敗，命令列看得到是哪一條', async () => {
    const w = world();
    w.state.fill = async (threadId, order, onTurn, signal) =>
      threadId === 'a'
        ? { ok: false, error: 'unavailable' }
        : labelAll(threadId, order, onTurn, signal);
    const backfill = await w.open();
    await start(backfill, { actor: 'host' });
    await finished(backfill);
    await backfill.close();
    expect(jobOf(backfill).counts).toEqual(counts({ labeled: 1, failed: 2 }));
    const report = JSON.parse(await readFile(join(w.dir, 'job.result.json'), 'utf8')) as {
      errors: string[];
    };
    expect(report.errors).toEqual(['a：一直打不開']);
  });

  it('再試也打不開的（工作區搬過、日誌壞了）：當場記成失敗、只試一次，別條照做', async () => {
    const w = world();
    w.state.fill = async (threadId, order, onTurn, signal) =>
      threadId === 'a'
        ? { ok: false, error: 'cannot_open' }
        : labelAll(threadId, order, onTurn, signal);
    const backfill = await w.open();
    await start(backfill, { actor: 'host' });
    await finished(backfill);
    await backfill.close();
    expect(w.calls.map(([threadId]) => threadId)).toEqual(['a', 'b']);
    expect(jobOf(backfill).counts).toEqual(counts({ labeled: 1, failed: 2 }));
    const report = JSON.parse(await readFile(join(w.dir, 'job.result.json'), 'utf8')) as object;
    expect(report).toMatchObject({ errors: ['a：打不開'] });
  });

  it('打不開的回答到之前按了停止：沒做的不記成失敗', async () => {
    const w = world({ a: [1] });
    w.state.fill = async (_threadId, _order, _onTurn, signal) => {
      await untilAborted(signal);
      return { ok: false, error: 'cannot_open' };
    };
    const backfill = await w.open();
    await start(backfill);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    await backfill.stop('job', DEV);
    expect(jobOf(backfill).counts).toEqual(NONE);
  });

  it('有進展之後，下一次再試的間隔從頭算', async () => {
    const w = world({ a: [1, 2] });
    w.state.timing = { retryMinMs: 50, retryMaxMs: 60_000, giveUpMs: 60_000, settleMs: 20 };
    const at: number[] = [];
    w.state.fill = async (_threadId, { turnSeqs }, onTurn) => {
      at.push(Date.now());
      // 第五次才做成一題；之前隔 50、100、200、400 毫秒。
      if (at.length >= 5) onTurn(turnSeqs[0]!, 'labeled');
      return { ok: false, error: 'unavailable' };
    };
    const backfill = await w.open();
    await start(backfill);
    await finished(backfill);
    expect(at).toHaveLength(6);
    expect(at[4]! - at[3]!).toBeGreaterThanOrEqual(390);
    // 沒從頭算會是 800。
    expect(at[5]! - at[4]!).toBeLessThan(500);
  });

  it('有進展就重新算：每次都做得成一題的不會被放棄', async () => {
    const w = world({ a: [1, 2, 3, 4, 5, 6] });
    w.state.timing = { retryMinMs: 60, retryMaxMs: 60, giveUpMs: 100, settleMs: 20 };
    w.state.fill = async (_threadId, { turnSeqs }, onTurn) => {
      onTurn(turnSeqs[0]!, 'labeled');
      return { ok: false, error: 'unavailable' };
    };
    const backfill = await w.open();
    await start(backfill);
    await finished(backfill);
    expect(jobOf(backfill).counts).toEqual(counts({ labeled: 6 }));
  });

  it('對話已經刪除：不交給寫者，剩下的記成已刪除', async () => {
    const w = world();
    w.state.fate = async (threadId) => (threadId === 'a' ? 'gone' : 'live');
    const backfill = await w.open();
    await start(backfill);
    await finished(backfill);
    expect(w.calls).toEqual([['b', [3]]]);
    expect(jobOf(backfill).counts).toEqual(counts({ labeled: 1, deleted: 2 }));
  });

  it('查不出在不在：當成在，交給寫者試', async () => {
    const w = world({ a: [1] });
    w.state.fate = () => Promise.reject(new Error('讀不到'));
    const backfill = await w.open();
    await start(backfill);
    await finished(backfill);
    expect(jobOf(backfill).counts).toEqual(counts({ labeled: 1 }));
  });
});

describe('放棄的時限是 0', () => {
  it('打不開的當場放棄、只試一次；做得完的不算放棄', async () => {
    const w = world();
    w.state.timing = { ...FAST, giveUpMs: 0 };
    w.state.fill = async (threadId, order, onTurn, signal) =>
      threadId === 'a'
        ? { ok: false, error: 'unavailable' }
        : labelAll(threadId, order, onTurn, signal);
    const backfill = await w.open();
    await start(backfill, { actor: 'host' });
    await finished(backfill);
    await backfill.close();
    expect(w.calls).toHaveLength(2);
    const report = JSON.parse(await readFile(join(w.dir, 'job.result.json'), 'utf8')) as object;
    expect(report).toMatchObject({ labeled: 1, failed: 2, errors: ['a：一直打不開'] });
  });
});

describe('threadFate', () => {
  it('正在刪的跟不在了分開；讀得到就是在', async () => {
    const fate = (hidden: 'deleting' | 'deleted' | undefined, access?: object) =>
      threadFate(
        't',
        async () => hidden,
        async () => access,
      );
    expect(await fate('deleting')).toBe('deleting');
    expect(await fate('deleted')).toBe('gone');
    expect(await fate(undefined)).toBe('gone');
    expect(await fate(undefined, {})).toBe('live');
  });
});

describe('刪除讓開', () => {
  it('正在做那一條：中止、等寫者放手才回來；刪完記成已刪除', async () => {
    const w = world();
    let fate: 'live' | 'deleting' | 'gone' = 'live';
    let letGo = false;
    w.state.fate = async (threadId) => (threadId === 'a' ? fate : 'live');
    w.state.fill = async (threadId, order, onTurn, signal) => {
      if (threadId !== 'a') return labelAll(threadId, order, onTurn, signal);
      const result = await untilAborted(signal);
      await new Promise((resolve) => setTimeout(resolve, 30));
      letGo = true;
      return result;
    };
    const backfill = await w.open();
    await start(backfill);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    fate = 'deleting';
    await backfill.yieldThread('a');
    expect(letGo).toBe(true);
    await vi.waitFor(() => expect(jobOf(backfill).counts.labeled).toBe(1));
    // 還沒刪成：不算已刪除，也不再碰它。
    expect(jobOf(backfill)).toMatchObject({ state: 'running', counts: counts({ labeled: 1 }) });
    fate = 'gone';
    await finished(backfill);
    expect(w.calls.map(([threadId]) => threadId)).toEqual(['a', 'b']);
    expect(jobOf(backfill).counts).toEqual(counts({ labeled: 1, deleted: 2 }));
  });

  it('讓開時寫者正好回打不開：不記成失敗，退回來接著做完', async () => {
    const w = world({ a: [1] });
    let first = true;
    w.state.fill = async (threadId, order, onTurn, signal) => {
      if (!first) return labelAll(threadId, order, onTurn, signal);
      first = false;
      await untilAborted(signal);
      return { ok: false, error: 'cannot_open' };
    };
    const backfill = await w.open();
    await start(backfill);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    await backfill.yieldThread('a');
    await finished(backfill);
    expect(jobOf(backfill).counts).toEqual(counts({ labeled: 1 }));
  });

  it('刪除沒成、退回來了：接著做完；讓開不算打不開', async () => {
    const w = world({ a: [1] });
    w.state.timing = { ...FAST, giveUpMs: 0 };
    let first = true;
    w.state.fill = async (threadId, order, onTurn, signal) => {
      if (!first) return labelAll(threadId, order, onTurn, signal);
      first = false;
      return untilAborted(signal);
    };
    const backfill = await w.open();
    await start(backfill);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    await backfill.yieldThread('a');
    await finished(backfill);
    expect(jobOf(backfill).counts).toEqual(counts({ labeled: 1 }));
  });

  it('不是手上那一條、或沒有在做：什麼都不中止', async () => {
    const w = world();
    const backfill = await w.open();
    await backfill.yieldThread('a');
    let aborted = false;
    w.state.fill = (_threadId, _order, _onTurn, signal) => {
      signal.addEventListener('abort', () => (aborted = true));
      return untilAborted(signal);
    };
    await start(backfill);
    await vi.waitFor(() => expect(w.calls).toHaveLength(1));
    await backfill.yieldThread('b');
    expect(aborted).toBe(false);
  });
});
