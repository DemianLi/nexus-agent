/**
 * 補標的交件匣與命令列（#3950）：命令列只交件與等結果，讀日誌、送分類、寫標籤都在 serve 裡；serve 不在時命令列拒絕。
 */

import { readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { AIMessage } from '@langchain/core/messages';
import { SessionLog, toLoggedMessage } from '@nexus/core';
import type { SessionEvent, SessionStore } from '@nexus/core';
import { describe, expect, it, onTestFinished } from 'vitest';

import type { AccountAuditRecord } from '../accounts/account-audit.js';
import { HARNESS_HOME_ENV } from '../harness-home.js';
import { parseInstant, runLabelBackfillCli } from '../label-backfill-cli.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import {
  BACKFILL_ALIVE_FILE,
  LABEL_BACKFILL_DIR,
  parseBackfillRequest,
  runBackfill,
  startBackfillSpool,
} from './label-backfill-spool.js';
import type { TurnLabelWriter } from './turn-label-writer.js';

const { tempDir } = useTempDirs();
const POLL_MS = 20;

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

describe('runBackfill', () => {
  it('只數 root、範圍內、還沒標的；試算不送', async () => {
    const calls: string[] = [];
    const report = await runBackfill(
      { store: STORE, writer: fakeWriter(calls) },
      {
        from: 100,
        to: 300,
        dryRun: true,
      },
    );
    expect(report).toMatchObject({ threads: 1, requests: 2, labeled: 0, skipped: 0, failed: 0 });
    expect(report.errors).toHaveLength(1);
    expect(report.errors[0]).toContain('broken');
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
      { store, writer: fakeWriter(calls) },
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
  });
});

describe('交件匣與命令列', () => {
  function serve(home: string) {
    const calls: string[] = [];
    const audits: AccountAuditRecord[] = [];
    const warnings: string[] = [];
    const stop = startBackfillSpool({
      home,
      store: STORE,
      writer: fakeWriter(calls),
      audit: {
        record: async (entry) => void audits.push(entry),
        close: async () => undefined,
      },
      warn: (line) => void warnings.push(line),
      pollMs: POLL_MS,
    });
    onTestFinished(() => stop());
    return { calls, audits, warnings, stop };
  }

  async function cli(home: string, argv: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runLabelBackfillCli({
      argv,
      env: { [HARNESS_HOME_ENV]: home },
      printer: { log: (line) => void out.push(line), error: (line) => void err.push(line) },
      pollMs: POLL_MS,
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

  it('serve 停了（心跳太舊）：命令列拒絕', async () => {
    const home = tempDir('nx-backfill-');
    const s = serve(home);
    await alive(home);
    await s.stop();
    await writeFile(join(home, LABEL_BACKFILL_DIR, BACKFILL_ALIVE_FILE), String(process.pid));
    await new Promise((resolve) => setTimeout(resolve, POLL_MS * 6));
    expect((await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02'])).code).toBe(1);
  });

  it('試算：印要送的請求數，不送；記一筆稽核；結果檔讀完就刪', async () => {
    const home = tempDir('nx-backfill-');
    const s = serve(home);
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
    const left = (await readdir(join(home, LABEL_BACKFILL_DIR))).filter(
      (name) => name !== BACKFILL_ALIVE_FILE,
    );
    expect(left).toEqual([]);
  });

  it('真的補：交給寫者，印各數', async () => {
    const home = tempDir('nx-backfill-');
    const s = serve(home);
    await alive(home);
    const run = await cli(home, ['--from', '1970-01-01', '--to', '1970-01-02']);
    expect(run.code).toBe(0);
    expect(s.calls.sort()).toEqual(['a 0 86400000', 'outside 0 86400000']);
    expect(run.out[0]).toBe('補標：2 條 thread、4 題；貼上 2、跳過 2、失敗 0。');
    expect(run.err).toEqual([expect.stringContaining('broken')]);
  });

  it('壞的請求檔：寫回錯誤，不送', async () => {
    const home = tempDir('nx-backfill-');
    const s = serve(home);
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
    expect((await readdir(dir)).sort()).toEqual([BACKFILL_ALIVE_FILE, 'x.result.json']);
    expect(s.calls).toEqual([]);
    expect(s.audits).toEqual([]);
  });

  it('停止收件會撤掉心跳', async () => {
    const home = tempDir('nx-backfill-');
    const s = serve(home);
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
    expect(await code(['--from', 'yesterday', '--to', '2026-12-01'])).toBe(2);
    expect(await code(['--from', '2026-12-01', '--to', '2026-12-02', '--timeout-ms', '0'])).toBe(2);
    expect(await code(['--from', '2026-12-01', '--to', '2026-12-02', '--bogus'])).toBe(2);
  });

  it('--help、--version 退出碼 0', async () => {
    expect(await code(['--help'])).toBe(0);
    expect(await code(['--version'])).toBe(0);
  });

  it('只有日期當 UTC 那天的 00:00；時刻照它寫的時區', () => {
    expect(parseInstant('2026-12-01', '--from')).toBe(Date.UTC(2026, 11, 1));
    expect(parseInstant('2026-12-01T08:00:00+08:00', '--from')).toBe(Date.UTC(2026, 11, 1));
    expect(() => parseInstant('12/01/2026', '--from')).toThrow('--from 不是 ISO 8601');
  });
});
