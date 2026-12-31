import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { join } from 'node:path';
import * as sqlite from 'node:sqlite';

import {
  SessionCorruptionError,
  SessionFormatUnsupportedError,
  SessionLogTooLargeError,
} from '@nexus/core/session-files';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  legacyTwoFilePathsIn,
  openJsonlSessionStore,
  projectKey,
  sessionPathsIn,
} from '../jsonl-session-store.js';
import { createSessionLogBudget } from '../session-log-budget.js';
import { touchLater, useTempDirs } from '../temp-dirs.testkit.js';
import { THREAD_DELETIONS_FILE, ThreadDeletions } from '../thread-deletion.js';
import { labelableTurns } from '../turn-labels/turn-label-llm.js';
import { needsLabel } from '../turn-labels/turn-label-events.js';
import { extendLog, forkOf, seededRandom } from './random-logs.fixture.js';
import { CWD, LogScript, rowsFromLog, rowsInTable, T0, writeLog } from './turn-stats.fixture.js';
import type { HeaderFields } from './turn-stats.fixture.js';
import { TurnTable, TurnTableCorruptError } from './turn-table.js';
import type { QueryMoment, TurnTableOptions } from './turn-table.js';
import type { TurnStatsFilter, TurnStatsQuery } from './turn-stats-query.js';

/** 對帳每讀一次刪除紀錄之前叫一次，`count` 是第幾次。 */
const beforeDeletionsRead = vi.hoisted(() => ({
  run: undefined as ((count: number) => Promise<void>) | undefined,
  count: 0,
}));
vi.mock('../thread-deletion.js', async (original) => {
  const real = await original<typeof import('../thread-deletion.js')>();
  return {
    ...real,
    readThreadDeletionState: async (path: string) => {
      beforeDeletionsRead.count += 1;
      await beforeDeletionsRead.run?.(beforeDeletionsRead.count);
      return real.readThreadDeletionState(path);
    },
  };
});

const { tempDir } = useTempDirs();
const tables: TurnTable[] = [];
afterEach(() => {
  for (const table of tables.splice(0)) table.close();
  beforeDeletionsRead.run = undefined;
  beforeDeletionsRead.count = 0;
});

const KEY = projectKey(CWD);
const LATER = T0 + 10 * 365 * 86_400_000;

/** 一個 harness home：會話、已刪除存放區、刪除紀錄與統計表。 */
class Home {
  readonly root = tempDir('nx-turn-stats-');
  readonly sessionsRoot = join(this.root, 'sessions');
  readonly sessionsDir = join(this.sessionsRoot, KEY);
  readonly deletedRoot = join(this.root, 'sessions-deleted');
  readonly file = join(this.root, 'turn-stats.sqlite');
  readonly warnings: string[] = [];
  /** 讀過本文的對話，照先後。 */
  readonly read: string[] = [];
  /** 找到檔、還沒讀本文的那一刻。 */
  beforeRead: (id: string) => void = () => {};
  readonly deletions = new ThreadDeletions({
    home: this.root,
    sessionsRoot: this.sessionsRoot,
    deletedRoot: this.deletedRoot,
    graceMs: 86_400_000,
    now: () => T0,
  });

  open(override: Partial<TurnTableOptions> = {}): TurnTable {
    const budget = createSessionLogBudget(Number.POSITIVE_INFINITY);
    const table = new TurnTable(sqlite, {
      file: this.file,
      sessionsDir: this.sessionsDir,
      deletedDir: join(this.deletedRoot, KEY),
      deletionsFile: join(this.root, THREAD_DELETIONS_FILE),
      projectKey: KEY,
      cwd: CWD,
      timeZone: 'Asia/Taipei',
      title: { maxWords: 8, maxBytes: 80 },
      logBudget: {
        limitBytes: Number.POSITIVE_INFINITY,
        knownLimitBytes: undefined,
        holdForSession: (id, bytes) => budget.holdForSession(id, bytes),
        reserveForRead: (id, bytes) => {
          this.read.push(id);
          this.beforeRead(id);
          return budget.reserveForRead(id, bytes);
        },
      },
      warn: (message) => void this.warnings.push(message),
      ...override,
    });
    tables.push(table);
    return table;
  }

  write(id: string, script: LogScript, header: HeaderFields = {}): void {
    writeLog(this.sessionsDir, id, script.events, header);
  }

  log(id: string): string {
    return sessionPathsIn(this.sessionsDir, id).log;
  }

  delete(threadId: string): Promise<unknown> {
    return this.deletions.delete({ threadId, projectKey: KEY, actor: { kind: 'owner' } });
  }

  restore(threadId: string): Promise<void> {
    return this.deletions.restore({ threadId, projectKey: KEY, actor: { kind: 'owner' } });
  }
}

const moment = (over: Partial<QueryMoment> = {}): QueryMoment => ({
  asOf: LATER,
  running: [],
  topics: [],
  ...over,
});

function select(
  table: TurnTable,
  filter: TurnStatsFilter = {},
  over: Partial<QueryMoment> = {},
  query: Partial<TurnStatsQuery> = {},
) {
  return table.select({ filter, firstConversations: 1000, ...query }, moment(over));
}

const asked = (table: TurnTable, filter?: TurnStatsFilter, over?: Partial<QueryMoment>) =>
  select(table, filter, over).rows.map((row) => row.question);

function replaceLine(file: string, index: number, line: string): void {
  const lines = readFileSync(file, 'utf8').split('\n');
  lines[index] = line;
  writeFileSync(file, lines.join('\n'));
}

const one = (question: string, answer = '答'): LogScript => {
  const script = new LogScript();
  script.answered(question, answer);
  return script;
};

describe('表裡每一列跟直接讀日誌的計算相同', () => {
  it('隨機的對話，中途一直增加、分叉、刪除、復原；重開與刪掉重建也相同', async () => {
    const home = new Home();
    const random = seededRandom(3951);
    const scripts = new Map<string, LogScript>();
    const deleted = new Set<string>();
    let table = home.open();

    const check = async (): Promise<number> => {
      expect(await table.sync()).toEqual([]);
      const expected = Object.fromEntries(
        [...scripts.keys()].sort().flatMap((id) => {
          const dir = deleted.has(id) ? join(home.deletedRoot, KEY) : home.sessionsDir;
          const rows = rowsFromLog(sessionPathsIn(dir, id).log);
          return rows.length === 0 ? [] : [[id, rows]];
        }),
      );
      expect(rowsInTable(home.file)).toEqual(expected);
      const marked = new Set(
        select(table)
          .rows.filter((row) => row.deleted)
          .map((row) => row.threadId),
      );
      expect([...marked].sort()).toEqual([...deleted].filter((id) => id in expected).sort());
      return Object.values(expected).flat().length;
    };

    for (let round = 0; round < 12; round += 1) {
      for (let index = 0; index < 15; index += 1) {
        const id = `t-${String(round)}-${String(index)}`;
        const script = new LogScript([], T0, id);
        const open = (['running', 'waiting', undefined, undefined] as const)[index % 4];
        extendLog(script, random, 1 + Math.floor(random() * 6), open);
        scripts.set(id, script);
        home.write(id, script);
      }
      for (const [id, script] of [...scripts]) {
        if (deleted.has(id)) continue;
        const roll = random();
        if (roll < 0.1) {
          const fork = forkOf(script.events, random, `${id}-f${String(round)}`);
          if (fork === undefined) continue;
          extendLog(fork, random, 2);
          const child = `${id}-f${String(round)}`;
          scripts.set(child, fork);
          home.write(child, fork, { parentSession: id, isSeeded: true });
        } else if (roll < 0.25) {
          extendLog(script, random, 1);
          home.write(id, script);
          touchLater(home.log(id), round + 1);
        } else if (roll < 0.32) {
          await home.delete(id);
          deleted.add(id);
        }
      }
      for (const id of [...deleted]) {
        if (random() < 0.3) {
          await home.restore(id);
          deleted.delete(id);
        }
      }
      await check();
    }
    const total = await check();
    expect(total).toBeGreaterThan(500);
    expect(deleted.size).toBeGreaterThan(3);

    table.close();
    tables.splice(0);
    home.read.length = 0;
    table = home.open();
    expect(await check()).toBe(total);
    expect(home.read).toEqual([]);

    table.close();
    tables.splice(0);
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${home.file}${suffix}`, { force: true });
    table = home.open();
    expect(await check()).toBe(total);
    expect(new Set(home.read).size).toBe(scripts.size);
  }, 60_000);
});

describe('對帳', () => {
  it('沒變的不重讀，變了的才讀；沒有任何通知的寫入下一次就看得到', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    home.write('b', one('乙'));
    const table = home.open();
    await table.sync();
    expect(home.read.sort()).toEqual(['a', 'b']);
    home.read.length = 0;
    await table.sync();
    expect(home.read).toEqual([]);

    const before = one('甲').events;
    const more = new LogScript(before);
    more.answered('又一題', '答');
    const added = more.events.slice(before.length);
    appendFileSync(home.log('a'), added.map((event) => `${JSON.stringify(event)}\n`).join(''));
    await table.sync();
    expect(home.read).toEqual(['a']);
    expect(asked(table).sort()).toEqual(['乙', '又一題', '甲'].sort());
  });

  it('子代理的會話與別的工作目錄的不算', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    home.write('a/run-1', one('子代理'), { parentSession: 'a', origin: 'subagent' });
    home.write('elsewhere', one('別處'), { cwd: '/other' });
    const table = home.open();
    expect(await table.sync()).toEqual([]);
    expect(asked(table)).toEqual(['甲']);
  });

  it('從兩題的對話分叉再問一題，總共三列；分叉再分叉也不重複', async () => {
    const home = new Home();
    const root = one('一');
    root.answered('二', '答');
    home.write('root', root);
    const table = home.open();
    const random = seededRandom(1);
    const child = forkOf(root.events, random, 'c')!;
    child.answered('三', '答');
    home.write('child', child, { parentSession: 'root', isSeeded: true });
    await table.sync();
    expect(asked(table).sort()).toEqual(['一', '三', '二']);
    const grandchild = forkOf(child.events, random, 'g')!;
    grandchild.answered('四', '答');
    home.write('grandchild', grandchild, { parentSession: 'child', isSeeded: true });
    await table.sync();
    expect(asked(table).sort()).toEqual(['一', '三', '二', '四']);
  });

  it('header 弄壞：列留著，說得出是哪一條；修好就不再報', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    home.write('b', one('乙'));
    const table = home.open();
    await table.sync();
    const good = readFileSync(home.log('a'), 'utf8');
    writeFileSync(home.log('a'), `壞掉${good}`);
    expect(await table.sync()).toEqual(['a']);
    expect(asked(table).sort()).toEqual(['乙', '甲']);
    writeFileSync(home.log('a'), good);
    expect(await table.sync()).toEqual([]);
  });

  it.each<[string, (log: string) => void]>([
    ['清成 0 位元組', (log) => truncateSync(log, 0)],
    ['第一行寫到一半', (log) => truncateSync(log, 40)],
    ['整檔變成 NUL', (log) => writeFileSync(log, Buffer.alloc(statSync(log).size))],
    ['不見了、會話目錄還在', (log) => rmSync(log)],
  ])('日誌%s：會話目錄還在就不算不在，列留著、報對話代號', async (_, damage) => {
    const home = new Home();
    home.write('a b', one('甲'));
    home.write('b', one('乙'));
    const table = home.open();
    await table.sync();
    damage(home.log('a b'));
    expect(await table.sync()).toEqual(['a b']);
    expect(await table.sync()).toEqual(['a b']);
    expect(asked(table).sort()).toEqual(['乙', '甲']);
  });

  it('會話目錄不見、墓碑還在：列留著，報的是對話代號不是檔名', async () => {
    const home = new Home();
    home.write('a b', one('甲'));
    const table = home.open();
    await table.sync();
    const [header] = readFileSync(home.log('a b'), 'utf8').split('\n');
    writeFileSync(legacyTwoFilePathsIn(home.sessionsDir, 'a b').header, `${header!}\n`);
    expect(await table.sync()).toEqual([]);
    rmSync(sessionPathsIn(home.sessionsDir, 'a b').sessionDirectory, { recursive: true });
    expect(await table.sync()).toEqual(['a b']);
    expect(asked(table)).toEqual(['甲']);
  });

  it.each<[string, (log: string) => void]>([
    ['列得出來、本文壞了', (log) => replaceLine(log, 2, '{壞')],
    ['header 壞了', (log) => replaceLine(log, 0, '{壞')],
    ['空的', (log) => truncateSync(log, 0)],
  ])('讀不了的對話（%s）被刪除、再復原：標記跟著改', async (_, damage) => {
    const home = new Home();
    home.write('a', one('甲'));
    const table = home.open();
    await table.sync();
    damage(home.log('a'));
    const deleted = async (): Promise<unknown> => {
      expect(await table.sync()).toEqual(['a']);
      return select(table).rows.map((row) => row.deleted);
    };
    expect(await deleted()).toEqual([false]);
    const live = sessionPathsIn(home.sessionsDir, 'a').sessionDirectory;
    const away = sessionPathsIn(join(home.deletedRoot, KEY), 'a').sessionDirectory;
    mkdirSync(join(home.deletedRoot, KEY), { recursive: true });
    renameSync(live, away);
    expect(await deleted()).toEqual([true]);
    renameSync(away, live);
    expect(await deleted()).toEqual([false]);
  });

  it('同一毫秒的對話照代號排；兩邊都有同一條時算還在的那一份', async () => {
    const home = new Home();
    const table = home.open();
    writeLog(join(home.deletedRoot, KEY), 'a', one('存放區的舊副本').events);
    // 一條一條進表，進表的先後跟代號的先後不同。
    for (const id of ['c', 'a', 'b']) {
      home.write(id, one(id));
      await table.sync();
    }
    expect(select(table).conversations.map(({ threadId }) => threadId)).toEqual(['a', 'b', 'c']);
    expect(select(table).rows.map(({ question, deleted }) => [question, deleted])).toEqual([
      ['a', false],
      ['b', false],
      ['c', false],
    ]);
  });

  it('別的專案的刪除紀錄不影響這一格：正在搬的照讀，點名的不在了照刪', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    home.write('b', one('乙'));
    const table = home.open();
    await table.sync();
    const actor = { kind: 'owner' };
    const elsewhere = { projectKey: 'elsewhere', items: [], opId: 'x' };
    writeFileSync(
      join(home.root, THREAD_DELETIONS_FILE),
      JSON.stringify({
        version: 1,
        intent: { ...elsewhere, kind: 'delete', threadId: 'a', actor, at: 1, stage: 'moving' },
        deleted: [{ ...elsewhere, threadId: 'b', deletedAt: 1, deletedBy: actor }],
      }),
    );
    home.write('a', one('甲改'));
    rmSync(sessionPathsIn(home.sessionsDir, 'b').sessionDirectory, { recursive: true });
    expect(await table.sync()).toEqual([]);
    expect(asked(table)).toEqual(['甲改']);
  });

  it('從沒讀過就壞的：報會話目錄名，子代理的不報', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    home.write('b', one('乙'));
    home.write('b/run', one('子'), { parentSession: 'b', origin: 'subagent' });
    writeFileSync(home.log('a'), '不是 JSON\n');
    writeFileSync(home.log('b/run'), '不是 JSON\n');
    const table = home.open();
    expect(await table.sync()).toEqual(['a']);
    expect(asked(table)).toEqual(['乙']);
  });

  it('本文第一行就壞掉也算讀不了', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    replaceLine(home.log('a'), 1, '{壞');
    expect(await home.open().sync()).toEqual(['a']);
  });

  it('本文中間壞掉：留著上一次的列並報出來，同一個版本不一直重讀；最後一行沒寫完不算壞', async () => {
    const home = new Home();
    const script = one('甲');
    script.answered('乙', '答');
    home.write('a', script);
    const table = home.open();
    await table.sync();
    const lines = readFileSync(home.log('a'), 'utf8').split('\n');
    const broken = [...lines];
    broken[2] = '{壞';
    writeFileSync(home.log('a'), broken.join('\n'));
    home.read.length = 0;
    expect(await table.sync()).toEqual(['a']);
    expect(await table.sync()).toEqual(['a']);
    expect(home.read).toEqual(['a']);
    expect(asked(table).sort()).toEqual(['乙', '甲']);

    writeFileSync(home.log('a'), `${lines.join('\n')}{"type":"turn/sta`);
    expect(await table.sync()).toEqual([]);
    expect(asked(table).sort()).toEqual(['乙', '甲']);
  });

  it('`data` 形狀不對的事件算讀不了，不拖垮別條', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const bad = new LogScript();
    bad.answered('乙', '答');
    (bad.events.find((event) => event.type === 'assistant/message') as { data: unknown }).data = {};
    home.write('b', bad);
    const table = home.open();
    expect(await table.sync()).toEqual(['b']);
    expect(asked(table)).toEqual(['甲']);
  });

  it('刪除：還在、標著已刪除；復原後標記消失，兩次都不重讀', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const table = home.open();
    await table.sync();
    home.read.length = 0;
    await home.delete('a');
    expect(await table.sync()).toEqual([]);
    expect(select(table).rows).toMatchObject([{ question: '甲', deleted: true }]);
    await home.restore('a');
    expect(await table.sync()).toEqual([]);
    expect(select(table).rows).toMatchObject([{ question: '甲', deleted: false }]);
    expect(home.read).toEqual([]);
  });

  it('存放區改到空的路徑：列還在，報讀不了；連刪除紀錄也不見了一樣留著', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    home.write('b', one('乙'));
    await home.delete('a');
    const first = home.open();
    await first.sync();
    const moved = home.open({ deletedDir: join(home.root, 'nowhere', KEY) });
    expect(await moved.sync()).toEqual(['a']);
    expect(asked(moved).sort()).toEqual(['乙', '甲']);
    rmSync(join(home.root, THREAD_DELETIONS_FILE));
    expect(await moved.sync()).toEqual(['a']);
    expect(asked(moved).sort()).toEqual(['乙', '甲']);
  });

  it('正在搬的不讀也不刪，報讀不了', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const table = home.open();
    await table.sync();
    const state = {
      version: 1,
      deleted: [],
      intent: {
        opId: 'x',
        kind: 'delete',
        threadId: 'a',
        projectKey: KEY,
        actor: { kind: 'owner' },
        at: 1,
        stage: 'moving',
        items: ['a'],
      },
    };
    writeFileSync(join(home.root, THREAD_DELETIONS_FILE), JSON.stringify(state));
    // 還沒搬走、內容又變了：看得到也不讀。
    home.write('a', one('搬到一半的樣子'));
    home.read.length = 0;
    expect(await table.sync()).toEqual(['a']);
    expect(home.read).toEqual([]);
    expect(asked(table)).toEqual(['甲']);
    renameSync(sessionPathsIn(home.sessionsDir, 'a').sessionDirectory, join(home.root, 'moving'));
    expect(await table.sync()).toEqual(['a']);
    expect(asked(table)).toEqual(['甲']);
  });

  it('刪除紀錄讀不懂：找不到的先留著', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    home.write('b', one('乙'));
    const table = home.open();
    await table.sync();
    writeFileSync(join(home.root, THREAD_DELETIONS_FILE), '壞');
    rmSync(sessionPathsIn(home.sessionsDir, 'a').sessionDirectory, { recursive: true });
    expect(await table.sync()).toEqual(['a']);
    expect(asked(table).sort()).toEqual(['乙', '甲']);
  });

  it('列完才刪掉的：發現刪除紀錄變了就重列，這一次就標成已刪除', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const table = home.open();
    await table.sync();
    beforeDeletionsRead.count = 0;
    beforeDeletionsRead.run = async (count) => {
      if (count === 2) await home.delete('a');
    };
    expect(await table.sync()).toEqual([]);
    expect(select(table).rows).toMatchObject([{ question: '甲', deleted: true }]);
  });

  it('列完、讀本文之前被搬走的：重列一次就在新的地方讀到', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const table = home.open();
    const from = sessionPathsIn(home.sessionsDir, 'a').sessionDirectory;
    home.beforeRead = () => {
      if (!existsSync(from)) return;
      mkdirSync(join(home.deletedRoot, KEY), { recursive: true });
      renameSync(from, sessionPathsIn(join(home.deletedRoot, KEY), 'a').sessionDirectory);
    };
    expect(await table.sync()).toEqual([]);
    expect(select(table).rows).toMatchObject([{ question: '甲', deleted: true }]);
  });

  it('正在搬、從沒讀過的：墓碑還在舊路徑也只報那一條，不多報一個檔名', async () => {
    const home = new Home();
    const items = ['a b'];
    const intent = {
      opId: 'x',
      kind: 'delete',
      threadId: 'a b',
      projectKey: KEY,
      actor: { kind: 'owner' },
      at: 1,
      stage: 'moving',
      items,
    };
    writeFileSync(
      join(home.root, THREAD_DELETIONS_FILE),
      JSON.stringify({ version: 1, deleted: [], intent }),
    );
    writeLog(join(home.deletedRoot, KEY), 'a b', one('甲').events);
    const moved = sessionPathsIn(join(home.deletedRoot, KEY), 'a b').log;
    const [header] = readFileSync(moved, 'utf8').split('\n');
    mkdirSync(home.sessionsDir, { recursive: true });
    writeFileSync(legacyTwoFilePathsIn(home.sessionsDir, 'a b').header, `${header!}\n`);
    expect(await home.open().sync()).toEqual(['a b']);
  });

  it('改過的對話，舊的標籤不留給重用同一個列號的新題目', async () => {
    const home = new Home();
    const labeled = new LogScript();
    labeled.label(labeled.answered('甲', '答'), ['policy', 'data']);
    home.write('a', labeled);
    const table = home.open();
    await table.sync();
    home.write('a', one('甲改'));
    touchLater(home.log('a'), 1);
    await table.sync();
    expect(asked(table)).toEqual(['甲改']);
    expect(asked(table, { topics: ['policy', 'data'] })).toEqual([]);
  });

  it('搬到一半留下的副本不另外報', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const { sessionDirectory } = sessionPathsIn(home.sessionsDir, 'a');
    mkdirSync(join(home.deletedRoot, KEY), { recursive: true });
    cpSync(sessionDirectory, join(home.deletedRoot, KEY, 'a.partial'), { recursive: true });
    expect(await home.open().sync()).toEqual([]);
  });

  it('太大、額度放不下的算讀不了', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    home.write('b', one('乙', '長'.repeat(5_000)));
    const table = home.open({ logBudget: createSessionLogBudget(4_000) });
    expect(await table.sync()).toEqual(['b']);
    expect(asked(table)).toEqual(['甲']);
  });

  it('刪除之後過了寬限期、真的清掉的：列跟著刪', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    home.write('b', one('乙'));
    const table = home.open();
    await home.delete('a');
    await table.sync();
    expect(asked(table)).toHaveLength(2);
    rmSync(join(home.root, THREAD_DELETIONS_FILE));
    rmSync(sessionPathsIn(join(home.deletedRoot, KEY), 'a').sessionDirectory, { recursive: true });
    expect(await table.sync()).toEqual([]);
    expect(asked(table)).toEqual(['乙']);
  });

  it('剛刪掉、存放區又換到另一個在的路徑：紀錄還點名它，列留著', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const table = home.open();
    await table.sync();
    await home.delete('a');
    const elsewhere = join(home.root, 'elsewhere', KEY);
    mkdirSync(elsewhere, { recursive: true });
    table.close();
    tables.splice(0);
    const moved = home.open({ deletedDir: elsewhere });
    expect(await moved.sync()).toEqual(['a']);
    expect(asked(moved)).toEqual(['甲']);
  });

  it('已刪除存放區裡、從沒讀過就壞的也報；報的照名字排', async () => {
    const home = new Home();
    for (const id of ['z', 'm', 'a']) home.write(id, one(id));
    replaceLine(home.log('z'), 0, '壞');
    replaceLine(home.log('a'), 2, '壞');
    mkdirSync(join(home.deletedRoot, KEY), { recursive: true });
    writeLog(join(home.deletedRoot, KEY), 'k', one('存放區').events);
    writeFileSync(sessionPathsIn(join(home.deletedRoot, KEY), 'k').log, '壞\n');
    expect(await home.open().sync()).toEqual(['a', 'k', 'z']);
  });

  it('刪除紀錄一直在變也停得下來；沒變就只列一次', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const table = home.open();
    beforeDeletionsRead.count = 0;
    await table.sync();
    expect(beforeDeletionsRead.count).toBe(2);
    const deleted = { projectKey: 'elsewhere', items: [], opId: 'x', deletedAt: 1 };
    beforeDeletionsRead.run = async (count) => {
      const record = { ...deleted, threadId: String(count), deletedBy: { kind: 'owner' } };
      writeFileSync(
        join(home.root, THREAD_DELETIONS_FILE),
        JSON.stringify({ version: 1, intent: null, deleted: [record] }),
      );
    };
    beforeDeletionsRead.count = 0;
    expect(await table.sync()).toEqual([]);
    expect(beforeDeletionsRead.count).toBe(3);
  });

  it.each<[string, Error]>([
    ['壞檔', new SessionCorruptionError('a', '壞')],
    ['格式太新', new SessionFormatUnsupportedError('a', 99)],
    ['太大', new SessionLogTooLargeError('a', 'too-large', 2, 1, 0)],
  ])('讀的時候說%s：只有這一條讀不了，原因記一次', async (_, error) => {
    const home = new Home();
    home.write('a', one('甲'));
    home.write('b', one('乙'));
    home.beforeRead = (id) => {
      if (id === 'a') throw error;
    };
    const table = home.open();
    expect(await table.sync()).toEqual(['a']);
    expect(await table.sync()).toEqual(['a']);
    expect(asked(table)).toEqual(['乙']);
    expect(home.warnings).toEqual([expect.stringContaining('"a" 讀不了')]);
    expect(home.warnings[0]).toContain(error.message);
  });

  it('讀不到磁碟這類的錯：整次對帳失敗，不當成那一條壞了', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    home.beforeRead = () => {
      throw new Error('EIO');
    };
    const table = home.open();
    await expect(table.sync()).rejects.toThrow('EIO');
    home.beforeRead = () => {};
    expect(await table.sync()).toEqual([]);
    expect(asked(table)).toEqual(['甲']);
  });

  it('確定不在了才刪列；會話目錄整個不在時一條都不刪', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    home.write('b', one('乙'));
    const table = home.open();
    await table.sync();
    rmSync(sessionPathsIn(home.sessionsDir, 'a').sessionDirectory, { recursive: true });
    expect(await table.sync()).toEqual([]);
    expect(asked(table)).toEqual(['乙']);
    renameSync(home.sessionsDir, join(home.root, 'unmounted'));
    expect(await table.sync()).toEqual(['b']);
    expect(asked(table)).toEqual(['乙']);
  });

  it('進度從零數到全部', async () => {
    const home = new Home();
    for (const id of ['a', 'b', 'c']) home.write(id, one(id));
    const seen: [number, number][] = [];
    await home.open().sync((done, total) => void seen.push([done, total]));
    expect(seen).toEqual([
      [0, 3],
      [1, 3],
      [2, 3],
      [3, 3],
    ]);
  });
});

describe('表的檔', () => {
  it('主檔與附屬檔都是 0600，既有的檔權限太寬也收回來', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    await home.open().sync();
    tables.splice(0).forEach((table) => table.close());
    chmodSync(home.file, 0o644);
    const table = home.open();
    home.write('b', one('乙'));
    await table.sync();
    for (const suffix of ['', '-wal', '-shm']) {
      expect(statSync(`${home.file}${suffix}`).mode & 0o777, suffix).toBe(0o600);
    }
  });

  it.each([
    ['不是資料庫', (home: Home) => writeFileSync(home.file, '不是資料庫'.repeat(200))],
    [
      '版本不對',
      (home: Home) => {
        const db = new sqlite.DatabaseSync(home.file);
        db.exec('PRAGMA user_version = 9999');
        db.close();
      },
    ],
    ...['source', 'turns'].map((name) => [
      `版本對、${name} 表不見了`,
      (home: Home) => {
        const db = new sqlite.DatabaseSync(home.file);
        db.exec(`DROP TABLE ${name}`);
        db.close();
      },
    ]),
  ] as [string, (home: Home) => void][])('%s：刪掉重建', async (_, damage) => {
    const home = new Home();
    home.write('a', one('甲'));
    const first = home.open();
    await first.sync();
    first.close();
    tables.splice(0);
    home.read.length = 0;
    damage(home);
    const table = home.open();
    await table.sync();
    try {
      expect(asked(table)).toEqual(['甲']);
    } catch (error) {
      // 開檔看不出來、用到才知道的：照 worker 的做法清空重來。
      expect(error).toBeInstanceOf(TurnTableCorruptError);
      table.reset();
      await table.sync();
    }
    expect(home.read).toEqual(['a']);
    expect(asked(table)).toEqual(['甲']);
  });

  it('開檔時別的連線短暫在讀：等它放開，建表成功', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    // 建表是同步的、佔著這條執行緒，鎖要由另一條執行緒拿著、自己放開。
    const reader = new Worker(
      `const { workerData, parentPort } = require('node:worker_threads');
      const db = new (require('node:sqlite').DatabaseSync)(workerData);
      db.exec('BEGIN; SELECT * FROM sqlite_schema');
      parentPort.postMessage('locked');
      setTimeout(() => db.close(), 500);`,
      { eval: true, workerData: home.file },
    );
    const exited = once(reader, 'exit');
    await once(reader, 'message');
    const table = home.open();
    await table.sync();
    expect(asked(table)).toEqual(['甲']);
    await exited;
  });

  it('開檔時別人一直在讀：等到上限就拋，拋的不是「壞了」', () => {
    const home = new Home();
    const other = new sqlite.DatabaseSync(home.file);
    other.exec('BEGIN; SELECT * FROM sqlite_schema');
    let failure: unknown;
    try {
      home.open();
    } catch (error) {
      failure = error;
    }
    other.close();
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(TurnTableCorruptError);
  }, 20_000);

  it('別人鎖著表檔：拋的不是「壞了」，表原封不動，放開之後接著用', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const table = home.open();
    await table.sync();
    const other = new sqlite.DatabaseSync(home.file);
    other.exec('BEGIN IMMEDIATE');
    home.write('b', one('乙'));
    const failure = await table.sync().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(TurnTableCorruptError);
    other.exec('ROLLBACK');
    expect(await table.sync()).toEqual([]);
    expect(asked(table).sort()).toEqual(['乙', '甲']);
    table.close();
    tables.splice(0);

    // 獨占的連開都開不起來：一樣不能當成壞了刪掉。
    other.exec('PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT;');
    expect(() => home.open()).toThrow(/locked/u);
    other.close();
    home.read.length = 0;
    await home.open().sync();
    expect(home.read).toEqual([]);
  }, 20_000); // `sync` 會先等滿連線的等鎖時間才拋。

  it('索引壞了，SQLite 報的是延伸錯誤碼：一樣認得出是表壞了', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const first = home.open();
    await first.sync();
    first.close();
    tables.splice(0);
    // 拿另一個索引的那一頁蓋過去：找得到頁、裡面卻不是這張表的列。
    const db = new sqlite.DatabaseSync(home.file);
    const pageOf = (name: string): number =>
      (
        db.prepare('SELECT rootpage AS page FROM sqlite_schema WHERE name = ?').get(name) as {
          page: number;
        }
      ).page;
    const [from, to] = ['sqlite_autoindex_turns_1', 'sqlite_autoindex_threads_1'].map(pageOf);
    db.close();
    const bytes = readFileSync(home.file);
    bytes.copy(bytes, (to! - 1) * 4096, (from! - 1) * 4096, from! * 4096);
    writeFileSync(home.file, bytes);
    const table = home.open();
    home.write('a', one('甲改'));
    touchLater(home.log('a'), 1);
    const failure: unknown = await table.sync().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TurnTableCorruptError);
    const { errcode } = (failure as Error).cause as { errcode: number };
    // 不是單純的 SQLITE_CORRUPT（11），低八位才是。
    expect([errcode > 0xff, errcode & 0xff]).toEqual([true, 11]);
  });

  it('工作目錄換了：重建', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const first = home.open();
    await first.sync();
    first.close();
    tables.splice(0);
    const table = home.open({ cwd: '/elsewhere' });
    expect(asked(table)).toEqual([]);
    await table.sync();
    expect(asked(table)).toEqual([]);
  });

  it('會話目錄換了：重建，舊的列不留', async () => {
    const home = new Home();
    home.write('a', one('甲'));
    const first = home.open();
    await first.sync();
    first.close();
    tables.splice(0);
    const elsewhere = join(home.root, 'elsewhere');
    writeLog(elsewhere, 'b', one('乙').events);
    // 新目錄裡同一個 id 讀不懂：不能拿舊目錄那一條的列來頂。
    writeLog(elsewhere, 'a', one('別的對話').events);
    writeFileSync(sessionPathsIn(elsewhere, 'a').log, '壞\n');
    const table = home.open({ sessionsDir: elsewhere });
    expect(await table.sync()).toEqual(['a']);
    expect(asked(table)).toEqual(['乙']);
  });

  it('用到一半壞了：拋得認得出來，reset 之後重新對帳就好', async () => {
    const home = new Home();
    for (let index = 0; index < 40; index += 1) {
      home.write(`t-${String(index)}`, one('甲', '很長的回答'.repeat(500)));
    }
    const first = home.open();
    await first.sync();
    first.close();
    tables.splice(0);
    // 第一頁留著（開得起來），後面的蓋掉。
    const bytes = readFileSync(home.file);
    bytes.fill(0xff, 4096);
    writeFileSync(home.file, bytes);
    let table: TurnTable;
    try {
      table = home.open();
      await expect(table.sync().then(() => select(table))).rejects.toThrow(TurnTableCorruptError);
      table.reset();
    } catch {
      // 開檔當下就看得出壞的，已經重建了。
      table = home.open();
    }
    expect(await table.sync()).toEqual([]);
    expect(select(table).totals.turns).toBe(40);
  });
});

describe('先掃關鍵字', () => {
  it('掃過之後才變的、那時還不符合其他條件的都照算，結果跟沒先掃過一樣', async () => {
    const home = new Home();
    home.write('a', one('甲 關鍵'));
    home.write('b', one('乙'));
    home.write('c', one('丙 關鍵'));
    const running = new LogScript();
    running.ask('丁 關鍵');
    home.write('d', running);
    const table = home.open();
    await table.sync();
    const query = {
      filter: { keyword: '關鍵', outcomes: ['completed' as const] },
      firstConversations: 9,
    };
    table.scan(1, query, moment());
    // 刪掉的列號會重用：沒跟著丟掉的話，新的那幾題會拿到別題的結果。
    home.write('a', one('甲 改掉了'));
    home.write('b', one('乙 關鍵'));
    rmSync(sessionPathsIn(home.sessionsDir, 'c').sessionDirectory, { recursive: true });
    running.reply('答');
    running.end();
    home.write('d', running);
    for (const [index, id] of ['a', 'b', 'd'].entries()) touchLater(home.log(id), index + 1);
    await table.sync();
    const questions = (scan?: number) =>
      table.select(query, moment(), scan).rows.map((row) => row.question);
    expect(questions(1).sort()).toEqual(['丁 關鍵', '乙 關鍵']);
    expect(questions(1)).toEqual(questions());
  });

  it('先掃過的那一題改掉了、列號又被重用：照新的字算', async () => {
    const home = new Home();
    home.write('a', one('關鍵'));
    const table = home.open();
    await table.sync();
    const query = { filter: { keyword: '關鍵' } };
    table.scan(1, query, moment());
    home.write('a', one('改掉了'));
    touchLater(home.log('a'), 1);
    await table.sync();
    expect(table.select(query, moment(), 1).totals.turns).toBe(0);
  });

  it('先掃過的不再掃一次；別次掃的與丟掉之後的不拿來用', async () => {
    const home = new Home();
    home.write('a', one('甲 關鍵'));
    const table = home.open();
    await table.sync();
    const query = { filter: { keyword: '關鍵' } };
    table.scan(1, query, moment());
    // 直接改掉文字，看得出拿的是哪一次的結果。
    const db = new sqlite.DatabaseSync(home.file);
    db.exec("UPDATE turn_text SET question = '換掉了'");
    db.close();
    const turns = (scan?: number) => table.select(query, moment(), scan).totals.turns;
    expect([turns(1), turns(2), turns()]).toEqual([1, 0, 0]);
    table.forget(1);
    expect(turns(1)).toBe(0);
  });
});

describe('查詢', () => {
  it('等待時間的中位數：奇數題取中間，偶數題取中間兩個的平均，算不出來的不算', async () => {
    const home = new Home();
    const script = new LogScript();
    for (const ms of [40, 10, 20]) {
      script.ask('問');
      script.reply('答', ms);
      script.end();
    }
    script.ask('沒跑到模型');
    script.end('blocked');
    home.write('a', script);
    const table = home.open();
    await table.sync();
    const median = (filter: TurnStatsFilter) => select(table, filter).totals.medianWaitMs;
    expect(median({})).toBe(20);
    expect(median({ outcomes: ['failed'] })).toBeNull();
    script.ask('問');
    script.reply('答', 100);
    script.end();
    home.write('a', script);
    touchLater(home.log('a'), 1);
    await table.sync();
    expect(median({})).toBe(30);
  });

  /** 兩個帳號、兩個嵌入方同一個代號、一條沒記擁有者。 */
  async function populated(): Promise<{ home: Home; table: TurnTable }> {
    const home = new Home();
    const amy = new LogScript();
    const q1 = amy.ask('採購怎麼報帳');
    const reply = amy.reply('照採購法');
    amy.end();
    amy.label(q1, ['policy', 'procedure'], 'answered');
    amy.rate(reply, 'positive');
    amy.wait(86_400_000);
    const q2 = amy.ask('印表機壞了');
    amy.reply('不知道', 20);
    amy.end();
    amy.label(q2, ['it-support'], 'unanswered');
    home.write('amy', amy, { owner: { userId: 'amy' } });

    const bob = new LogScript([], T0 + 1000);
    const q3 = bob.ask('Budget 100%_a 上限');
    bob.add('turn/failed', { message: '壞了' });
    bob.label(q3, ['policy'], 'unanswered');
    home.write('bob', bob, { owner: { userId: 'bob' } });

    for (const embedder of ['erp', 'hr']) {
      const embed = new LogScript([], T0 + 2000);
      embed.answered(`嵌入 ${embedder}`, '答');
      home.write(embedder, embed, {
        owner: { userId: 'amy' },
        profile: 'embed',
        embedOrigin: { embedder, loginSessionSha256: 'a'.repeat(64) },
      });
    }
    home.write('old', one('以前的'));
    const table = home.open();
    await table.sync();
    return { home, table };
  }

  it('總數：帳號與嵌入分開算人，嵌入方不同就是不同人，沒記擁有者的另列', async () => {
    const { table } = await populated();
    expect(select(table).totals).toEqual({
      turns: 6,
      conversations: 5,
      users: { accounts: 2, embeds: 2 },
      unattributedTurns: 1,
      outcomes: { completed: 5, failed: 1, interrupted: 0, open: 0 },
      statuses: { answered: 1, partial: 0, unanswered: 1 },
      unlabeledTurns: 3,
      ratings: { positive: 1, negative: 0 },
      medianWaitMs: 5,
    });
  });

  it('一列的每一格：擁有者三種、有沒有標籤、評分與命中', async () => {
    const { table } = await populated();
    const rows = Object.fromEntries(
      select(table, {}, {}, {}).rows.map((row) => [row.question, row]),
    );
    expect(rows['採購怎麼報帳']).toEqual({
      threadId: 'amy',
      turnSeq: 0,
      title: '採購怎麼報帳',
      askedAt: T0,
      owner: { kind: 'account', userId: 'amy' },
      deleted: false,
      outcome: 'completed',
      label: {
        topics: ['policy', 'procedure'],
        status: 'answered',
        source: 'model',
        topicsVersion: 1,
      },
      rating: 'positive',
      waitMs: 5,
      question: '採購怎麼報帳',
    });
    expect(rows['嵌入 hr']?.owner).toEqual({ kind: 'embed', embedder: 'hr', userId: 'amy' });
    expect(rows['以前的']?.owner).toEqual({ kind: 'none' });
    for (const name of ['label', 'rating', 'match']) {
      expect(rows['以前的']).not.toHaveProperty(name);
    }
  });

  it('沒說第一批要幾段：只有題數與對話，不帶列', async () => {
    const { table } = await populated();
    const result = table.select({ filter: {} }, moment());
    expect(result.rows).toEqual([]);
    expect(result.conversations).toHaveLength(5);
  });

  it('總數的每一格各數各的', async () => {
    const home = new Home();
    const script = new LogScript();
    const add = (status: string, rating: 'positive' | 'negative', reason?: string): void => {
      const seq = script.ask('問');
      const id = script.reply('答');
      script.end(reason);
      script.label(seq, ['policy'], status);
      script.rate(id, rating);
    };
    add('partial', 'negative');
    add('partial', 'negative');
    add('answered', 'positive', 'aborted');
    script.ask('還在跑');
    home.write('a', script);
    const table = home.open();
    await table.sync();
    expect(select(table, {}, { running: ['a'] }).totals).toMatchObject({
      turns: 4,
      outcomes: { completed: 2, failed: 0, interrupted: 1, open: 1 },
      statuses: { answered: 0, partial: 2, unanswered: 0 },
      ratings: { positive: 1, negative: 2 },
      unlabeledTurns: 1,
    });
  });

  it('失敗的題目被貼成沒答：不算無法回答，篩沒答也篩不到，標籤與未標記照算', async () => {
    const { table } = await populated();
    expect(asked(table, { statuses: ['unanswered'] })).toEqual(['印表機壞了']);
    const failed = select(table, { outcomes: ['failed'] });
    expect(failed.totals).toMatchObject({ turns: 1, unlabeledTurns: 0 });
    expect(failed.totals.statuses.unanswered).toBe(0);
    expect(failed.rows[0]?.label?.status).toBe('unanswered');
    const groups = select(table, {}, {}, { groupBy: ['topic'] }).groups.topic;
    expect(groups?.find(({ key }) => key === 'policy')).toMatchObject({ turns: 2, unanswered: 0 });
    expect(groups?.find(({ key }) => key === 'it-support')).toMatchObject({
      turns: 1,
      unanswered: 1,
    });
  });

  it.each<[string, TurnStatsFilter, string[]]>([
    [
      '帳號',
      { owners: [{ kind: 'account' }] },
      ['印表機壞了', 'Budget 100%_a 上限', '採購怎麼報帳'],
    ],
    ['一個帳號', { owners: [{ kind: 'account', userId: 'bob' }] }, ['Budget 100%_a 上限']],
    ['一個嵌入方', { owners: [{ kind: 'embed', embedder: 'hr' }] }, ['嵌入 hr']],
    [
      '一個嵌入方的一個使用者',
      { owners: [{ kind: 'embed', embedder: 'erp', userId: 'amy' }] },
      ['嵌入 erp'],
    ],
    ['嵌入方裡沒有的使用者', { owners: [{ kind: 'embed', userId: 'bob' }] }, []],
    ['沒記擁有者', { owners: [{ kind: 'none' }] }, ['以前的']],
    ['空的擁有者', { owners: [] }, []],
    ['標籤', { topics: ['procedure', 'it-support'] }, ['印表機壞了', '採購怎麼報帳']],
    ['空的標籤', { topics: [] }, []],
    ['有標籤', { labeled: true }, ['印表機壞了', 'Budget 100%_a 上限', '採購怎麼報帳']],
    ['沒標籤的嵌入', { labeled: false, owners: [{ kind: 'embed' }] }, ['嵌入 erp', '嵌入 hr']],
    ['讚', { ratings: ['positive'] }, ['採購怎麼報帳']],
    ['關鍵字在提問', { keyword: '印表' }, ['印表機壞了']],
    ['關鍵字在回答', { keyword: '採購法' }, ['採購怎麼報帳']],
    ['英文不分大小寫', { keyword: 'BUDGET' }, ['Budget 100%_a 上限']],
    ['% 與 _ 是字面', { keyword: '0%_a' }, ['Budget 100%_a 上限']],
    ['有英文字母時 _ 也不是萬用字元', { keyword: 'Budge_' }, []],
    ['沒有英文字母時 % 也是字面', { keyword: '100%' }, ['Budget 100%_a 上限']],
    ['_ 不是萬用字元', { keyword: '100_' }, []],
    ['關鍵字加標籤，同一題都要成立', { keyword: '採購', topics: ['it-support'] }, []],
    ['截止時間不含那一刻', { askedBefore: T0 + 1000 }, ['採購怎麼報帳', '以前的']],
  ])('條件：%s', async (_, filter, expected) => {
    const { table } = await populated();
    const result = select(table, filter);
    expect(result.rows.map((row) => row.question).sort()).toEqual([...expected].sort());
    expect(result.totals.turns).toBe(expected.length);
  });

  it('同一個嵌入方的兩個使用者是兩個人；截止時間寫到未來也不超過這一刻', async () => {
    const home = new Home();
    for (const userId of ['amy', 'bob']) {
      home.write(userId, one(userId), {
        owner: { userId },
        profile: 'embed',
        embedOrigin: { embedder: 'erp', loginSessionSha256: 'a'.repeat(64) },
      });
    }
    const table = home.open();
    await table.sync();
    expect(select(table).totals.users).toEqual({ accounts: 0, embeds: 2 });
    expect(select(table, { askedBefore: LATER }, { asOf: T0 }).totals.turns).toBe(0);
  });

  it('對話照最近一題符合的由新到舊；第一批的列就是前幾段的全部', async () => {
    const { table } = await populated();
    const { conversations, rows } = select(table, {}, {}, { firstConversations: 2 });
    expect(conversations.map(({ threadId }) => threadId)).toEqual([
      'amy',
      'erp',
      'hr',
      'bob',
      'old',
    ]);
    expect(conversations[0]?.turnSeqs).toHaveLength(2);
    expect(rows.map((row) => row.question)).toEqual(['採購怎麼報帳', '印表機壞了', '嵌入 erp']);
    expect(
      table
        .rows(
          [
            { threadId: 'hr', turnSeq: conversations[2]!.turnSeqs[0]! },
            { threadId: 'gone', turnSeq: 0 },
          ],
          '嵌入',
          moment(),
        )
        .map((row) => [row.question, row.match?.field]),
    ).toEqual([['嵌入 hr', 'question']]);
  });

  it('片段截在命中附近，換行換成空白', async () => {
    const home = new Home();
    home.write('a', one('問', `${'前'.repeat(300)}\n關鍵 字${'後'.repeat(300)}`));
    const table = home.open();
    await table.sync();
    const [row] = select(table, { keyword: '關鍵 字' }).rows;
    expect(row?.match?.field).toBe('answer');
    expect(row?.match?.snippet).toMatch(/^…前+ 關鍵 字後+…$/u);
    expect(Array.from(row!.match!.snippet)).toHaveLength(200);
  });

  it('scope 外的只數、不列；有關鍵字或指定使用者就連數都不給，也不影響題數', async () => {
    const { table } = await populated();
    const scope = [{ kind: 'account', userId: 'amy' }] as const;
    const plain = select(table, { labeled: true }, {}, { scope, groupBy: ['topic'] });
    expect(plain.totals).toMatchObject({ turns: 2, conversations: 1 });
    expect(plain.outOfScopeTurns).toBe(1);
    expect(plain.groups.topic?.map(({ key }) => key)).toEqual([
      'it-support',
      'policy',
      'procedure',
    ]);
    expect(select(table, { owners: [{ kind: 'embed' }] }, {}, { scope }).outOfScopeTurns).toBe(2);
    for (const filter of [
      { keyword: 'Budget' },
      { owners: [{ kind: 'account', userId: 'bob' }] },
      { owners: [{ kind: 'embed', embedder: 'erp', userId: 'amy' }] },
    ] satisfies TurnStatsFilter[]) {
      const hidden = select(table, filter, {}, { scope });
      expect(hidden.totals.turns).toBe(0);
      expect(hidden).not.toHaveProperty('outOfScopeTurns');
    }
    expect(select(table)).not.toHaveProperty('outOfScopeTurns');
  });

  it('併掉的主題算到併入的那一個，一題只算一次；拿哪一個 id 篩都一樣', async () => {
    const { table } = await populated();
    const topics = [
      { id: 'procedure', label: '流程', mergedInto: 'policy' },
      { id: 'policy', label: '法規' },
    ];
    const groups = select(table, {}, { topics }, { groupBy: ['topic'] }).groups.topic;
    expect(groups?.map(({ key, turns }) => [key, turns])).toEqual([
      ['policy', 2],
      ['it-support', 1],
    ]);
    for (const topic of ['policy', 'procedure']) {
      expect(select(table, { topics: [topic] }, { topics }).totals.turns).toBe(2);
    }
    const [row] = select(table, { ratings: ['positive'] }, { topics }).rows;
    expect(row?.label?.topics).toEqual(['policy']);
    // 只貼了被併掉的那一個，用併入的那一個也篩得到。
    const intoSupport = [
      { id: 'procedure', label: '流程', mergedInto: 'it-support' },
      { id: 'it-support', label: '資訊' },
    ];
    const found = asked(table, { topics: ['it-support'] }, { topics: intoSupport });
    expect(found).toEqual(['採購怎麼報帳', '印表機壞了']);
  });

  it('標題同會話列表：改名之後是新的，沒記標題的舊日誌照第一句推，沒有字就沒有這一格', async () => {
    const home = new Home();
    const named = one('原本的第一句');
    named.add('session/title', { title: '改過的', messageSeqs: [], source: { kind: 'user' } });
    home.write('named', named);
    home.write('old', one('舊日誌的第一句'));
    home.write('blank', one('  '));
    const table = home.open();
    await table.sync();
    const titles = () =>
      Object.fromEntries(select(table).rows.map((row) => [row.threadId, row.title]));
    expect(titles()).toEqual({ named: '改過的', old: '舊日誌的第一句', blank: undefined });
    named.add('session/title', { title: '又改了', messageSeqs: [], source: { kind: 'user' } });
    home.write('named', named);
    await table.sync();
    expect(titles().named).toBe('又改了');
  });

  it('擁有者的範圍給一千多個帳號也查得動，跟嵌入、沒記擁有者的可以並列', async () => {
    const home = new Home();
    home.write('a', one('甲'), { owner: { userId: 'user-1999' } });
    home.write('b', one('乙'), { owner: { userId: 'stranger' } });
    home.write('c', one('丙'));
    const table = home.open();
    await table.sync();
    const owners = Array.from({ length: 2000 }, (_, index) => ({
      kind: 'account' as const,
      userId: `user-${String(index)}`,
    }));
    expect(asked(table, { owners }).sort()).toEqual(['甲']);
    expect(asked(table, { owners: [...owners, { kind: 'none' }] }).sort()).toEqual(['丙', '甲']);
    expect(asked(table, { owners: [{ kind: 'account' }] }).sort()).toEqual(['乙', '甲']);
  });

  it('日期照時區切、頭尾都含；改成 UTC 就照 UTC 切', async () => {
    const home = new Home();
    const script = new LogScript([], Date.parse('2026-12-29T23:59:00+08:00'));
    script.answered('前一天', '答');
    script.now = Date.parse('2026-12-30T00:01:00+08:00');
    script.answered('後一天', '答');
    home.write('a', script);
    const taipei = home.open();
    await taipei.sync();
    expect(asked(taipei, { from: '2026-12-29', to: '2026-12-29' })).toEqual(['前一天']);
    expect(asked(taipei, { from: '2026-12-30' })).toEqual(['後一天']);
    expect(asked(taipei, { from: '2026-12-29', to: '2026-12-30' })).toHaveLength(2);
    const byDay = (table: TurnTable) =>
      select(table, {}, {}, { groupBy: ['day', 'week', 'month'] }).groups;
    expect(byDay(taipei).day?.map(({ key, turns }) => [key, turns])).toEqual([
      ['2026-12-29', 1],
      ['2026-12-30', 1],
    ]);
    expect(byDay(taipei).week?.map(({ key }) => key)).toEqual(['2026-12-28']);
    expect(byDay(taipei).month?.map(({ key }) => key)).toEqual(['2026-12-01']);
    taipei.close();
    tables.splice(0);

    const utc = home.open({ timeZone: 'UTC' });
    await utc.sync();
    expect(asked(utc, { from: '2026-12-29', to: '2026-12-29' })).toHaveLength(2);
    expect(byDay(utc).day?.map(({ key, turns }) => [key, turns])).toEqual([['2026-12-29', 2]]);
  });

  it('剛好午夜的那一題算那一天的，不算前一天的', async () => {
    const home = new Home();
    const script = new LogScript([], Date.parse('2026-12-30T00:00:00+08:00'));
    script.answered('午夜', '答');
    home.write('a', script);
    const table = home.open();
    await table.sync();
    expect(asked(table, { from: '2026-12-30' })).toEqual(['午夜']);
    expect(asked(table, { to: '2026-12-29' })).toEqual([]);
  });

  it('還沒收尾的：對話在跑、或剛剛才開跑是「還沒收尾」，否則是中斷；停著等人的不看在不在跑', async () => {
    const home = new Home();
    const running = new LogScript();
    running.ask('跑到一半');
    running.add('model/start');
    home.write('run', running);
    const waiting = new LogScript();
    waiting.ask('等人');
    waiting.add('interrupt/raised', { interruptId: 'i' });
    waiting.end();
    home.write('wait', waiting);
    const table = home.open();
    await table.sync();
    const outcome = (over: Partial<QueryMoment>) =>
      Object.fromEntries(select(table, {}, over).rows.map((row) => [row.question, row.outcome]));
    expect(outcome({})).toEqual({ 跑到一半: 'interrupted', 等人: 'open' });
    expect(outcome({ running: ['run'] })).toEqual({ 跑到一半: 'open', 等人: 'open' });
    expect(outcome({})).toEqual({ 跑到一半: 'interrupted', 等人: 'open' });
    expect(outcome({ asOf: T0 + 500 })).toEqual({ 跑到一半: 'open', 等人: 'open' });
    expect(select(table, { outcomes: ['open'] }, { running: ['run'] }).totals.turns).toBe(2);
    expect(select(table, {}, { asOf: T0 + 500 }).totals.outcomes).toMatchObject({
      open: 2,
      interrupted: 0,
    });
  });

  it('壓縮過的對話，用壓縮前那一題的字找得到那一題', async () => {
    const home = new Home();
    const script = one('壓縮前的採購', '早就被換掉的回答');
    script.add('compaction/summary', { cutoff: 99 });
    script.answered('壓縮後', '答');
    home.write('a', script);
    const table = home.open();
    await table.sync();
    expect(asked(table, { keyword: '採購' })).toEqual(['壓縮前的採購']);
    expect(asked(table, { keyword: '被換掉' })).toEqual(['壓縮前的採購']);
  });

  it('文字裡的 NUL 不會讓後面的字搜不到', async () => {
    const home = new Home();
    home.write('a', one('問', '前\0後面的字'));
    const table = home.open();
    await table.sync();
    expect(asked(table, { keyword: '後面' })).toEqual(['問']);
  });
});

it('列表說得出讀不懂的是哪一份，數目跟 unreadable 一致', async () => {
  const home = new Home();
  home.write('a', one('甲'));
  home.write('b', one('乙'));
  writeFileSync(home.log('a'), '{}\n');
  const listing = await openJsonlSessionStore({ directory: home.sessionsDir }).list();
  expect(listing).toMatchObject({ unreadable: 1, unreadableNames: ['a'] });
});

describe('該貼標籤的題目', () => {
  const at = (running: readonly string[] = []): QueryMoment => ({
    asOf: LATER,
    running,
    topics: [],
  });
  const labelAs = (
    script: LogScript,
    turnSeq: number,
    topic: string,
    topicsVersion: number,
    type = 'turn/label',
  ) =>
    script.add(type, {
      turnSeq,
      topic,
      status: 'answered',
      topicsVersion,
      ...(type !== 'turn/label' && { by: 'a' }),
    });

  it('沒有標籤的與要重貼的分開數；已刪除、還沒收尾、讀不了的不送，各數各的', async () => {
    const home = new Home();
    const table = home.open();
    const script = new LogScript();
    const none = script.answered('沒標籤', '答');
    const other = script.answered('其他，舊的清單', '答');
    labelAs(script, other, 'other', 1);
    const fresh = script.answered('其他，新的清單', '答');
    labelAs(script, fresh, 'other', 3);
    const hit = script.answered('有主題', '答');
    labelAs(script, hit, 'data', 1);
    const fixed = script.answered('人工改成其他', '答');
    labelAs(script, fixed, 'other', 1, 'turn/label-correction');
    const both = script.answered('兩個主題，後面那個是其他', '答');
    script.label(both, ['data', 'other']);
    script.ask('還在跑');
    home.write('a', script);
    home.write('gone', script);
    home.write('broken', script);
    await table.sync();
    await home.delete('gone');
    await table.sync();
    const backlog = (addedVersion?: number, unreadable: readonly string[] = ['broken']) =>
      table.backlog(addedVersion === undefined ? {} : { addedVersion }, unreadable, at(['a']));
    expect(backlog(3)).toEqual({
      conversations: [{ threadId: 'a', turnSeqs: [none, other] }],
      unlabeled: 1,
      relabel: 1,
      // 已刪除與讀不了的各有沒標籤、要重貼、跑到一半死掉的三題。
      deleted: 3,
      open: 1,
      unreadable: 3,
    });
    // 清單從沒新增過：不重貼。
    expect(backlog()).toMatchObject({ unlabeled: 1, relabel: 0, deleted: 2, unreadable: 2 });
  });

  it('範圍含起點、不含終點，也不含查的那一刻以後；最近有人問的對話在前', async () => {
    const home = new Home();
    const table = home.open();
    for (const [id, now] of [
      ['old', T0],
      ['mid', T0 + 10],
      ['new', T0 + 20],
    ] as const) {
      const script = new LogScript([], now, id);
      script.ask('問');
      script.end();
      home.write(id, script);
    }
    await table.sync();
    const ids = (query: Parameters<TurnTable['backlog']>[0], asOf = LATER) =>
      table.backlog(query, [], { ...at(), asOf }).conversations.map(({ threadId }) => threadId);
    expect(ids({})).toEqual(['new', 'mid', 'old']);
    expect(ids({ from: T0 + 10, to: T0 + 20 })).toEqual(['mid']);
    expect(ids({ to: LATER * 2 }, T0 + 20)).toEqual(['mid', 'old']);
  });

  it('隨機的對話與分叉：挑出來的跟「讀日誌、逐題問 needsLabel」一樣，分叉繼承來的不算', async () => {
    const random = seededRandom(4657);
    const home = new Home();
    const table = home.open();
    const expected: Record<string, readonly number[]> = {};
    const add = (id: string, script: LogScript, inherited: number): void => {
      home.write(id, script);
      const turnSeqs = labelableTurns(script.events)
        .map(({ turnSeq }) => turnSeq)
        .filter((seq) => seq >= inherited && needsLabel(script.events, seq, 2));
      if (turnSeqs.length > 0) expected[id] = turnSeqs;
    };
    for (let index = 0; index < 60; index += 1) {
      const id = `r${String(index)}`;
      const script = new LogScript([], T0 + index, id);
      extendLog(script, random, 1 + Math.floor(random() * 6));
      // 停在等人的最後一題還沒收尾，兩邊都不挑。
      add(id, script, 0);
      let parent = script;
      for (const generation of ['f', 'ff']) {
        const fork = forkOf(parent.events, random, `${id}${generation}`);
        if (fork === undefined) break;
        const inherited = fork.events.length;
        extendLog(fork, random, 2);
        add(`${id}${generation}`, fork, inherited);
        parent = fork;
      }
    }
    await table.sync();
    const { conversations, unlabeled, relabel } = table.backlog({ addedVersion: 2 }, [], at());
    expect(Object.fromEntries(conversations.map((each) => [each.threadId, each.turnSeqs]))).toEqual(
      expected,
    );
    expect(unlabeled + relabel).toBe(Object.values(expected).flat().length);
    expect(relabel).toBeGreaterThan(5);
    expect(Object.keys(expected).filter((id) => id.endsWith('ff')).length).toBeGreaterThan(5);
  });
});
