/**
 * 補標的交件匣與命令列（#3950）：命令列只交件與等結果，讀日誌、送分類、寫標籤都在 serve 裡；serve 不在時命令列拒絕。
 */

import { mkdir, readdir, readFile, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AccountAuditRecord } from '../accounts/account-audit.js';
import { HARNESS_HOME_ENV } from '../harness-home.js';
import { parseInstant, runLabelBackfillCli } from '../label-backfill-cli.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import {
  aliveText,
  parseAlive,
  BACKFILL_ALIVE_FILE,
  BACKFILL_POLL_MS,
  parseBackfillRequest,
  startBackfillSpool,
} from './label-backfill-spool.js';
import { JOB_FILE, LABEL_BACKFILL_DIR, openLabelBackfill } from './label-backfill-job.js';
import type { LabelBackfill, LabelBackfillOptions } from './label-backfill-job.js';
import type { TurnBacklogReady } from '../turn-stats/turn-stats-query.js';

const liveHomes = vi.hoisted(() => new Set<string>());

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    rmSync: (...args: Parameters<typeof actual.rmSync>): void => {
      if (liveHomes.has(String(args[0]))) {
        throw new Error(`收暫存目錄時 serve 還在收件：${String(args[0])}`);
      }
      actual.rmSync(...args);
    },
  };
});

const { tempDir } = useTempDirs();
const POLL_MS = 20;
// 命令列看心跳舊過 `pollMs` 的 5 倍才當 serve 不在：給它寬的那一個，主機忙時交件匣晚一點重寫心跳也不會被誤判。
const CLI_POLL_MS = 2000;

async function until(predicate: () => Promise<boolean>, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await predicate()) && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// 結果檔先寫、`end` 稽核後記：看得到結果檔不代表稽核到了。
const ended = (audits: readonly AccountAuditRecord[]): boolean =>
  audits.some((entry) => 'action' in entry && entry.action === 'end');

const aborted = (signal: AbortSignal): Promise<{ ok: false; error: 'unavailable' }> =>
  new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve({ ok: false, error: 'unavailable' }), {
      once: true,
    });
  });

async function spoolNames(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => !/^\.[0-9a-f-]{36}\.tmp$/u.test(name));
}

type Threads = Readonly<Record<string, readonly { readonly seq: number; readonly at: number }[]>>;

/** 統計表的替身：照提問時間挑。 */
function statsOf(threads: Threads): LabelBackfillOptions['stats'] {
  return {
    backlog: async ({ from = 0, to = Number.MAX_SAFE_INTEGER }) => {
      const conversations = Object.entries(threads).flatMap(([threadId, turns]) => {
        const turnSeqs = turns.filter(({ at }) => at >= from && at < to).map(({ seq }) => seq);
        return turnSeqs.length === 0 ? [] : [{ threadId, turnSeqs }];
      });
      const unlabeled = conversations.reduce((total, each) => total + each.turnSeqs.length, 0);
      const none = { relabel: 0, deleted: 0, open: 0, unreadable: 0 };
      return { state: 'ready', conversations, unlabeled, ...none };
    },
  };
}

type Fill = LabelBackfillOptions['writer']['backfill'];

const STATS = statsOf({
  a: [100, 200, 300].map((at, seq) => ({ seq, at })),
  outside: [{ seq: 0, at: 999 }],
});

describe('parseBackfillRequest', () => {
  it('兩個整數、from 早於 to、dryRun 是布林', () => {
    expect(parseBackfillRequest({ from: 1, to: 2, dryRun: false })).toEqual({
      from: 1,
      to: 2,
      dryRun: false,
    });
    expect(parseBackfillRequest({ from: 2, to: 2, dryRun: false })).toBeUndefined();
    expect(parseBackfillRequest({ from: 1, to: 2 })).toBeUndefined();
    expect(parseBackfillRequest({ from: 1.5, to: 2, dryRun: true })).toBeUndefined();
    expect(parseBackfillRequest('x')).toBeUndefined();
    expect(parseBackfillRequest(null)).toBeUndefined();
    expect(parseBackfillRequest({ from: 1, to: '2', dryRun: false })).toBeUndefined();
  });
});

it('心跳的內容：代號與時區都要在；舊版只寫代號的、寫到一半的不算', () => {
  expect(parseAlive(aliveText(12, 'Asia/Taipei'))).toEqual({ pid: 12, timeZone: 'Asia/Taipei' });
  for (const text of ['', '12', '12\n', 'x\nUTC\n', '\nUTC\n']) {
    expect(parseAlive(text), text).toBeUndefined();
  }
});

describe('交件匣與命令列', () => {
  const started: (() => Promise<void>)[] = [];
  afterEach(async () => {
    await Promise.all(started.splice(0).map((stop) => stop()));
  });

  async function serve(
    home: string,
    override: {
      stats?: LabelBackfillOptions['stats'];
      fill?: Fill;
      timeZone?: string;
      auditFails?: boolean;
      gone?: boolean;
    } = {},
  ) {
    const calls: string[] = [];
    const audits: AccountAuditRecord[] = [];
    const warnings: string[] = [];
    const audit = {
      record: async (entry: AccountAuditRecord) => {
        if (override.auditFails === true) throw new Error('磁碟滿了');
        audits.push(entry);
      },
      close: async () => undefined,
    };
    const warn = (line: string) => void warnings.push(line);
    const backfill = await openLabelBackfill({
      home,
      enabled: true,
      stats: override.stats ?? STATS,
      writer: {
        backfill: async (threadId, order, onTurn, signal) => {
          calls.push(`${threadId} ${order.turnSeqs.join(',')}`);
          if (override.fill !== undefined) return override.fill(threadId, order, onTurn, signal);
          for (const seq of order.turnSeqs) onTurn(seq, seq === 0 ? 'skipped' : 'labeled');
          return { ok: true };
        },
      },
      fate: async () => (override.gone === true ? 'gone' : 'live'),
      audit,
      warn,
    });
    const stop = await startBackfillSpool({
      home,
      backfill,
      timeZone: override.timeZone ?? 'UTC',
      audit,
      warn,
      pollMs: POLL_MS,
    });
    liveHomes.add(home);
    const stopped = async (): Promise<void> => {
      await Promise.all([backfill.close(), stop()]);
      liveHomes.delete(home);
    };
    started.push(stopped);
    return { backfill, calls, audits, warnings, stop: stopped };
  }

  async function cli(home: string, argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runLabelBackfillCli({
      argv,
      env: { [HARNESS_HOME_ENV]: home },
      printer: { log: (line) => void out.push(line), error: (line) => void err.push(line) },
      pollMs: CLI_POLL_MS,
    });
    return { code, out, err };
  }

  async function alive(home: string): Promise<void> {
    const file = join(home, LABEL_BACKFILL_DIR, BACKFILL_ALIVE_FILE);
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      if (
        await stat(file).then(
          () => true,
          () => false,
        )
      )
        return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('serve 沒起來');
  }

  it('serve 不在：命令列拒絕、退出碼 1、不留請求', async () => {
    const home = tempDir('nx-backfill-');
    const run = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02']);
    expect(run.code).toBe(1);
    expect(run.err.join('\n')).toContain('先用同一個 home 起 serve');
    expect(await readdir(home)).toEqual([]);
  });

  it('只寫日期照那個 serve 的統計時區換算，--to 不含那一天', async () => {
    const home = tempDir('nx-backfill-');
    const { audits } = await serve(home, { timeZone: 'Asia/Taipei' });
    const run = await cli(home, ['--from', '2026-12-01', '--to', '2026-12-08', '--dry-run']);
    expect(run.code).toBe(0);
    expect(audits).toMatchObject([
      {
        from: Date.parse('2026-12-01T00:00:00+08:00'),
        to: Date.parse('2026-12-08T00:00:00+08:00'),
      },
    ]);
  });

  it('一頭日期一頭時刻：先後照 serve 的時區比，不先照 UTC 擋掉', async () => {
    const home = tempDir('nx-backfill-');
    const { audits } = await serve(home, { timeZone: 'Asia/Taipei' });
    const argv = (to: string) => ['--from', '2026-12-02', '--to', to, '--dry-run'];
    expect((await cli(home, argv('2026-12-01T20:00:00Z'))).code).toBe(0);
    expect(audits).toMatchObject([{ from: Date.parse('2026-12-02T00:00:00+08:00') }]);
    const reversed = await cli(home, argv('2026-12-01T16:00:00Z'));
    expect(reversed).toMatchObject({ code: 2, err: ['--from 要早於 --to。'] });

    const west = tempDir('nx-backfill-');
    await serve(west, { timeZone: 'America/New_York' });
    const kill = vi.spyOn(process, 'kill');
    const flipped = ['--from', '2026-12-02T03:00:00Z', '--to', '2026-12-02', '--dry-run'];
    expect((await cli(west, flipped)).code).toBe(0);
    // 只問那個行程在不在，不真的送訊號。
    expect(kill.mock.calls.length).toBeGreaterThan(0);
    expect(new Set(kill.mock.calls.map(([, signal]) => signal))).toEqual(new Set([0]));
    kill.mockRestore();
  });

  it('心跳裡的時區讀不懂：拋出來，不當成用法錯', async () => {
    const home = tempDir('nx-backfill-');
    const s = await serve(home);
    await s.stop();
    await writeFile(
      join(home, LABEL_BACKFILL_DIR, BACKFILL_ALIVE_FILE),
      aliveText(process.pid, 'Asia/Nowhere'),
    );
    await expect(cli(home, ['--from', '2026-12-01', '--to', '2026-12-02'])).rejects.toThrow(
      RangeError,
    );
  });

  it('serve 停了（心跳太舊）：命令列拒絕', async () => {
    const home = tempDir('nx-backfill-');
    const s = await serve(home);
    await alive(home);
    await s.stop();
    const file = join(home, LABEL_BACKFILL_DIR, BACKFILL_ALIVE_FILE);
    await writeFile(file, aliveText(process.pid, 'UTC'));
    const stale = new Date(Date.now() - CLI_POLL_MS * 6);
    await utimes(file, stale, stale);
    expect((await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02'])).code).toBe(1);
  });

  it('試算：印要送的請求數，不送；記一筆稽核；結果檔讀完就刪', async () => {
    const home = tempDir('nx-backfill-');
    const s = await serve(home);
    await alive(home);
    const run = await cli(home, [
      '--from',
      '1970-01-01T00:00:00.100Z',
      '--to',
      '1970-01-01T00:00:00.300Z',
      '--dry-run',
    ]);
    expect(run.code).toBe(0);
    expect(run.out).toEqual(['試算：1 條 thread、2 個分類請求要送（沒有送）。']);
    expect(s.calls).toEqual([]);
    expect(s.audits).toEqual([
      {
        event: 'turn_label_backfill',
        action: 'dry-run',
        jobId: expect.any(String) as string,
        from: 100,
        to: 300,
        threads: 1,
        requests: 2,
        byHostOwner: true,
      },
    ]);
    const left = (await spoolNames(join(home, LABEL_BACKFILL_DIR))).filter(
      (name) => name !== BACKFILL_ALIVE_FILE,
    );
    expect(left).toEqual([]);
  });

  it('真的補：交給寫者，印各數', async () => {
    const home = tempDir('nx-backfill-');
    const s = await serve(home);
    await alive(home);
    const run = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02']);
    expect(run.code).toBe(0);
    expect(s.calls).toEqual(['a 0,1,2', 'outside 0']);
    expect(run.out).toEqual(['補標：2 條 thread、4 題；貼上 2、跳過 2、失敗 0。']);
    expect(run.err).toEqual([]);
    await until(async () => ended(s.audits), 2000);
    expect(s.audits).toMatchObject([
      { action: 'start', from: 0, to: 86_400_000, requests: 4, byHostOwner: true },
      { action: 'end', outcome: 'done', labeled: 2, skipped: 2 },
    ]);
  });

  it('沒有要補的：印 0，不開成一份工作', async () => {
    const home = tempDir('nx-backfill-');
    const s = await serve(home, { stats: statsOf({}) });
    const run = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02']);
    expect(run).toMatchObject({
      code: 0,
      out: ['補標：0 條 thread、0 題；貼上 0、跳過 0、失敗 0。'],
    });
    expect(s.backfill.status().job).toBeNull();
    expect(s.audits).toEqual([]);
  });

  it('對話讀不了、已刪除的講得出來', async () => {
    const home = tempDir('nx-backfill-');
    const base = await STATS.backlog({});
    const s = await serve(home, {
      stats: { backlog: async () => ({ ...base, unreadable: 2 }) as TurnBacklogReady },
      fill: async (_threadId, { turnSeqs }, onTurn) => {
        for (const seq of turnSeqs) onTurn(seq, 'failed');
        return { ok: true };
      },
    });
    const dry = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02', '--dry-run']);
    expect(dry.err).toEqual(['沒補到：有 2 題的對話讀不了']);
    expect(s.calls).toEqual([]);
  });

  it('交件之後才問的不算：到檔案放下的那一刻為止', async () => {
    const home = tempDir('nx-backfill-');
    const dir = join(home, LABEL_BACKFILL_DIR);
    await mkdir(dir, { recursive: true });
    const at = 1_700_000_000_000;
    const file = join(dir, 'x.request.json');
    await writeFile(file, JSON.stringify({ from: 0, to: at * 2, dryRun: false }));
    await utimes(file, new Date(at), new Date(at));
    const s = await serve(home, {
      stats: statsOf({
        a: [
          { seq: 1, at },
          { seq: 2, at: at + 1 },
        ],
      }),
    });
    await until(async () => (await readdir(dir)).includes('x.result.json'));
    expect(s.calls).toEqual(['a 1']);
  });

  it('已經有一份在做：新交的當場拒絕、結束碼 1，不排隊；試算照算', async () => {
    const home = tempDir('nx-backfill-');
    const s = await serve(home, { fill: (_id, _order, _onTurn, signal) => aborted(signal) });
    const actor = { accountId: 'dev', loginId: 'l' };
    await s.backfill.start({ range: {}, askedBefore: 1_000, actor });
    const run = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02']);
    expect(run.code).toBe(1);
    expect(run.err.join('\n')).toContain('已經有一份補標在做');
    const dry = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02', '--dry-run']);
    expect(dry.out).toEqual(['試算：2 條 thread、4 個分類請求要送（沒有送）。']);
    expect(s.calls).toEqual(['a 0,1,2']);
  });

  it('命令列開的被人在網頁停掉：說被停止、印停下時的數字、結束碼 1', async () => {
    const home = tempDir('nx-backfill-');
    const s = await serve(home, {
      fill: (_id, _order, onTurn, signal) => {
        onTurn(1, 'labeled');
        return aborted(signal);
      },
    });
    const pending = cli(home, ['--from', '1970-01-01', '--to', '1970-01-02']);
    await until(async () => s.backfill.status().job?.counts.labeled === 1);
    const { id } = s.backfill.status().job!;
    expect(await s.backfill.stop(id, { accountId: 'dev', loginId: 'l' })).toBe(true);
    const run = await pending;
    expect(run.code).toBe(1);
    expect(run.err).toEqual(['這份補標被停止了，下面是停下時的數字。']);
    expect(run.out).toEqual(['補標：2 條 thread、4 題；貼上 1、跳過 0、失敗 0。']);
  });

  it('途中被刪掉的另外寫幾題', async () => {
    const home = tempDir('nx-backfill-');
    await serve(home, { gone: true });
    const run = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02']);
    expect(run.out).toEqual(['補標：2 條 thread、4 題；貼上 0、跳過 0、失敗 0、對話已刪除 4。']);
  });

  it('稽核記不進去：不開始，命令列回 1', async () => {
    const home = tempDir('nx-backfill-');
    const s = await serve(home, { auditFails: true });
    const run = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02']);
    expect(run.code).toBe(1);
    expect(run.err.join('\n')).toContain('沒有開始');
    expect(s.calls).toEqual([]);
  });

  it.each([[[]], [['--dry-run']]])(
    '統計表還在整理：請求留著，整理好了才做（%s）',
    async (extra) => {
      const home = tempDir('nx-backfill-');
      let ready = false;
      const s = await serve(home, {
        stats: {
          backlog: async (query) =>
            ready ? STATS.backlog(query) : { state: 'building', done: 0, total: null },
        },
      });
      const pending = cli(home, ['--from', '1970-01-01', '--to', '1970-01-02', ...extra]);
      await new Promise((resolve) => setTimeout(resolve, POLL_MS * 5));
      expect(s.calls).toEqual([]);
      ready = true;
      expect((await pending).code).toBe(0);
    },
  );

  it('對話資料讀不到：命令列回 1', async () => {
    const home = tempDir('nx-backfill-');
    const { audits } = await serve(home, {
      stats: { backlog: async () => ({ state: 'unavailable', reason: 'failed' }) },
    });
    const run = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02']);
    expect(run).toMatchObject({ code: 1, err: [expect.stringContaining('對話資料讀不到')] });
    const dry = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02', '--dry-run']);
    expect(dry.code).toBe(1);
    expect(audits).toEqual([]);
  });

  it('開成工作之後、刪請求之前死了：重啟接著做同一份，不當成第二份', async () => {
    const home = tempDir('nx-backfill-');
    const dir = join(home, LABEL_BACKFILL_DIR);
    const first = await serve(home, { fill: (_id, _order, _onTurn, signal) => aborted(signal) });
    await first.backfill.start({ range: {}, askedBefore: 1_000, actor: 'host', id: 'x' });
    await first.stop();
    await writeFile(
      join(dir, 'x.request.json'),
      JSON.stringify({ from: 0, to: 1000, dryRun: false }),
    );
    const second = await serve(home);
    await until(async () => {
      const names = await readdir(dir);
      return names.includes('x.result.json') && !names.includes('x.request.json');
    });
    await until(async () => ended(second.audits), 2000);
    expect(second.calls).toEqual(['a 0,1,2', 'outside 0']);
    expect(second.audits).toMatchObject([{ action: 'end', jobId: 'x' }]);
  });

  it('壞的請求檔：寫回錯誤，不送', async () => {
    const home = tempDir('nx-backfill-');
    const s = await serve(home);
    await alive(home);
    const dir = join(home, LABEL_BACKFILL_DIR);
    await writeFile(join(dir, 'x.request.json'), '{"from":1}');
    const end = Date.now() + 5000;
    const settled = async (): Promise<boolean> => {
      const names = await readdir(dir);
      return names.includes('x.result.json') && !names.includes('x.request.json');
    };
    while (!(await settled()) && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect((await spoolNames(dir)).sort()).toEqual([BACKFILL_ALIVE_FILE, 'x.result.json']);
    expect(JSON.parse(await readFile(join(dir, 'x.result.json'), 'utf8'))).toEqual({
      error: '請求的形狀不對',
    });
    expect(s.calls).toEqual([]);
    expect(s.audits).toEqual([]);
  });

  it('serve 那邊做不了：不記稽核，命令列回 1', async () => {
    const home = tempDir('nx-backfill-');
    const s = await serve(home, {
      stats: { backlog: () => Promise.reject(new Error('磁碟壞了')) },
    });
    await alive(home);
    const run = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02']);
    expect(run.code).toBe(1);
    expect(run.err.join('\n')).toContain('serve 做不了這份補標：Error: 磁碟壞了');
    expect(s.audits).toEqual([]);
  });

  it('serve 起來時就在的兩份：一份一份做，不拒絕；停下之後都留著', async () => {
    const home = tempDir('nx-backfill-');
    const dir = join(home, LABEL_BACKFILL_DIR);
    await mkdir(dir, { recursive: true });
    const body = JSON.stringify({ from: 0, to: 1000, dryRun: false });
    await writeFile(join(dir, 'a.request.json'), body);
    await writeFile(join(dir, 'b.request.json'), body);
    const s = await serve(home, { fill: (_id, _order, _onTurn, signal) => aborted(signal) });
    await until(async () => s.calls.length === 1);
    // a 還在做的時候交件匣照樣每輪寫心跳：刪掉、等它重寫兩次，就確定 a 做到一半時又輪過。
    for (let round = 0; round < 2; round += 1) {
      await unlink(join(dir, BACKFILL_ALIVE_FILE));
      await alive(home);
    }
    expect(s.backfill.status().job?.id).toBe('a');
    expect((await readdir(dir)).filter((name) => name.startsWith('b.'))).toEqual([
      'b.request.json',
    ]);
    await s.stop();
    expect((await readdir(dir)).sort()).toEqual(['a.done.jsonl', 'b.request.json', JOB_FILE]);
    const again = await serve(home);
    await until(async () => (await readdir(dir)).includes('b.result.json'));
    expect(again.calls).toEqual(['a 0,1,2', 'outside 0', 'a 0,1,2', 'outside 0']);
  });

  it('開始收件回來時第一次心跳已經寫好：serve 一起來命令列就看得到', async () => {
    const home = tempDir('nx-backfill-');
    await serve(home);
    expect(await readFile(join(home, LABEL_BACKFILL_DIR, BACKFILL_ALIVE_FILE), 'utf8')).toBe(
      `${String(process.pid)}\nUTC\n`,
    );
  });

  it('心跳照 pollMs 重寫', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    const home = tempDir('nx-backfill-');
    try {
      await serve(home);
      expect(interval.mock.calls.map((call) => call[1])).toEqual([POLL_MS]);
    } finally {
      interval.mockRestore();
    }
    await unlink(join(home, LABEL_BACKFILL_DIR, BACKFILL_ALIVE_FILE));
    await alive(home);
  });

  it('不給 pollMs 時每 2 秒掃一次', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    try {
      const stop = await startBackfillSpool({
        home: tempDir('nx-backfill-'),
        backfill: { status: () => ({ enabled: true, job: null }) } as LabelBackfill,
        timeZone: 'UTC',
        audit: { record: async () => undefined, close: async () => undefined },
        warn: () => undefined,
      });
      await stop();
      expect(interval.mock.calls.map((call) => call[1])).toEqual([2000]);
    } finally {
      interval.mockRestore();
    }
  });

  it('命令列不給 env、printer、pollMs 時用行程的環境與預設值', async () => {
    const home = tempDir('nx-backfill-');
    await serve(home);
    await alive(home);
    vi.stubEnv(HARNESS_HOME_ENV, home);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const code = await runLabelBackfillCli({
        argv: [
          '--from',
          '1970-01-01T00:00:00.100Z',
          '--to',
          '1970-01-01T00:00:00.300Z',
          '--dry-run',
        ],
      });
      expect(code).toBe(0);
      expect(log.mock.calls).toEqual([['試算：1 條 thread、2 個分類請求要送（沒有送）。']]);
    } finally {
      log.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('不給 pollMs：心跳舊到兩個預設間隔還算 serve 在；交了件等不到就收回請求、回 1', async () => {
    const home = tempDir('nx-backfill-');
    const dir = join(home, LABEL_BACKFILL_DIR);
    await mkdir(dir, { recursive: true });
    const file = join(dir, BACKFILL_ALIVE_FILE);
    await writeFile(file, aliveText(process.pid, 'UTC'));
    const old = new Date(Date.now() - BACKFILL_POLL_MS * 2);
    await utimes(file, old, old);
    const err: string[] = [];
    const code = await runLabelBackfillCli({
      argv: ['--from', '1970-01-01', '--to', '1970-01-02', '--timeout-ms', '1'],
      env: { [HARNESS_HOME_ENV]: home },
      printer: { log: () => undefined, error: (line) => void err.push(line) },
    });
    expect(code).toBe(1);
    expect(err).toHaveLength(1);
    expect(err[0]).toMatch(/^等了 1 毫秒還沒做完/u);
    expect(await readdir(dir)).toEqual([BACKFILL_ALIVE_FILE]);
  });

  it('serve 起來時把 v0.8.0 以前做到一半留下的 .running.json 放回去做', async () => {
    const home = tempDir('nx-backfill-');
    const dir = join(home, LABEL_BACKFILL_DIR);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'x.running.json'),
      JSON.stringify({ from: 0, to: 86400000, dryRun: false }),
    );
    const s = await serve(home);
    await until(async () => {
      const names = await readdir(dir);
      return names.includes('x.result.json') && !names.includes('x.request.json');
    });
    expect(s.calls).toEqual(['a 0,1,2', 'outside 0']);
    await s.stop();
    expect((await spoolNames(dir)).sort()).toEqual([JOB_FILE, 'x.done.jsonl', 'x.result.json']);
  });

  it('請求檔是截斷的 JSON：寫回錯誤，不卡在 .running.json', async () => {
    const home = tempDir('nx-backfill-');
    await serve(home);
    await alive(home);
    const dir = join(home, LABEL_BACKFILL_DIR);
    await writeFile(join(dir, 'x.request.json'), '{"from":');
    await until(async () => {
      const names = await readdir(dir);
      return names.includes('x.result.json') && !names.includes('x.request.json');
    });
    expect((await spoolNames(dir)).sort()).toEqual([BACKFILL_ALIVE_FILE, 'x.result.json']);
    expect(JSON.parse(await readFile(join(dir, 'x.result.json'), 'utf8'))).toEqual({
      error: '請求的形狀不對',
    });
  });

  it('等的途中 serve 停了（心跳不見）：命令列不等到時限，說請求留著、serve 再起來會接著做，回 1', async () => {
    const home = tempDir('nx-backfill-');
    const dir = join(home, LABEL_BACKFILL_DIR);
    await mkdir(dir, { recursive: true });
    const file = join(dir, BACKFILL_ALIVE_FILE);
    await writeFile(file, aliveText(process.pid, 'UTC'));
    const pending = cli(home, [
      '--from',
      '1970-01-01',
      '--to',
      '1970-01-02',
      '--timeout-ms',
      '3000',
    ]);
    await until(async () => (await readdir(dir)).some((name) => name.endsWith('.request.json')));
    await unlink(file);
    const run = await pending;
    expect(run.code).toBe(1);
    expect(run.err).toHaveLength(1);
    expect(run.err[0]).toMatch(/^serve 不在收件了/u);
    expect(run.err[0]).toContain('serve 再起來會接著做');
    expect((await readdir(dir)).filter((name) => name.endsWith('.request.json'))).toHaveLength(1);
  });

  it('停止收件會撤掉心跳', async () => {
    const home = tempDir('nx-backfill-');
    const s = await serve(home);
    await alive(home);
    await s.stop();
    expect(await readdir(join(home, LABEL_BACKFILL_DIR))).toEqual([]);
  });
});

describe('命令列的參數', () => {
  async function code(argv: string[]): Promise<number> {
    return runLabelBackfillCli({
      argv,
      env: { [HARNESS_HOME_ENV]: tempDir('nx-backfill-') },
      printer: { log: () => undefined, error: () => undefined },
    });
  }

  it('用法錯一律退出碼 2', async () => {
    expect(await code([])).toBe(2);
    expect(await code(['--from', '2026-12-02', '--to', '2026-12-01'])).toBe(2);
    expect(await code(['--from', '2026-12-01', '--to', '2026-12-01'])).toBe(2);
    expect(await code(['--from', 'yesterday', '--to', '2026-12-01'])).toBe(2);
    expect(await code(['--from', '2026-12-01', '--to', '2026-12-02', '--timeout-ms', '0'])).toBe(2);
    expect(await code(['--from', '2026-12-01', '--to', '2026-12-02', '--timeout-ms', 'abc'])).toBe(
      2,
    );
    expect(await code(['--from', '2026-12-01', '--to', '2026-12-02', '--timeout-ms', '1.5'])).toBe(
      2,
    );
    expect(await code(['--from', '2026-12-01', '--to', '2026-12-02', '--bogus'])).toBe(2);
  });

  it('用法錯的訊息說哪裡錯', async () => {
    const run = async (argv: string[]): Promise<string[]> => {
      const err: string[] = [];
      await runLabelBackfillCli({
        argv,
        env: { [HARNESS_HOME_ENV]: tempDir('nx-backfill-') },
        printer: { log: () => undefined, error: (line) => void err.push(line) },
      });
      return err;
    };
    expect(await run(['--to', '2026-12-01'])).toEqual(['要給 --from 與 --to。']);
    expect(await run(['--from', '2026-12-01'])).toEqual(['要給 --from 與 --to。']);
    const bogus = await run(['--from', '2026-12-01', '--to', '2026-12-02', '--bogus']);
    expect(bogus).toHaveLength(1);
    expect(bogus[0]).toMatch(/^Unknown option '--bogus'/u);
  });

  it('匯入這支檔不會自己跑起來', () => {
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('--help、--version 退出碼 0', async () => {
    expect(await code(['--help'])).toBe(0);
    expect(await code(['--version'])).toBe(0);
  });

  it('只有日期是那個時區那一天的開始；時刻照它寫的時區', () => {
    expect(parseInstant('2026-12-01', '--from', 'UTC')).toBe(Date.UTC(2026, 11, 1));
    expect(parseInstant('2026-12-01', '--from', 'Asia/Taipei')).toBe(Date.UTC(2026, 10, 30, 16));
    expect(parseInstant('2026-12-01T08:00:00+08:00', '--from', 'UTC')).toBe(Date.UTC(2026, 11, 1));
    for (const text of [
      '12/01/2026',
      '2026-13-45',
      '2026-02-30',
      '2026-12-01Tnoon',
      'on 2026-12-01',
    ]) {
      expect(() => parseInstant(text, '--from', 'UTC')).toThrow('--from 不是 ISO 8601');
    }
  });
});
