import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Worker } from 'node:worker_threads';

import type { TurnTopic } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { projectKey, sessionPathsIn } from '../jsonl-session-store.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { turnStatsConfigSchema } from '../settings/turn-stats.js';
import { CWD, LogScript, T0, writeLog } from './turn-stats.fixture.js';
import { TurnStatsQueryError } from './turn-stats-query.js';
import type { TurnStatsFilter, TurnStatsReady } from './turn-stats-query.js';
import { localStatsThreads, TurnStatsService, workerHeapMiB } from './turn-stats.js';
import type { TurnStatsOptions, TurnStatsThreads } from './turn-stats.js';

/** 這支測試開過的 worker，拿來弄死。 */
const workers = vi.hoisted((): Worker[] => []);
/** 這一條測試裡統計表說過的話與 worker 錯誤的 `stack`：等不到準備好時一起印，查詢只說 `failed`。 */
const said = vi.hoisted((): string[] => []);
vi.mock('node:worker_threads', async (original) => {
  const real = await original<typeof import('node:worker_threads')>();
  return {
    ...real,
    Worker: class extends real.Worker {
      constructor(...args: ConstructorParameters<typeof real.Worker>) {
        super(...args);
        workers.push(this);
        this.on('error', (error) => said.push((error as Error).stack ?? String(error)));
      }
    },
  };
});

const { tempDir } = useTempDirs();
const services: TurnStatsService[] = [];
afterEach(async () => {
  said.length = 0;
  await Promise.all(services.splice(0).map((service) => service.close()));
});

/** 等背景的事做完：預設只等 1 秒，慢的機器不夠。 */
const SLOW = { timeout: 20_000, interval: 20 };

/** 執行緒結束了。 */
const gone = (worker: Worker): boolean => worker.threadId === -1;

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
    },
    timeZone: 'Asia/Taipei',
    threads: IDLE,
    topics: async (): Promise<readonly TurnTopic[]> => [],
    warn: (message) => {
      warnings.push(message);
      said.push(message);
    },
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
  return vi.waitFor(async () => {
    const result = await service.query({ filter, firstConversations: 100 });
    if (result.state !== 'ready') {
      throw new Error([JSON.stringify(result), ...new Set(said)].join('\n').slice(0, 4_000));
    }
    return result;
  }, SLOW);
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
    let furthest = 0;
    await vi.waitFor(
      async () => {
        const result = await service.query({ filter: {} });
        if (result.state === 'building') {
          seen.add(result.total);
          furthest = Math.max(furthest, result.done);
        }
        expect(result.state).toBe('ready');
      },
      { timeout: 20_000, interval: 2 },
    );
    expect(seen).toContain(300);
    expect(furthest).toBeGreaterThan(0);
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

  it('同時來的查詢共用對帳：六個一起來只對兩次', async () => {
    const { service } = setup();
    await ready(service);
    const post = vi.spyOn(workers.at(-1)!, 'postMessage');
    await Promise.all(Array.from({ length: 6 }, () => service.query({ filter: {} })));
    const ops = post.mock.calls.map(([message]) => message.request.op);
    expect(ops.filter((op) => op === 'sync')).toHaveLength(2);
    // 沒有關鍵字的沒掃過東西，也沒有東西要丟。
    expect(ops).not.toContain('scan');
    expect(ops).not.toContain('forget');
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

  it('讀日誌的時候才說在跑的，也算還沒收尾', async () => {
    let calls = 0;
    const { service, write } = setup({
      threads: { flush: async () => 0, running: () => (calls++ % 2 === 0 ? [] : ['a']) },
    });
    const script = new LogScript();
    script.ask('甲');
    write('a', script);
    expect((await ready(service)).totals.outcomes.open).toBe(1);
  });

  it('落盤寫出來的，同一次查詢就看得到', async () => {
    let late = (): void => {};
    const made = setup({
      threads: {
        flush: async () => {
          await sleep(30);
          late();
          return 0;
        },
        running: () => [],
      },
    });
    await ready(made.service);
    late = () => made.write('a', one('甲'));
    expect(await made.service.query({ filter: {} })).toMatchObject({ totals: { turns: 1 } });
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
    const before = workers.length;
    service.start();
    expect(await service.query({ filter: {} })).toEqual({
      state: 'unavailable',
      reason: 'no-session-log',
    });
    expect(workers).toHaveLength(before);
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
      SLOW,
    );
    expect(warnings.join('\n')).toContain('整理失敗');
    // 整理失敗的 worker 收掉，不愈積愈多。
    await vi.waitFor(() => expect(workers.slice(0, -1).every(gone)).toBe(true), SLOW);
    rmSync(join(home, 'sessions'));
    write('a', one('甲'));
    expect(questions(await ready(service))).toEqual(['甲']);

    // 好了之後表又不見：是重新整理，從頭數，不沿用之前的失敗或進度。
    const db = new DatabaseSync(join(home, 'turn-stats.sqlite'));
    db.exec('DROP TABLE turn_text');
    db.close();
    const fresh = { state: 'building', done: 0, total: null };
    expect(await service.query({ filter: { keyword: '甲' } })).toEqual(fresh);
    expect(await service.query({ filter: {} })).toEqual(fresh);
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
    // 重開的那一段也說是壞的：一直死的話，不能看起來像還在整理。
    expect(await service.query({ filter: {} })).toEqual({ state: 'unavailable', reason: 'failed' });
    expect(questions(await ready(service))).toEqual(['甲']);
  });

  /** 表建好之後，把一張表的根頁蓋掉，再開一個。 */
  async function damaged() {
    const first = setup();
    first.write('a', one('甲'));
    first.write('b', one('乙'));
    await ready(first.service);
    await first.service.close();
    const file = join(first.home, 'turn-stats.sqlite');
    const db = new DatabaseSync(file);
    const { page } = db
      .prepare("SELECT rootpage AS page FROM sqlite_schema WHERE name = 'turn_text'")
      .get() as { page: number };
    db.close();
    const bytes = readFileSync(file);
    bytes.fill(0xff, (page - 1) * 4096, page * 4096);
    for (const suffix of ['-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
    writeFileSync(file, bytes);
    const again = setup({}, first.home);
    again.service.start();
    // 只要總數的查詢碰不到壞掉的那張表。
    await vi.waitFor(async () => {
      expect((await again.service.query({ filter: {} })).state).toBe('ready');
    }, SLOW);
    return again;
  }

  it('表用到一半壞了：同時來的查詢沒有一個回 0 題，重建時說「整理中」，之後自己好', async () => {
    const { service, warnings } = await damaged();
    const refs = [{ threadId: 'a', turnSeq: 0 }];
    const results = await Promise.all([
      service.query({ filter: {} }),
      service.query({ filter: { keyword: '甲' } }),
      service.query({ filter: { keyword: '甲' } }),
      service.rows(refs),
      service.rows(refs),
    ]);
    expect(results.map((result) => result.state)).toContain('building');
    for (const result of results) {
      if (result.state !== 'ready') continue;
      expect('totals' in result ? result.totals.turns : result.rows.length).toBeGreaterThan(0);
    }
    expect(warnings.join('\n')).toContain('重新整理');
    expect(questions(await ready(service))).toEqual(['乙', '甲']);
  });

  it('清空之後、對帳做完之前：worker 對每一種查詢都回要重新對帳，不回數字', async () => {
    const { service } = await damaged();
    const worker = workers.at(-1)!;
    const replies: { id: number; type: string; rebuilt?: boolean }[] = [];
    worker.on('message', (message) => void replies.push(message));
    const moment = { asOf: Date.now(), running: [], topics: [] };
    const query = { filter: { keyword: '甲' } };
    const send = (id: number, request: object): void => worker.postMessage({ id, request });
    send(1001, { op: 'select', query, moment });
    send(1002, { op: 'select', query: { filter: {} }, moment });
    send(1003, { op: 'scan', scan: 9, query, moment });
    send(1004, { op: 'rows', refs: [], moment });
    send(1005, { op: 'sync' });
    send(1006, { op: 'select', query, moment });
    await vi.waitFor(() => expect(replies.some(({ id }) => id === 1006)).toBe(true), SLOW);
    const seen = replies.filter(({ id }) => id > 1000);
    expect(seen.map(({ id, type, rebuilt }) => [id, type, rebuilt])).toEqual([
      [1001, 'failure', true],
      [1002, 'failure', true],
      [1003, 'failure', true],
      [1004, 'failure', true],
      [1005, 'reply', undefined],
      [1006, 'reply', undefined],
    ]);
    await service.close();
  });

  it('重建期間再來的查詢是「整理中」', async () => {
    const { service } = await damaged();
    const first = await service.query({ filter: { keyword: '甲' } });
    expect(first.state).toBe('building');
    expect((await service.query({ filter: {} })).state).toBe('building');
  });

  it('等落盤的同時就在掃文字：兩件事疊起來，不是一前一後', async () => {
    let flushing: (() => void) | undefined;
    const { service, write } = setup({
      threads: {
        flush: () => new Promise((resolve) => void (flushing = () => resolve(0))),
        running: () => [],
      },
    });
    write('a', one('甲 關鍵'));
    service.start();
    const worker = workers.at(-1)!;
    const post = vi.spyOn(worker, 'postMessage');
    const pending = vi.waitFor(async () => {
      const result = await service.query({ filter: { keyword: '關鍵' } });
      expect(result.state).toBe('ready');
      return result as TurnStatsReady;
    }, SLOW);
    const ops = () => post.mock.calls.map(([message]) => message.request.op);
    await vi.waitFor(() => expect(ops()).toContain('scan'), SLOW);
    expect(ops()).not.toContain('select');
    flushing!();
    expect((await pending).totals.turns).toBe(1);
    // 查的時候要說是哪一次掃的，不然先掃的白掃：數字一樣，只是更慢。
    const sent = post.mock.calls.map(([message]) => message.request);
    const scan = sent.find(({ op }) => op === 'scan')?.scan;
    expect(scan).toBeTypeOf('number');
    expect(sent.find(({ op }) => op === 'select')?.scan).toBe(scan);
    await vi.waitFor(() => expect(ops().at(-1)).toBe('forget'), SLOW);
  });

  it('等落盤的時候 worker 死了：回 failed，不會一直等', async () => {
    let kill = false;
    const { service } = setup({
      threads: {
        flush: async () => {
          if (kill) await workers.at(-1)!.terminate();
          return 0;
        },
        running: () => [],
      },
    });
    await ready(service);
    kill = true;
    expect(await service.query({ filter: {} })).toEqual({ state: 'unavailable', reason: 'failed' });
  });

  it('不是表壞了的錯：那次回 failed，表不清空，下一次照常', async () => {
    const { service, warnings, write } = setup();
    write('a', one('甲'));
    await ready(service);
    const worker = workers.at(-1)!;
    const replies: { id: number; rebuilt?: boolean; value?: unknown }[] = [];
    worker.on('message', (message) => void replies.push(message));
    const broken = service.rows([null as never]);
    expect(await broken).toEqual({ state: 'unavailable', reason: 'failed' });
    // 不經對帳直接問：表還在，不是清空之後又補回來的。
    const moment = { asOf: Date.now(), running: [], topics: [] };
    worker.postMessage({ id: 3000, request: { op: 'select', query: { filter: {} }, moment } });
    await vi.waitFor(
      () =>
        expect(replies.find(({ id }) => id === 3000)?.value).toMatchObject({
          totals: { turns: 1 },
        }),
      SLOW,
    );
    expect(warnings.join('\n')).toContain('查詢失敗');
    expect(replies.find((reply) => reply.rebuilt !== undefined)?.rebuilt).toBe(false);
    expect(await service.rows([{ threadId: 'a', turnSeq: 0 }])).toMatchObject({
      state: 'ready',
      rows: [{ question: '甲' }],
    });
  });

  it('SQL 自己的錯（條件太多）不是表壞了：回 failed，表不清空', async () => {
    const { service, warnings, write } = setup();
    write('a', one('甲'));
    await ready(service);
    const scope = Array.from({ length: 5_000 }, (_, index) => ({
      kind: 'account' as const,
      userId: `u${String(index)}`,
    }));
    expect(await service.query({ filter: {}, scope })).toEqual({
      state: 'unavailable',
      reason: 'failed',
    });
    expect(warnings.join('\n')).not.toContain('重新整理');
    expect(await service.query({ filter: {} })).toMatchObject({
      state: 'ready',
      totals: { turns: 1 },
    });
  });

  it('worker 記得先掃過的，丟掉就沒了', async () => {
    const { service, home, write } = setup();
    write('a', one('甲'));
    await ready(service);
    const worker = workers.at(-1)!;
    const turns: number[] = [];
    const moment = { asOf: Date.now(), running: [], topics: [] };
    const query = { filter: { keyword: '甲' } };
    let id = 2000;
    const send = async (request: object): Promise<void> => {
      id += 1;
      const mine = id;
      const answered = new Promise<void>((resolve) => {
        worker.on('message', (message) => {
          if (message.id !== mine) return;
          if (message.value?.totals !== undefined) turns.push(message.value.totals.turns);
          resolve();
        });
      });
      worker.postMessage({ id: mine, request });
      await answered;
    };
    await send({ op: 'scan', scan: 7, query, moment });
    const db = new DatabaseSync(join(home, 'turn-stats.sqlite'));
    db.exec("UPDATE turn_text SET question = '換掉了'");
    db.close();
    await send({ op: 'select', scan: 7, query, moment });
    await send({ op: 'forget', scan: 7 });
    await send({ op: 'select', scan: 7, query, moment });
    expect(turns).toEqual([1, 0]);
  });

  it('整理或查詢到一半關掉：不當成出錯，什麼都不記', async () => {
    const building = setup();
    building.write('a', one('甲'));
    building.service.start();
    await building.service.close();
    const querying = setup();
    await ready(querying.service);
    const pending = querying.service.query({ filter: {} });
    await querying.service.close();
    expect(await pending).toEqual({ state: 'unavailable', reason: 'failed' });
    await sleep(20);
    expect([...building.warnings, ...querying.warnings]).toEqual([]);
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
    await ready(service);
    await ready(service);
    expect(warnings).toEqual([expect.stringContaining('"a" 讀不了')]);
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

describe('條件照單全收', () => {
  it.each<[string, TurnStatsFilter]>([
    ['只有開始', { from: '2026-12-29' }],
    ['只有結束', { to: '2026-12-29' }],
    ['同一天', { from: '2026-12-29', to: '2026-12-29' }],
    ['截止時間', { askedBefore: T0 + 1 }],
    ['剛好 500 個字的關鍵字', { keyword: '字'.repeat(500) }],
  ])('%s', async (_, filter) => {
    const { service, write } = setup();
    write('a', one('字'.repeat(500)));
    expect((await ready(service, filter)).totals.turns).toBe(1);
  });

  it('有關鍵字時，其他條件照樣算', async () => {
    const { service, write } = setup();
    write('a', one('字'));
    expect((await ready(service, { keyword: '字' })).totals.turns).toBe(1);
    expect((await ready(service, { keyword: '字', outcomes: ['failed'] })).totals.turns).toBe(0);
  });

  it('第一批的對話數要是 0 以上的整數', async () => {
    const { service } = setup();
    for (const firstConversations of [-1, 1.5]) {
      await expect(service.query({ filter: {}, firstConversations })).rejects.toThrow(
        TurnStatsQueryError,
      );
    }
    await expect(service.query({ filter: {}, firstConversations: 0 })).resolves.toBeDefined();
  });
});

it.each([
  ['沒有上限，看整台機器', 0, 2048, 512],
  ['容器的上限比較小', 1600, 8192, 400],
  ['上限大過整台機器（沒設時有的核心這樣報）', 1e12, 2048, 512],
  ['至少 256', 512, 8192, 256],
  ['最多 1024', 0, 65_536, 1024],
  ['除不盡就取整數', 0, 2050, 513],
])('worker 的 heap 上限：%s', (_, limit, total, expected) => {
  expect(workerHeapMiB(limit * 1024 * 1024, total * 1024 * 1024)).toBe(expected);
});

it('worker 真的帶著那個 heap 上限起來', async () => {
  const { service } = setup();
  await ready(service);
  expect(workers.at(-1)!.resourceLimits?.maxOldGenerationSizeMb).toBe(workerHeapMiB());
});

describe('turn-stats 那一列的設定', () => {
  it('不寫就是 Asia/Taipei；認不得的時區與多寫的欄位不收，說得出要什麼', () => {
    expect(turnStatsConfigSchema.parse({})).toEqual({ timeZone: 'Asia/Taipei' });
    expect(turnStatsConfigSchema.parse({ timeZone: 'UTC' })).toEqual({ timeZone: 'UTC' });
    expect(() => turnStatsConfigSchema.parse({ timeZone: 'Asia/Taipe' })).toThrow(
      'timeZone 要是 IANA 時區名稱',
    );
    expect(() => turnStatsConfigSchema.parse({ zone: 'UTC' })).toThrow();
  });
});

describe('localStatsThreads', () => {
  const threads = (flushThread: (threadId: string) => Promise<void>) =>
    localStatsThreads({
      liveThreads: () => [{ threadId: 'a' }, { threadId: 'b' }, { threadId: 'c' }],
      flushThread,
      runningThreads: () => ['a'],
    });

  it('全部寫完回 0，不等到時限，也不留著計時器', async () => {
    const timers = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout');
    const before = timers().length;
    const started = performance.now();
    expect(await threads(async () => {}).flush(5_000)).toBe(0);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(timers()).toHaveLength(before);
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
