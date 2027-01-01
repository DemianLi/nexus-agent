/**
 * 讀方認得每會話目錄的單檔佈局：
 * `<目錄>/<sessionDirectoryName(id)>/session.v<N>.jsonl`，header 在第一行，同一個目錄裡挑最高世代。要哪一版、哪種壞法的世代檔
 * 都造得出來，所以會話在這裡手寫（{@link writeGeneration}）；v0.5.19 以前的舊兩檔也手寫
 * （{@link writeLegacyTwoFile}），驗它被拒。檔名都經 `@nexus/core` 產生。寫方本身（墓碑、世代遷移）見 `session-generation-writer.test.ts`。
 *
 * 蓋的是：四條讀路徑讀到同樣的東西、每種狀態的歸類、舊兩檔拒讀、挑最高世代、撞名、冷讀快取換世代、`.header.json` 結尾的目錄、
 * 位元組額度量的檔，以及：撕裂尾巴從 header 行之後截、續接不建出舊兩檔、只有「不在」那幾種錯算不在、目錄名截短與空 id 的 `~`、
 * 挑定的世代檔在讀本文之前不見了、列表讀第一行時看 `signal`。
 */

import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  classifyStoredFormatVersion,
  generationLogFilename,
  SESSION_LOG_FORMAT_VERSION,
  SessionAlreadyExistsError,
  SessionCorruptionError,
  SessionFormatUnsupportedError,
  SessionNotFoundError,
  sessionDirectoryName,
} from '@nexus/core';
import type { SessionEvent, StoredSessionHeader } from '@nexus/core';

import { readSessionLogs } from './eval/session-scan.js';
import {
  legacyTwoFilePathsIn,
  openJsonlSessionStore,
  readSessionEntryById,
  sessionPathsIn,
} from './jsonl-session-store.js';
import type { JsonlSessionStoreOptions } from './jsonl-session-store.js';
import { LEGACY_TWO_FILE_FORMAT_VERSION, writeLegacyTwoFile } from './session-files.fixture.js';
import type { SessionLogBudget } from './session-log-budget.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'nexus-dir-layout-'));
});

afterEach(async () => {
  await chmod(dir, 0o700).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

const CURRENT = SESSION_LOG_FORMAT_VERSION;
/** 比這一版舊、還讀得了的版本：上一版到這一版的邊是 additive（下面第一條測試斷言它）。 */
const OLDER = CURRENT - 1;

function event(seq: number, tag = 'x'): SessionEvent {
  return { type: 'model/usage', seq, time: 1, data: { tag } } as unknown as SessionEvent;
}

function header(id: string, version = CURRENT): StoredSessionHeader {
  return { version, id, createdAt: 0 } as StoredSessionHeader;
}

function lines(events: readonly SessionEvent[]): string {
  return events.map((e) => `${JSON.stringify(e)}\n`).join('');
}

function sessionDir(directory: string, id: string): string {
  return join(directory, sessionDirectoryName(id));
}

/** 世代檔的 header 行（含換行）：`type: 'session'` 加上 header 各格。 */
function headerLine(id: string, version = CURRENT, extra: object = {}): string {
  return `${JSON.stringify({ type: 'session', ...header(id, version), ...extra })}\n`;
}

/**
 * 手寫一個世代檔：第一行是 header 行，之後一行一顆事件。`raw` 給了就整份照寫。
 *
 * @returns 世代檔的路徑。
 */
async function writeGeneration(
  directory: string,
  id: string,
  version: number,
  events: readonly SessionEvent[],
  raw?: string,
): Promise<string> {
  await mkdir(sessionDir(directory, id), { recursive: true });
  const path = join(sessionDir(directory, id), generationLogFilename(version));
  await writeFile(path, raw ?? `${headerLine(id, version)}${lines(events)}`);
  return path;
}

/** 手寫一份舊兩檔的會話（v0.5.19 以前的寫方寫的樣子）。 */
async function writeTwoFile(
  directory: string,
  id: string,
  events: readonly SessionEvent[],
): Promise<void> {
  await writeLegacyTwoFile(directory, id, lines(events));
}

/** 記下額度收到的位元組數，永遠放行。 */
function recordingBudget(): { budget: SessionLogBudget; holds: number[]; reads: number[] } {
  const holds: number[] = [];
  const reads: number[] = [];
  const release = { release: () => undefined };
  return {
    holds,
    reads,
    budget: {
      limitBytes: Infinity,
      knownLimitBytes: Infinity,
      holdForSession: async (_id, bytes) => (holds.push(bytes), release),
      reserveForRead: async (_id, bytes) => (reads.push(bytes), release),
    },
  };
}

function store(options: JsonlSessionStoreOptions = {}) {
  return openJsonlSessionStore({ directory: dir, warn: () => undefined, ...options });
}

async function errorOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error: unknown) {
    return error;
  }
  throw new Error('沒有拋');
}

const EVENTS = [event(0), event(1), event(2)];

it('OLDER 這一版讀得了（不然下面「挑最高世代」「舊世代拒絕續接」比的就不是讀得懂的兩份）', () => {
  expect(classifyStoredFormatVersion(OLDER)).toBe('readable');
});

describe('世代檔讀得到', () => {
  it('列表、唯讀打開、續接、離線掃描都讀得到同樣的 header 與事件', async () => {
    await writeGeneration(dir, 't1', CURRENT, EVENTS);
    const backend = store();
    const listing = await backend.list();
    const opened = await backend.open('t1', 'read');
    const resumed = await backend.resume('t1');
    await resumed.stored.close();
    const scanned = await readSessionLogs([dir]);

    expect(listing.unreadable).toBe(0);
    expect(scanned.unreadable).toEqual([]);
    expect(scanned.logs).toHaveLength(1);
    expect(listing.sessions).toHaveLength(1);
    expect(await opened.read()).toEqual(EVENTS);
    expect(resumed.events).toEqual(EVENTS);
    expect(scanned.logs[0]!.events).toEqual(EVENTS);
    expect(listing.sessions[0]!.header).toEqual(opened.header);
    expect(resumed.header).toEqual(opened.header);
    expect(scanned.logs[0]!.header.id).toBe('t1');
  });
});

describe('新出現的狀態各歸一類', () => {
  it('空的世代檔：列表略過、不算讀不懂；打開是找不到', async () => {
    await writeGeneration(dir, 'empty', CURRENT, [], '');
    expect(await store().list()).toEqual({ sessions: [], unreadable: 0, unreadableNames: [] });
    expect(await errorOf(store().open('empty', 'read'))).toBeInstanceOf(SessionNotFoundError);
  });

  it('第一行沒有換行：列表略過、不算讀不懂', async () => {
    await writeGeneration(dir, 'half', CURRENT, [], headerLine('half').trimEnd());
    expect(await store().list()).toEqual({ sessions: [], unreadable: 0, unreadableNames: [] });
  });

  it('世代檔名跟 header 版本對不上：算讀不懂，其餘照列；打開拋 SessionCorruptionError', async () => {
    await writeGeneration(dir, 'mismatch', OLDER, [], headerLine('mismatch', CURRENT));
    await writeGeneration(dir, 'good', CURRENT, EVENTS);
    const { sessions, unreadable } = await store().list();
    expect(sessions.map(({ header: h }) => h.id)).toEqual(['good']);
    expect(unreadable).toBe(1);
    expect(await errorOf(store().open('mismatch', 'read'))).toBeInstanceOf(SessionCorruptionError);
  });

  it('最高世代比這一版新：拒讀、算讀不懂，不退回次高的世代', async () => {
    await writeGeneration(dir, 'future', CURRENT, EVENTS);
    await writeGeneration(dir, 'future', CURRENT + 1, EVENTS);
    expect(await store().list()).toMatchObject({ sessions: [], unreadable: 1 });
    expect(await errorOf(store().open('future', 'read'))).toBeInstanceOf(
      SessionFormatUnsupportedError,
    );
    expect(await errorOf(store().resume('future'))).toBeInstanceOf(SessionFormatUnsupportedError);
  });

  it('同一個 id 新目錄與舊兩檔並存：兩份都不列、算一份讀不懂；打開與續接都拋，不默默挑一份', async () => {
    await writeTwoFile(dir, 'both', EVENTS);
    const generation = await writeGeneration(dir, 'both', CURRENT, EVENTS);
    await writeGeneration(dir, 'other', CURRENT, EVENTS);
    const { sessions, unreadable } = await store().list();
    expect(sessions.map(({ header: h }) => h.id)).toEqual(['other']);
    expect(unreadable).toBe(1);
    for (const error of [
      await errorOf(store().open('both', 'read')),
      await errorOf(store().resume('both')),
    ]) {
      expect(error).toBeInstanceOf(SessionCorruptionError);
      // 訊息不帶路徑：路徑只放 location。
      expect((error as SessionCorruptionError).location).toEqual({
        kind: 'jsonl',
        path: generation,
      });
      expect((error as Error).message).not.toContain(dir);
    }
  });

  it('並存、舊路徑的 header 讀不出：世代檔讀得懂也不列，合起來算一份讀不懂', async () => {
    await writeTwoFile(dir, 'generation-ok', EVENTS);
    await writeFile(legacyTwoFilePathsIn(dir, 'generation-ok').header, 'not json');
    await writeGeneration(dir, 'generation-ok', CURRENT, EVENTS);
    await writeGeneration(dir, 'other', CURRENT, EVENTS);
    const { sessions, unreadable } = await store().list();
    expect(sessions.map(({ header: h }) => h.id)).toEqual(['other']);
    expect(unreadable).toBe(1);
  });

  it('並存而兩份都讀不懂：認不出同一個 id，各算一份', async () => {
    await writeTwoFile(dir, 'both-bad', EVENTS);
    await writeGeneration(dir, 'both-bad', OLDER, [], headerLine('both-bad'));
    await writeGeneration(dir, 'other', CURRENT, EVENTS);
    const { sessions, unreadable } = await store().list();
    expect(sessions.map(({ header: h }) => h.id)).toEqual(['other']);
    expect(unreadable).toBe(2);
  });

  it('名字以 .header.json 結尾的目錄：列表與離線掃描都不失敗', async () => {
    await mkdir(join(dir, 'weird.header.json'));
    await writeGeneration(dir, 'good', CURRENT, EVENTS);
    const { sessions, unreadable } = await store().list();
    expect(sessions.map(({ header: h }) => h.id)).toEqual(['good']);
    expect(unreadable).toBe(0);
    const scanned = await readSessionLogs([dir]);
    expect(scanned.logs.map((log) => log.header.id)).toEqual(['good']);
    expect(scanned.unreadable).toEqual([]);
  });

  it('離線掃描：世代檔名跟 header 版本對不上的報在讀不懂裡（報挑中的世代檔），其餘照掃', async () => {
    await writeGeneration(dir, 'mismatch', OLDER, [], headerLine('mismatch'));
    await writeGeneration(dir, 'good', CURRENT, EVENTS);
    const scanned = await readSessionLogs([dir]);
    expect(scanned.logs.map((log) => log.header.id)).toEqual(['good']);
    expect(scanned.unreadable.map((entry) => entry.file)).toEqual([
      join(sessionDir(dir, 'mismatch'), generationLogFilename(OLDER)),
    ]);
  });
});

describe('舊兩檔拒讀', () => {
  it('列表算讀不懂、其餘照列；打開與續接拒成 SessionFormatUnsupportedError，訊息講明先用 v0.6.x 續接，路徑只放 location；檔案與會話目錄都沒被動', async () => {
    await writeTwoFile(dir, 'old', EVENTS);
    await writeGeneration(dir, 'good', CURRENT, EVENTS);
    const legacy = legacyTwoFilePathsIn(dir, 'old');
    const before = [await readFile(legacy.header), await readFile(legacy.log)];
    expect(await store().list()).toMatchObject({
      unreadable: 1,
      sessions: [{ header: { id: 'good' } }],
    });
    for (const error of [
      await errorOf(store().open('old', 'read')),
      await errorOf(store().resume('old')),
    ]) {
      expect(error).toBeInstanceOf(SessionFormatUnsupportedError);
      expect((error as SessionFormatUnsupportedError).version).toBe(LEGACY_TWO_FILE_FORMAT_VERSION);
      expect((error as SessionFormatUnsupportedError).location).toEqual({
        kind: 'jsonl',
        path: legacy.header,
      });
      expect((error as Error).message).toContain('舊兩檔');
      expect((error as Error).message).toContain('v0.6.x');
      expect((error as Error).message).not.toContain(dir);
    }
    expect([await readFile(legacy.header), await readFile(legacy.log)]).toEqual(before);
    expect(existsSync(sessionDir(dir, 'old'))).toBe(false);
  });

  it('header 讀不出版本（不是 JSON）：同樣拒成舊兩檔，不當成壞檔', async () => {
    await writeTwoFile(dir, 'old', EVENTS);
    await writeFile(legacyTwoFilePathsIn(dir, 'old').header, 'not json');
    expect(await errorOf(store().open('old', 'read'))).toBeInstanceOf(
      SessionFormatUnsupportedError,
    );
    expect(await store().list()).toMatchObject({ sessions: [], unreadable: 1 });
  });

  it('墓碑（版本 52 起）不算舊兩檔：會話目錄在就由那一項代表，不算讀不懂', async () => {
    await writeGeneration(dir, 't1', CURRENT, EVENTS);
    await writeFile(legacyTwoFilePathsIn(dir, 't1').header, headerLine('t1'));
    expect(await store().list()).toMatchObject({
      unreadable: 0,
      sessions: [{ header: { id: 't1' } }],
    });
    expect(await (await store().open('t1', 'read')).read()).toEqual(EVENTS);
  });

  it('以符號連結放著的 header 與日誌：列表同樣算讀不懂、打開拒讀（目錄項不是一般檔也看名字）', async () => {
    const elsewhere = join(dir, 'elsewhere');
    await writeTwoFile(elsewhere, 't1', EVENTS);
    const linked = join(dir, 'linked');
    await mkdir(linked);
    for (const path of [
      legacyTwoFilePathsIn(elsewhere, 't1').header,
      legacyTwoFilePathsIn(elsewhere, 't1').log,
    ]) {
      await symlink(path, join(linked, path.slice(elsewhere.length + 1)));
    }
    const backend = openJsonlSessionStore({ directory: linked, warn: () => undefined });
    expect(await backend.list()).toMatchObject({ sessions: [], unreadable: 1 });
    expect(await errorOf(backend.open('t1', 'read'))).toBeInstanceOf(SessionFormatUnsupportedError);
  });
});

describe('同一個目錄裡有幾個世代就挑最高的', () => {
  it('列表、打開、離線掃描讀的都是最高世代', async () => {
    await writeGeneration(dir, 't1', OLDER, [event(0, 'old')]);
    await writeGeneration(dir, 't1', CURRENT, [event(0, 'new'), event(1, 'new')]);
    const { sessions } = await store().list();
    expect(sessions.map((s) => s.storedFormatVersion)).toEqual([CURRENT]);
    expect(await (await store().open('t1', 'read')).read()).toEqual([
      event(0, 'new'),
      event(1, 'new'),
    ]);
    const scanned = await readSessionLogs([dir]);
    expect(scanned.logs.map((log) => log.events.length)).toEqual([2]);
  });

  it('世代檔名的數字照數值比，不照字串比', async () => {
    await writeGeneration(dir, 't1', 9, [event(0, 'nine')], headerLine('t1', 9));
    await writeGeneration(dir, 't1', CURRENT, [event(0, 'current')]);
    expect(await (await store().open('t1', 'read')).read()).toEqual([event(0, 'current')]);
  });
});

describe('create 的撞名檢查舊路徑與會話目錄都看', () => {
  it('只有世代檔的同 id：create 拒絕', async () => {
    await writeGeneration(dir, 't1', CURRENT, EVENTS);
    expect(() => store().create(header('t1'))).toThrow(SessionAlreadyExistsError);
  });

  it('只有舊路徑的舊兩檔（header 或日誌任一個）：create 拒絕', async () => {
    await writeTwoFile(dir, 'both', EVENTS);
    expect(() => store().create(header('both'))).toThrow(SessionAlreadyExistsError);
    await writeFile(legacyTwoFilePathsIn(dir, 'log-only').log, lines(EVENTS));
    expect(() => store().create(header('log-only'))).toThrow(SessionAlreadyExistsError);
  });

  it('只有一個空的會話目錄（沒有世代檔）：不算建過', async () => {
    await mkdir(sessionDir(dir, 't1'));
    const stored = store().create(header('t1'));
    await stored.close();
  });
});

describe('冷讀快取：先挑世代、再比那個世代檔', () => {
  it('別的行程發佈新世代之後，下一次打開讀到新世代，不命中舊的', async () => {
    await writeGeneration(dir, 't1', OLDER, [event(0, 'old')]);
    const backend = store();
    expect(await (await backend.open('t1', 'read')).read()).toEqual([event(0, 'old')]);
    // 舊世代檔一個位元組都沒動。
    await writeGeneration(dir, 't1', CURRENT, [event(0, 'new')]);
    expect(await (await backend.open('t1', 'read')).read()).toEqual([event(0, 'new')]);
  });

  it('續接也一樣：唯讀打開留下的那筆，在新世代發佈之後不被續接拿去用', async () => {
    await writeGeneration(dir, 't1', OLDER, [event(0, 'old')]);
    const backend = store();
    expect(await (await backend.open('t1', 'read')).read()).toEqual([event(0, 'old')]);
    await writeGeneration(dir, 't1', CURRENT, [event(0, 'new'), event(1, 'new')]);
    const resumed = await backend.resume('t1');
    expect(resumed.events).toEqual([event(0, 'new'), event(1, 'new')]);
    await resumed.stored.close();
  });
});

describe('位元組額度量的是實際要讀的那個世代檔（#2115）', () => {
  it('唯讀打開與續接收到的位元組數等於世代檔的大小（含 header 行）', async () => {
    await writeGeneration(dir, 't1', OLDER, [event(0, 'a-much-longer-older-generation')]);
    const path = await writeGeneration(dir, 't1', CURRENT, EVENTS);
    const { size } = await stat(path);
    const recorded = recordingBudget();
    const backend = store({ logBudget: recorded.budget });
    await (await backend.open('t1', 'read')).read();
    const resumed = await backend.resume('t1');
    await resumed.stored.close();
    expect(recorded.reads).toEqual([size]);
    expect(recorded.holds).toEqual([size]);
  });
});

describe('續接：往挑中的世代檔續寫', () => {
  it('撕裂的尾巴從 header 行之後截：第一行原樣、讀得懂，追加接在已接受的前綴後面', async () => {
    const first = headerLine('t1');
    const path = await writeGeneration(
      dir,
      't1',
      CURRENT,
      [],
      `${first}${lines(EVENTS)}{"seq":3,"ti`,
    );
    const warnings: string[] = [];
    const backend = store({ warn: (message) => warnings.push(message) });
    const resumed = await backend.resume('t1');
    expect(resumed.events).toEqual(EVENTS);
    await resumed.stored.append([event(3)]);
    await resumed.stored.close();

    const bytes = await readFile(path, 'utf8');
    expect(bytes).toBe(`${first}${lines([...EVENTS, event(3)])}`);
    expect(warnings.join('\n')).toContain(
      `已截到第 ${Buffer.byteLength(first + lines(EVENTS))} 個位元組`,
    );
    expect(await (await store().open('t1', 'read')).read()).toEqual([...EVENTS, event(3)]);
  });

  it('續接追加之後不建出舊兩檔，舊路徑只補墓碑；再打開讀得到追加的那幾筆', async () => {
    await writeGeneration(dir, 't1', CURRENT, EVENTS);
    const resumed = await store().resume('t1');
    await resumed.stored.append([event(3), event(4)]);
    await resumed.stored.close();
    const legacy = legacyTwoFilePathsIn(dir, 't1');
    expect(await readFile(legacy.header, 'utf8')).toBe(headerLine('t1'));
    expect(existsSync(legacy.log)).toBe(false);
    expect(await (await store().open('t1', 'read')).read()).toEqual([
      ...EVENTS,
      event(3),
      event(4),
    ]);
    expect(await store().list()).toMatchObject({
      unreadable: 0,
      sessions: [{ header: { id: 't1' } }],
    });
  });

  it('世代比這一版舊：唯讀打開照讀、不發佈；續接遷成這一版的世代，來源原樣，追加進新世代', async () => {
    const path = await writeGeneration(dir, 't1', OLDER, EVENTS);
    const before = await readFile(path);
    const backend = store();
    expect(await (await backend.open('t1', 'read')).read()).toEqual(EVENTS);
    expect(existsSync(sessionPathsIn(dir, 't1').log)).toBe(false);

    const resumed = await backend.resume('t1');
    expect(resumed.events).toEqual(EVENTS);
    expect(resumed.storedFormatVersion).toBe(OLDER);
    await resumed.stored.append([event(3)]);
    await resumed.stored.close();
    expect(await readFile(path)).toEqual(before);
    // 新世代：這一版的 header 行（不記 migratedFrom：來源不是舊兩檔），舊世代的事件原樣，追加接在後面。
    expect(await readFile(sessionPathsIn(dir, 't1').log, 'utf8')).toBe(
      `${headerLine('t1', CURRENT, { eventsBeforeV58: EVENTS.length })}${lines([...EVENTS, event(3)])}`,
    );
    expect(await (await store().open('t1', 'read')).read()).toEqual([...EVENTS, event(3)]);
  });
});

describe('探世代目錄時只有「不在」那幾種錯算不在', () => {
  // 目錄名截短之後不會超過單段上限；上層目錄長到整條路徑超限才碰得到。門檻是 PATH_MAX（含結尾的 NUL）：探世代目錄的路徑
  // （上層＋120 字元）要超過，舊路徑的檔名（72 字元的基底加副檔名與暫存後綴）要進得去。
  const PATH_MAX = process.platform === 'darwin' ? 1024 : process.platform === 'linux' ? 4096 : 0;
  it.skipIf(PATH_MAX === 0)(
    '上層目錄長到探世代目錄的路徑超限（ENAMETOOLONG）：算沒有世代目錄，舊兩檔照樣拒讀（不是 ENAMETOOLONG），來源原樣，create 照樣撞名',
    async () => {
      const id = '/'.repeat(24);
      expect(sessionDirectoryName(id)).toHaveLength(120);
      let deep = dir;
      while (deep.length < PATH_MAX - 114 - 201) deep = join(deep, 'p'.repeat(200));
      deep = join(deep, 'p'.repeat(PATH_MAX - 114 - deep.length - 1));
      expect(deep.length + 1 + 120).toBeGreaterThanOrEqual(PATH_MAX);
      await mkdir(deep, { recursive: true });
      await writeTwoFile(deep, id, EVENTS);
      const backend = openJsonlSessionStore({ directory: deep, warn: () => undefined });
      const legacy = legacyTwoFilePathsIn(deep, id);
      const before = [await readFile(legacy.header), await readFile(legacy.log)];
      for (const error of [
        await errorOf(backend.open(id, 'read')),
        await errorOf(backend.resume(id)),
      ]) {
        expect(error).toBeInstanceOf(SessionFormatUnsupportedError);
      }
      expect(await backend.list()).toMatchObject({ sessions: [], unreadable: 1 });
      expect([await readFile(legacy.header), await readFile(legacy.log)]).toEqual(before);
      expect(() => backend.create(header(id))).toThrow(SessionAlreadyExistsError);
    },
  );

  it('會話目錄名的位置上是個一般檔（ENOTDIR）：算沒有世代目錄，舊兩檔照樣拒讀（不是 ENOTDIR）', async () => {
    await writeTwoFile(dir, 't1', EVENTS);
    await writeFile(join(dir, sessionDirectoryName('t1')), 'not a directory');
    expect(await errorOf(store().open('t1', 'read'))).toBeInstanceOf(SessionFormatUnsupportedError);
  });

  // root 不受目錄權限限制，擋不出 EACCES。
  it.skipIf(process.getuid?.() === 0)('會話目錄讀不了（EACCES）：照拋，不當成不在', async () => {
    await writeGeneration(dir, 't1', CURRENT, EVENTS);
    await chmod(sessionDir(dir, 't1'), 0o000);
    try {
      for (const attempt of [
        () => store().open('t1', 'read'),
        () => store().resume('t1'),
        () => store().list(),
      ]) {
        const error = await errorOf(attempt());
        expect((error as { code?: unknown }).code).toBe('EACCES');
      }
      expect(() => store().create(header('t1'))).toThrow(
        expect.objectContaining({ code: 'EACCES' }),
      );
    } finally {
      await chmod(sessionDir(dir, 't1'), 0o700);
    }
  });

  it('只有空的世代檔：續接是找不到，不留下鎖檔', async () => {
    await writeGeneration(dir, 'empty', CURRENT, [], '');
    expect(await errorOf(store().resume('empty'))).toBeInstanceOf(SessionNotFoundError);
    expect(existsSync(sessionPathsIn(dir, 'empty').lock)).toBe(false);
  });

  it('空 id：舊兩檔拒讀、撞名', async () => {
    await writeTwoFile(dir, '', EVENTS);
    expect(await errorOf(store().open('', 'read'))).toBeInstanceOf(SessionFormatUnsupportedError);
    expect(() => store().create(header(''))).toThrow(SessionAlreadyExistsError);
  });
});

describe('目錄名截短與空 id 的 ~', () => {
  it('長 id 的舊兩檔：拒讀，不在截短後的目錄名下留任何東西，create 照樣撞名', async () => {
    const id = '中'.repeat(120);
    expect(sessionDirectoryName(id)).toHaveLength(96 + 1 + 12);
    await writeTwoFile(dir, id, EVENTS);
    expect(await errorOf(store().open(id, 'read'))).toBeInstanceOf(SessionFormatUnsupportedError);
    expect(await errorOf(store().resume(id))).toBeInstanceOf(SessionFormatUnsupportedError);
    expect(existsSync(sessionPathsIn(dir, id).sessionDirectory)).toBe(false);
    expect(() => store().create(header(id))).toThrow(SessionAlreadyExistsError);
  });

  it('長 id 的世代檔在截短後的目錄名下：列表、打開、續接都讀得到，create 撞名', async () => {
    const id = '中'.repeat(120);
    await writeGeneration(dir, id, CURRENT, EVENTS);
    expect((await store().list()).sessions.map(({ header: h }) => h.id)).toEqual([id]);
    expect(await (await store().open(id, 'read')).read()).toEqual(EVENTS);
    const resumed = await store().resume(id);
    expect(resumed.events).toEqual(EVENTS);
    await resumed.stored.close();
    expect(() => store().create(header(id))).toThrow(SessionAlreadyExistsError);
  });

  it('空 id 的世代檔在 ~ 底下：列表、打開、續接都讀得到，create 撞名', async () => {
    await writeGeneration(dir, '', CURRENT, EVENTS);
    expect(sessionDir(dir, '')).toBe(join(dir, '~'));
    expect((await store().list()).sessions.map(({ header: h }) => h.id)).toEqual(['']);
    expect(await (await store().open('', 'read')).read()).toEqual(EVENTS);
    const resumed = await store().resume('');
    expect(resumed.events).toEqual(EVENTS);
    await resumed.stored.close();
    expect(() => store().create(header(''))).toThrow(SessionAlreadyExistsError);
  });

  it('空 id 的舊兩檔與 ~ 底下的世代檔並存：兩份都不列、算一份讀不懂；打開拒讀，不挑一份', async () => {
    await writeTwoFile(dir, '', EVENTS);
    await writeGeneration(dir, '', CURRENT, EVENTS);
    expect(await store().list()).toMatchObject({ sessions: [], unreadable: 1 });
    expect(await errorOf(store().open('', 'read'))).toBeInstanceOf(SessionCorruptionError);
  });
});

describe('放舊兩檔的那一層不是會話目錄', () => {
  // 空 id 與 `session.v3` 的舊日誌叫 `session.jsonl`、`session.v3.jsonl`，名字跟世代檔一樣。
  it('離線掃描往下走、那一層的每一份舊兩檔各報一份讀不懂，日誌不當成世代檔；列表、打開、create 照樣把它當成沒有', async () => {
    const run = join(dir, 'run');
    for (const id of ['', 'session.v3', 'other']) await writeTwoFile(run, id, EVENTS);
    const scanned = await readSessionLogs([dir]);
    expect(scanned.logs).toEqual([]);
    expect(scanned.unreadable.map((entry) => entry.file).sort()).toEqual(
      ['', 'other', 'session.v3'].map((id) => legacyTwoFilePathsIn(run, id).header).sort(),
    );
    expect(await store().list()).toEqual({ sessions: [], unreadable: 0, unreadableNames: [] });
    expect(await errorOf(store().open('run', 'read'))).toBeInstanceOf(SessionNotFoundError);
    expect(() => store().create(header('run'))).not.toThrow();
  });
});

describe('挑定的世代檔在讀本文之前不見了', () => {
  it('唯讀把手讀的時候報找不到，不回零顆事件，也不寫進冷讀快取', async () => {
    const path = await writeGeneration(dir, 't1', CURRENT, EVENTS);
    const backend = store();
    const opened = await backend.open('t1', 'read');
    await rm(path);
    expect(await errorOf(opened.read())).toBeInstanceOf(SessionNotFoundError);
    // 檔還不在時再讀一次照樣拋：零顆事件記進快取的話，這一次會命中它。
    expect(await errorOf(opened.read())).toBeInstanceOf(SessionNotFoundError);
    // 寫回同一個路徑之後，同一個把手讀得到內容。
    await writeGeneration(dir, 't1', CURRENT, EVENTS);
    expect(await opened.read()).toEqual(EVENTS);
  });

  it('照 id 經接縫讀本文時也報找不到', async () => {
    const path = await writeGeneration(dir, 't1', CURRENT, EVENTS);
    const entry = await readSessionEntryById(dir, 't1');
    await rm(path);
    expect(await errorOf(entry!.readBody())).toBeInstanceOf(SessionNotFoundError);
  });
});

describe('列表讀世代檔的第一行時看 signal', () => {
  it('第一行沒有換行的大檔，讀到一半取消就拋，不等讀到檔尾', async () => {
    // 稀疏檔：全是 0、沒有換行，要讀到檔尾才知道第一行沒寫完。取消排在讀第一行開始之後，每份開始前那一次看不到它。
    const path = await writeGeneration(dir, 'big', CURRENT, [], '');
    await truncate(path, 256 * 1024 * 1024);
    const controller = new AbortController();
    const listing = store().list({ signal: controller.signal });
    const timer = setTimeout(() => controller.abort(), 50);
    try {
      expect(await errorOf(listing)).toMatchObject({ name: 'AbortError' });
    } finally {
      clearTimeout(timer);
    }
  });
});
