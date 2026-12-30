/**
 * 補標的交件匣與命令列（#3950）：命令列只交件與等結果，讀日誌、送分類、寫標籤都在 serve 裡；serve 不在時命令列拒絕。
 */

import { tmpdir } from 'node:os';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  unlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

import { AIMessage } from '@langchain/core/messages';
import { SessionLog, toLoggedMessage } from '@nexus/core';
import type { SessionEvent, SessionStore } from '@nexus/core';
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
  LABEL_BACKFILL_DIR,
  parseBackfillRequest,
  runBackfill,
  startBackfillSpool,
} from './label-backfill-spool.js';
import type { TurnLabelWriter } from './turn-label-writer.js';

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

async function spoolNames(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => !/^\.[0-9a-f-]{36}\.tmp$/u.test(name));
}

function threadEvents(times: readonly number[], labeledFirst = false): SessionEvent[] {
  const log = new SessionLog('t');
  const startTimes = new Map<number, number>();
  times.forEach((time, index) => {
    const start = log.append('turn/start', { kind: 'message', text: `第 ${String(index)} 題` });
    startTimes.set(start.seq, time);
    log.append('assistant/message', { message: toLoggedMessage(new AIMessage('答')) });
    log.append('turn/end', {});
    if (index === 0 && labeledFirst) {
      log.append(
        'turn/label',
        { turnSeq: start.seq, topic: 'general', status: 'answered', topicsVersion: 1 },
        { ignorable: true },
      );
    }
  });
  return log.events.map((event) => ({ ...event, time: startTimes.get(event.seq) ?? event.time }));
}

function fakeStore(
  threads: Readonly<Record<string, { events?: SessionEvent[]; parent?: string }>>,
) {
  return {
    list: async () => ({
      sessions: Object.entries(threads).map(([id, thread]) => ({
        header: { id, ...(thread.parent !== undefined && { parentSession: thread.parent }) },
      })),
      unreadable: [],
    }),
    open: async (id: string) => ({
      read: async () => {
        const events = threads[id]?.events;
        if (events === undefined) throw new Error('壞檔');
        return events;
      },
    }),
  } as unknown as SessionStore;
}

function fakeWriter(calls: string[]): TurnLabelWriter {
  return {
    correct: () => Promise.reject(new Error('不該更正')),
    backfill: async (threadId, from, to) => {
      calls.push(`${threadId} ${String(from)} ${String(to)}`);
      return threadId === 'stuck'
        ? { ok: false, error: 'unavailable' }
        : { ok: true, counts: { labeled: 1, skipped: 1, failed: 0 } };
    },
  };
}

const STORE = fakeStore({
  a: { events: threadEvents([100, 200, 300]) },
  b: { events: threadEvents([150], true) },
  child: { events: threadEvents([150]), parent: 'a' },
  outside: { events: threadEvents([999]) },
  broken: {},
});

const HOME = join(tmpdir(), 'nexus-label-backfill-no-topics-file');

describe('runBackfill', () => {
  it('只數 root、範圍內、還沒標的；試算不送', async () => {
    const calls: string[] = [];
    const report = await runBackfill(
      { home: HOME, store: STORE, writer: fakeWriter(calls) },
      {
        from: 100,
        to: 300,
        dryRun: true,
      },
    );
    expect(report).toMatchObject({ threads: 1, requests: 2, labeled: 0, skipped: 0, failed: 0 });
    expect(report!.errors).toHaveLength(1);
    expect(report!.errors[0]).toContain('broken');
    expect(calls).toEqual([]);
  });

  it('不是試算：有題目的 thread 一條一條交給寫者，交不過去的記進 errors', async () => {
    const calls: string[] = [];
    const store = fakeStore({
      a: { events: threadEvents([100, 200]) },
      stuck: { events: threadEvents([100]) },
      none: { events: threadEvents([5000]) },
    });
    const report = await runBackfill(
      { home: HOME, store, writer: fakeWriter(calls) },
      {
        from: 0,
        to: 1000,
        dryRun: false,
      },
    );
    expect(calls).toEqual(['a 0 1000', 'stuck 0 1000']);
    expect(report).toEqual({
      threads: 2,
      requests: 3,
      labeled: 1,
      skipped: 1,
      failed: 0,
      errors: ['stuck：unavailable'],
    });
  });
  it('已經停了：會話根是空的也不做、回 undefined', async () => {
    const report = await runBackfill(
      { home: HOME, store: fakeStore({}), writer: fakeWriter([]) },
      { from: 0, to: 1000, dryRun: false },
      AbortSignal.abort(),
    );
    expect(report).toBeUndefined();
  });

  it('讀下一條 thread 時停了：不交給寫者、回 undefined', async () => {
    const calls: string[] = [];
    const stopping = new AbortController();
    const base = fakeStore({
      a: { events: threadEvents([100]) },
      b: { events: threadEvents([100]) },
    });
    const store = {
      list: () => base.list(),
      open: async (id: string, mode: 'read') => {
        if (id === 'b') stopping.abort();
        return base.open(id, mode);
      },
    } as unknown as SessionStore;
    const report = await runBackfill(
      { home: HOME, store, writer: fakeWriter(calls) },
      { from: 0, to: 1000, dryRun: false },
      stopping.signal,
    );
    expect(report).toBeUndefined();
    expect(calls).toEqual(['a 0 1000']);
  });

  it('試算途中停了：不做完、回 undefined', async () => {
    const stopping = new AbortController();
    const base = fakeStore({
      a: { events: threadEvents([100]) },
      b: { events: threadEvents([100]) },
    });
    const store = {
      list: () => base.list(),
      open: async (id: string, mode: 'read') => {
        stopping.abort();
        return base.open(id, mode);
      },
    } as unknown as SessionStore;
    const report = await runBackfill(
      { home: HOME, store, writer: fakeWriter([]) },
      { from: 0, to: 1000, dryRun: true },
      stopping.signal,
    );
    expect(report).toBeUndefined();
  });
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
    override: { store?: SessionStore; writer?: TurnLabelWriter; timeZone?: string } = {},
  ) {
    const calls: string[] = [];
    const audits: AccountAuditRecord[] = [];
    const warnings: string[] = [];
    const stop = await startBackfillSpool({
      home,
      store: override.store ?? STORE,
      writer: override.writer ?? fakeWriter(calls),
      timeZone: override.timeZone ?? 'UTC',
      audit: {
        record: async (entry) => void audits.push(entry),
        close: async () => undefined,
      },
      warn: (line) => void warnings.push(line),
      pollMs: POLL_MS,
    });
    liveHomes.add(home);
    const stopped = async (): Promise<void> => {
      await stop();
      liveHomes.delete(home);
    };
    started.push(stopped);
    return { calls, audits, warnings, stop: stopped };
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
      { event: 'turn_label_backfill', from: 100, to: 300, dryRun: true, threads: 1, requests: 2 },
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
    expect(s.calls.sort()).toEqual(['a 0 86400000', 'outside 0 86400000']);
    expect(run.out[0]).toBe('補標：2 條 thread、4 題；貼上 2、跳過 2、失敗 0。');
    expect(run.err).toEqual([expect.stringContaining('broken')]);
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
      return names.includes('x.result.json') && !names.includes('x.running.json');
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

  it('serve 那邊做不了（會話根列不出來）：不記稽核，命令列回 1', async () => {
    const home = tempDir('nx-backfill-');
    const broken = {
      list: () => Promise.reject(new Error('磁碟壞了')),
    } as unknown as SessionStore;
    const s = await serve(home, { store: broken });
    await alive(home);
    const run = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02']);
    expect(run.code).toBe(1);
    expect(run.err.join('\n')).toContain('serve 做不了這份補標：Error: 磁碟壞了');
    expect(s.audits).toEqual([]);
  });

  it('一次只做一份；停下之後手上那份放回交件匣，也不再撿下一份', async () => {
    const home = tempDir('nx-backfill-');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let running = 0;
    let peak = 0;
    const writer: TurnLabelWriter = {
      correct: () => Promise.reject(new Error('不該更正')),
      backfill: async () => {
        running += 1;
        peak = Math.max(peak, running);
        await held;
        running -= 1;
        return { ok: true, counts: { labeled: 1, skipped: 0, failed: 0 } };
      },
    };
    const store = fakeStore({ a: { events: threadEvents([100]) } });
    // 兩份都在收件前放好：第一輪掃描就看得到兩份。
    const dir = join(home, LABEL_BACKFILL_DIR);
    await mkdir(dir, { recursive: true });
    const body = JSON.stringify({ from: 0, to: 1000, dryRun: false });
    await writeFile(join(dir, 'a.request.json'), body);
    await writeFile(join(dir, 'b.request.json'), body);
    const s = await serve(home, { store, writer });
    const end = Date.now() + 5000;
    while (running === 0 && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // a 還在做的時候交件匣照樣每輪寫心跳：刪掉、等它重寫兩次，就確定 a 做到一半時又輪過，b 也沒被撿。
    for (let round = 0; round < 2; round += 1) {
      await unlink(join(dir, BACKFILL_ALIVE_FILE));
      await alive(home);
    }
    expect(peak).toBe(1);
    expect((await readdir(dir)).filter((name) => name.startsWith('b.'))).toEqual([
      'b.request.json',
    ]);
    const stopped = s.stop();
    release();
    await stopped;
    expect((await readdir(dir)).sort()).toEqual(['a.request.json', 'b.request.json']);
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
        store: STORE,
        writer: fakeWriter([]),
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

  it('serve 起來時把上一台做到一半的請求（.running.json）放回去做', async () => {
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
      return names.includes('x.result.json') && !names.includes('x.running.json');
    });
    expect(s.calls.sort()).toEqual(['a 0 86400000', 'outside 0 86400000']);
    expect((await spoolNames(dir)).sort()).toEqual([BACKFILL_ALIVE_FILE, 'x.result.json']);
  });

  it('做得比好幾個掃描間隔還久：後面的心跳不把手上那份放回交件匣、也不重做', async () => {
    const home = tempDir('nx-backfill-');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const writer: TurnLabelWriter = {
      correct: () => Promise.reject(new Error('不該更正')),
      backfill: async (threadId) => {
        calls.push(threadId);
        await held;
        return { ok: true, counts: { labeled: 1, skipped: 0, failed: 0 } };
      },
    };
    const store = fakeStore({ a: { events: threadEvents([100]) } });
    const dir = join(home, LABEL_BACKFILL_DIR);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'x.request.json'),
      JSON.stringify({ from: 0, to: 1000, dryRun: false }),
    );
    await serve(home, { store, writer });
    await until(async () => calls.length === 1);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS * 5));
    expect((await spoolNames(dir)).sort()).toEqual([BACKFILL_ALIVE_FILE, 'x.running.json']);
    release();
    await until(async () => (await readdir(dir)).includes('x.result.json'));
    expect(calls).toEqual(['a']);
  });

  it('停止收件時手上那份還沒做完：手上那條 thread 的分類中止，請求放回交件匣、不寫結果', async () => {
    const home = tempDir('nx-backfill-');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const writer: TurnLabelWriter = {
      correct: () => Promise.reject(new Error('不該更正')),
      backfill: async (threadId, _from, _to, signal) => {
        calls.push(threadId);
        signals.push(signal);
        await held;
        return { ok: true, counts: { labeled: 1, skipped: 0, failed: 0 } };
      },
    };
    const store = fakeStore({
      a: { events: threadEvents([100]) },
      b: { events: threadEvents([100]) },
    });
    const dir = join(home, LABEL_BACKFILL_DIR);
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, 'x.request.json'),
      JSON.stringify({ from: 0, to: 1000, dryRun: false }),
    );
    const s = await serve(home, { store, writer });
    await until(async () => calls.length === 1);
    const stopped = s.stop();
    release();
    await stopped;
    expect(calls).toEqual(['a']);
    // 交給寫者的 signal 在停下時中止：手上那條 thread 的分類跟著停。
    expect(signals.map((signal) => signal?.aborted)).toEqual([true]);
    expect(await readdir(dir)).toEqual(['x.request.json']);
    expect(s.audits).toEqual([]);
  });

  it('請求檔是截斷的 JSON：寫回錯誤，不卡在 .running.json', async () => {
    const home = tempDir('nx-backfill-');
    await serve(home);
    await alive(home);
    const dir = join(home, LABEL_BACKFILL_DIR);
    await writeFile(join(dir, 'x.request.json'), '{"from":');
    await until(async () => {
      const names = await readdir(dir);
      return names.includes('x.result.json') && !names.includes('x.running.json');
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

describe('runBackfill 的重貼', () => {
  it('清單新增之後，貼成 other 的題目算要送的；沒新增不算', async () => {
    const log = new SessionLog('t');
    const start = log.append('turn/start', { kind: 'message', text: '問' });
    log.append('turn/end', {});
    log.append('turn/label', {
      turnSeq: start.seq,
      topic: 'other',
      status: 'answered',
      topicsVersion: 1,
    });
    const store = fakeStore({ a: { events: [...log.events] } });
    const home = await mkdtemp(join(tmpdir(), 'nx-label-spool-'));
    const count = async () =>
      (
        await runBackfill(
          { home, store, writer: fakeWriter([]) },
          { from: 0, to: Number.MAX_SAFE_INTEGER, dryRun: true },
        )
      )?.requests;
    try {
      expect(await count()).toBe(0);
      await writeFile(
        join(home, 'turn-topics.json'),
        JSON.stringify({ version: 2, addedVersion: 2, topics: [{ id: 'a', label: '甲' }] }),
      );
      expect(await count()).toBe(1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('runBackfill 的重貼', () => {
  it('清單新增之後，貼成 other 的題目算要送的；沒新增不算', async () => {
    const log = new SessionLog('t');
    const start = log.append('turn/start', { kind: 'message', text: '問' });
    log.append('turn/end', {});
    log.append('turn/label', {
      turnSeq: start.seq,
      topic: 'other',
      status: 'answered',
      topicsVersion: 1,
    });
    const store = fakeStore({ a: { events: [...log.events] } });
    const home = await mkdtemp(join(tmpdir(), 'nx-label-spool-'));
    const count = async () =>
      (
        await runBackfill(
          { home, store, writer: fakeWriter([]) },
          { from: 0, to: Number.MAX_SAFE_INTEGER, dryRun: true },
        )
      )?.requests;
    try {
      expect(await count()).toBe(0);
      await writeFile(
        join(home, 'turn-topics.json'),
        JSON.stringify({ version: 2, addedVersion: 2, topics: [{ id: 'a', label: '甲' }] }),
      );
      expect(await count()).toBe(1);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
