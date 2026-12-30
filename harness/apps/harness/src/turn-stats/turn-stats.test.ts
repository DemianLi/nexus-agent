import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Worker } from 'node:worker_threads';

import type { TurnTopic } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { projectKey, sessionPathsIn } from '../jsonl-session-store.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { CWD, LogScript, T0, writeLog } from './turn-stats.fixture.js';
import { TurnStatsQueryError } from './turn-stats-query.js';
import type { TurnStatsFilter, TurnStatsReady } from './turn-stats-query.js';
import { localStatsThreads, TurnStatsService } from './turn-stats.js';
import type { TurnStatsOptions, TurnStatsThreads } from './turn-stats.js';

/** 這支測試開過的 worker，拿來弄死。 */
const workers = vi.hoisted((): Worker[] => []);
vi.mock('node:worker_threads', async (original) => {
  const real = await original<typeof import('node:worker_threads')>();
  return {
    ...real,
    Worker: class extends real.Worker {
      constructor(...args: ConstructorParameters<typeof real.Worker>) {
        super(...args);
        workers.push(this);
      }
    },
  };
});

const { tempDir } = useTempDirs();
const services: TurnStatsService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
});

const KEY = projectKey(CWD);
const IDLE: TurnStatsThreads = { flush: async () => 0, running: () => [] };

function setup(options: Partial<TurnStatsOptions> = {}, home = tempDir('nx-stats-')) {
  const sessionsDir = join(home, 'sessions', KEY);
  const warnings: string[] = [];
  const service = new TurnStatsService({
    table: {
      file: join(home, 'turn-stats.sqlite'),
      sessionsDir,
      deletedDir: join(home, 'sessions-deleted', KEY),
      deletionsFile: join(home, 'thread-deletions.json'),
      projectKey: KEY,
      cwd: CWD,
      timeZone: 'Asia/Taipei',
      title: { maxWords: 8, maxBytes: 80 },
    },
    timeZone: 'Asia/Taipei',
    threads: IDLE,
    topics: async (): Promise<readonly TurnTopic[]> => [],
    warn: (message) => void warnings.push(message),
    ...options,
  });
  services.push(service);
  const write = (id: string, script: LogScript): void => writeLog(sessionsDir, id, script.events);
  return { service, warnings, write, home, sessionsDir };
}

const one = (question: string): LogScript => {
  const script = new LogScript();
  script.answered(question, '答');
  return script;
};

/** 問到準備好為止。 */
async function ready(
  service: TurnStatsService,
  filter: TurnStatsFilter = {},
): Promise<TurnStatsReady> {
  return vi.waitFor(
    async () => {
      const result = await service.query({ filter, firstConversations: 100 });
      if (result.state !== 'ready') throw new Error(result.state);
      return result;
    },
    { timeout: 20_000, interval: 20 },
  );
}

const questions = (result: TurnStatsReady) => result.rows.map((row) => row.question).sort();

describe('TurnStatsService', () => {
  it('還沒準備好馬上回「整理中」，不帶任何數字；準備好之後查得到，沒通知的寫入下一次就看得到', async () => {
    const { service, write } = setup();
    write('a', one('甲'));
    service.start();
    const first = await service.query({ filter: {} });
    expect(first).toEqual({ state: 'building', done: 0, total: null });
    expect(await service.rows([{ threadId: 'a', turnSeq: 0 }])).toMatchObject({
      state: 'building',
    });
    const result = await ready(service);
    expect(result).toMatchObject({ timeZone: 'Asia/Taipei', unreadable: [], unflushed: 0 });
    expect(questions(result)).toEqual(['甲']);
    write('b', one('乙'));
    expect(questions(await ready(service))).toEqual(['乙', '甲']);
    expect(await service.rows([{ threadId: 'b', turnSeq: 0 }], '乙')).toMatchObject({
      state: 'ready',
      rows: [{ question: '乙', match: { field: 'question', snippet: '乙' } }],
    });
  });

  it('整理的進度看得到幾條', async () => {
    const { service, write } = setup();
    for (let index = 0; index < 300; index += 1) write(`t-${String(index)}`, one('問'));
    service.start();
    const seen = new Set<number | null>();
    await vi.waitFor(
      async () => {
        const result = await service.query({ filter: {} });
        if (result.state === 'building') seen.add(result.total);
        expect(result.state).toBe('ready');
      },
      { timeout: 20_000, interval: 2 },
    );
    expect(seen).toContain(300);
  });

  it('同時來的查詢各自都看得到自己之前寫的', async () => {
    const { service, write } = setup();
    await ready(service);
    const results = await Promise.all(
      Array.from({ length: 6 }, async (_, index) => {
        await sleep(index * 3);
        write(`t-${String(index)}`, one(`第 ${String(index)} 題`));
        return ready(service, { keyword: `第 ${String(index)} 題` });
      }),
    );
    expect(results.map((result) => result.totals.turns)).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it('讀日誌之前在跑、之後就停了的，仍算還沒收尾', async () => {
    let calls = 0;
    const { service, write } = setup({
      threads: { flush: async () => 0, running: () => (calls++ % 2 === 0 ? ['a'] : []) },
    });
    const script = new LogScript();
    script.ask('甲');
    write('a', script);
    expect((await ready(service)).totals.outcomes.open).toBe(1);
  });

  it('有幾條沒寫完就回幾條；asOf 不含之後才問的', async () => {
    const { service, write } = setup({
      threads: { flush: async () => 2, running: () => [] },
      now: () => T0 - 1,
    });
    write('a', one('甲'));
    const result = await ready(service);
    expect(result).toMatchObject({ unflushed: 2, asOf: T0 });
    expect(result.totals.turns).toBe(0);
  });

  it('沒開落盤：說得出是沒開，不是壞了', async () => {
    const service = new TurnStatsService({
      timeZone: 'UTC',
      threads: IDLE,
      topics: async () => [],
      warn: () => {},
    });
    services.push(service);
    service.start();
    expect(await service.query({ filter: {} })).toEqual({
      state: 'unavailable',
      reason: 'no-session-log',
    });
  });

  it('存放處讀不到：回 failed 不回「整理中」，修好之後自己恢復', async () => {
    const { service, warnings, home, write } = setup();
    writeFileSync(join(home, 'sessions'), '這裡是個檔');
    service.start();
    await vi.waitFor(
      async () =>
        expect(await service.query({ filter: {} })).toEqual({
          state: 'unavailable',
          reason: 'failed',
        }),
      { timeout: 20_000, interval: 20 },
    );
    expect(warnings.join('\n')).toContain('整理失敗');
    rmSync(join(home, 'sessions'));
    write('a', one('甲'));
    expect(questions(await ready(service))).toEqual(['甲']);
  });

  it('worker 半路死掉：那次查詢回 failed、記一行，下一次重開之後照樣查得到', async () => {
    const { service, warnings, write } = setup();
    write('a', one('甲'));
    await ready(service);
    const pending = service.query({ filter: {} });
    await workers.at(-1)!.terminate();
    expect(await pending).toEqual({ state: 'unavailable', reason: 'failed' });
    expect(warnings.join('\n')).toContain('worker 停了');
    expect(questions(await ready(service))).toEqual(['甲']);
  });

  it('主題清單讀不到：回 failed，不拿沒換過的標籤充數', async () => {
    let broken = false;
    const { service, warnings } = setup({
      topics: async () => {
        if (broken) throw new Error('清單壞了');
        return [];
      },
    });
    await ready(service);
    broken = true;
    expect(await service.query({ filter: {} })).toEqual({ state: 'unavailable', reason: 'failed' });
    expect(warnings.join('\n')).toContain('清單壞了');
  });

  it('壞掉的對話報在結果裡，伺服器日誌講得出原因', async () => {
    const { service, warnings, write, sessionsDir } = setup();
    write('a', one('甲'));
    write('b', one('乙'));
    const file = sessionPathsIn(sessionsDir, 'a').log;
    const lines = readFileSync(file, 'utf8').split('\n');
    lines[2] = '{壞';
    writeFileSync(file, lines.join('\n'));
    const result = await ready(service);
    expect(result.unreadable).toEqual(['a']);
    expect(questions(result)).toEqual(['乙']);
    expect(warnings.join('\n')).toContain('"a" 讀不了');
  });

  it('關掉之後不再開 worker；表留在磁碟上，權限 0600', async () => {
    const { service, home } = setup();
    await ready(service);
    await service.close();
    await service.close();
    expect(await service.query({ filter: {} })).toEqual({ state: 'unavailable', reason: 'failed' });
    expect(statSync(join(home, 'turn-stats.sqlite')).mode & 0o777).toBe(0o600);
  });

  it.each<[string, TurnStatsFilter]>([
    ['日期格式不對', { from: '2026/12/01' }],
    ['沒有那一天', { to: '2026-02-30' }],
    ['起訖顛倒', { from: '2026-12-02', to: '2026-12-01' }],
    ['關鍵字全是空白', { keyword: '  ' }],
    ['關鍵字太長', { keyword: '字'.repeat(501) }],
    ['關鍵字含 NUL', { keyword: 'a\0b' }],
    ['截止時間不是整數', { askedBefore: 1.5 }],
  ])('條件不對就拋：%s', async (_, filter) => {
    const { service } = setup();
    await expect(service.query({ filter })).rejects.toThrow(TurnStatsQueryError);
  });
});

describe('localStatsThreads', () => {
  const threads = (flushThread: (threadId: string) => Promise<void>) =>
    localStatsThreads({
      liveThreads: () => [{ threadId: 'a' }, { threadId: 'b' }, { threadId: 'c' }],
      flushThread,
      runningThreads: () => ['a'],
    });

  it('全部寫完回 0，不等到時限', async () => {
    const started = performance.now();
    expect(await threads(async () => {}).flush(5_000)).toBe(0);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it('不回應的與寫失敗的都算沒寫完，到時限就回', async () => {
    const flush = threads((threadId) =>
      threadId === 'a'
        ? new Promise(() => {})
        : threadId === 'b'
          ? Promise.reject(new Error('寫不進去'))
          : Promise.resolve(),
    );
    expect(await flush.flush(30)).toBe(2);
    expect(flush.running()).toEqual(['a']);
  });
});
