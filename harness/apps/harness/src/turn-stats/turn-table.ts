/**
 * 每題一列的統計表：`node:sqlite` 的一個檔，加上「跟存放處對帳」與查詢。**同步、會佔住執行緒**，只在 worker 裡用（`turn-stats-worker.ts`）。
 *
 * ## 日誌是真相，這個檔隨時可以刪掉
 *
 * 版本不對、會話目錄或工作目錄換了，開檔時就整個刪掉重建；讀寫途中 SQLite 說檔壞了，拋 {@link TurnTableCorruptError}，由叫的人
 * {@link TurnTable.reset}。檔與它的附屬檔（`-wal`、`-shm`）權限都是 `0600`：表裡有提問與回答的原文，跟日誌一樣要保護。排序與暫存表放記憶體，
 * 不留暫存檔。
 *
 * ## 對帳
 *
 * 列出會話目錄與已刪除存放區，`revision` 跟上次一樣的不重讀，所以重啟之後沒變的也不重讀。一條對話一個交易，做到一半停掉也不會半新半舊。
 *
 * **只有確定不在了才刪列。** 列表沒列出來不算：空檔、第一行沒寫完的它也不列。下面這幾種都是讀不了，留著上一次的列、報出來：
 *
 * - header 或本文讀不懂、太大；本文中間有壞掉的行也算，少了行算出來的數字不對。
 * - 會話目錄或它的墓碑還在，日誌卻是空的、第一行沒寫完或不見了。
 * - 刪除紀錄點名正在搬的，與點名了卻兩邊都找不到的（存放區改了路徑）。
 * - 標著已刪除，而存放區現在不在。
 * - 會話目錄整個不在。
 *
 * 讀不了的對話，刪除標記照樣跟著它現在在哪一邊改。
 *
 * 刪除紀錄在列之前與之後各讀一次，中間變了就重列；還是不一樣，兩次點名的都不刪。
 *
 * @module
 */

import { chmodSync, closeSync, openSync, rmSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';

import {
  SessionCorruptionError,
  SessionFormatUnsupportedError,
  SessionLogTooLargeError,
  SessionNotFoundError,
} from '@nexus/core/session-files';
import type { SessionEvent, StoredSessionHeader } from '@nexus/core';
import { OTHER_TOPIC_ID, resolveTopicIds } from '@nexus/wire';
import type { TurnLabelStatus, TurnTopic } from '@nexus/wire';

import { isMissing, orIfAbsent } from '../atomic-file.js';
import { addDays, mondayOf, ZonedCalendar } from '../calendar-day.js';
import { ownerOfHeader } from '../embed/thread-owner.js';
import {
  legacyTwoFilePathsIn,
  openJsonlSessionStore,
  sessionPathsIn,
} from '../jsonl-session-store.js';
import type { JsonlSessionListing, JsonlSessionStore } from '../jsonl-session-store.js';
import { asciiLower, makeSnippet } from '../search-snippet.js';
import type { SessionLogBudget } from '../session-log-budget.js';
import { isListedThread, scanPrompts } from '../session-list.js';
import type { ThreadTitleLimits } from '../session-title.js';
import { readThreadDeletionState } from '../thread-deletion.js';
import type { ThreadDeletionState } from '../thread-deletion.js';
import { deriveTurns } from './derive-turns.js';
import type { DerivedTurn } from './derive-turns.js';
import { TURN_EXCERPT_CODE_POINTS } from './turn-stats-query.js';
import type {
  MatchedConversation,
  TurnBacklogQuery,
  TurnBacklogReady,
  TurnGroup,
  TurnGrouping,
  TurnOutcome,
  TurnOwner,
  TurnOwnerMatch,
  TurnRating,
  TurnRef,
  TurnRow,
  TurnStatsQuery,
  TurnTotals,
} from './turn-stats-query.js';

type Sqlite = typeof import('node:sqlite');

/** 表的形狀或 `derive-turns.ts` 的算法改了就加一：舊的檔整個重建。 */
const TABLE_VERSION = 2;

const SCHEMA = `
  CREATE TABLE source (sessions_dir TEXT NOT NULL, cwd TEXT NOT NULL);
  CREATE TABLE threads (
    id INTEGER PRIMARY KEY,
    thread_id TEXT NOT NULL UNIQUE,
    revision TEXT NOT NULL,
    deleted INTEGER NOT NULL,
    owner_kind TEXT NOT NULL,
    embedder TEXT,
    user_id TEXT,
    title TEXT
  );
  CREATE TABLE turns (
    id INTEGER PRIMARY KEY,
    thread INTEGER NOT NULL,
    turn_seq INTEGER NOT NULL,
    asked_at INTEGER NOT NULL,
    last_start_at INTEGER NOT NULL,
    outcome TEXT NOT NULL,
    status TEXT,
    label_source TEXT,
    topics_version INTEGER,
    rating TEXT,
    wait_ms INTEGER,
    UNIQUE (thread, turn_seq)
  );
  CREATE TABLE turn_topics (
    turn INTEGER NOT NULL,
    position INTEGER NOT NULL,
    topic TEXT NOT NULL,
    PRIMARY KEY (turn, position)
  ) WITHOUT ROWID;
  CREATE TABLE turn_text (turn INTEGER PRIMARY KEY, question TEXT NOT NULL, answer TEXT NOT NULL);
`;

/** 每一題連同對話與查詢當下的結果；`status` 只有跑完的題目才有。`:since` 之後才開跑的一律當還在跑：問在跑沒有的那一刻它可能還沒開始。 */
const TURN_VIEW = `
  SELECT id, thread, thread_id, title, turn_seq, asked_at, deleted, owner_kind, embedder, user_id, rating, wait_ms,
    label_source, topics_version, status AS raw_status, outcome,
    CASE outcome WHEN 'completed' THEN status END AS status
  FROM (
    SELECT t.id, t.thread, h.thread_id, h.title, t.turn_seq, t.asked_at, h.deleted, h.owner_kind, h.embedder, h.user_id,
      t.rating, t.wait_ms, t.label_source, t.topics_version, t.status,
      CASE t.outcome
        WHEN 'waiting' THEN 'open'
        WHEN 'unclosed' THEN
          CASE WHEN t.last_start_at >= :since OR h.thread_id IN (SELECT thread_id FROM temp.running)
            THEN 'open' ELSE 'interrupted' END
        ELSE t.outcome
      END AS outcome
    FROM turns t JOIN threads h ON h.id = t.thread
  )
`;

/** SQLite 說這個檔壞了：刪掉重建就好。 */
export class TurnTableCorruptError extends Error {
  override readonly name = 'TurnTableCorruptError';
}

const SQLITE_ERROR = 1;
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;

function isCorrupt(error: unknown): boolean {
  const { errcode: code, message } = error as Partial<Error & { errcode: number }>;
  // 版本號對、表卻不見了，一樣是這個檔不能用了。
  if (code === SQLITE_ERROR) return message?.startsWith('no such table') === true;
  return [SQLITE_CORRUPT, SQLITE_NOTADB].includes(Number(code) & 0xff);
}

/** 別的連線佔著鎖時最多等多久：不等的話，建表時剛好有人在讀就整個放棄。 */
const LOCK_WAIT_MS = 5_000;

export interface TurnTableOptions {
  /** 表的檔。 */
  readonly file: string;
  /** 這台 serve 的會話目錄（`<會話根>/<projectKey(cwd)>`）。 */
  readonly sessionsDir: string;
  /** 已刪除存放區裡同一個專案格。 */
  readonly deletedDir: string;
  /** 刪除紀錄（`thread-deletions.json`）。 */
  readonly deletionsFile: string;
  readonly projectKey: string;
  readonly cwd: string;
  readonly timeZone: string;
  /** 日誌沒記標題時當場推一個用的上限，同會話列表。 */
  readonly title: ThreadTitleLimits;
  readonly logBudget: SessionLogBudget;
  readonly warn: (message: string) => void;
}

/** 只是這一條讀不了；其餘的錯（讀不到磁碟之類）整次對帳失敗。 */
const UNREADABLE_ERRORS = [
  SessionCorruptionError,
  SessionFormatUnsupportedError,
  SessionLogTooLargeError,
];

/** 對帳做到哪：看過幾條、共幾條。 */
export type SyncProgress = (done: number, total: number) => void;

/** 查詢那一刻的外面：表答不了的。 */
export interface QueryMoment {
  readonly asOf: number;
  /** 現在可能還在跑一輪的對話。 */
  readonly running: readonly string[];
  /** 目前的主題清單。 */
  readonly topics: readonly TurnTopic[];
}

interface ThreadRecord {
  readonly id: number;
  readonly threadId: string;
  readonly revision: string;
  readonly deleted: boolean;
}

interface Source {
  readonly store: JsonlSessionStore;
  readonly header: StoredSessionHeader;
  readonly revision: string;
  readonly deleted: boolean;
}

interface Listed {
  readonly sources: ReadonlyMap<string, Source>;
  /** 列表說不懂的目錄名。 */
  readonly unreadableNames: ReadonlySet<string>;
  /** 正在搬的那一條。 */
  readonly moving: ReadonlySet<string>;
  /** 刪除紀錄點名的（含正在搬的）；`undefined` 是紀錄讀不懂，不知道點了誰。 */
  readonly named: ReadonlySet<string> | undefined;
  readonly sessionsDirExists: boolean;
  readonly deletedDirExists: boolean;
}

/** 一份日誌算出來的。 */
interface DerivedThread {
  readonly title: string | undefined;
  readonly turns: readonly DerivedTurn[];
}

/** 開檔（要的話重建）。`node:sqlite` 由叫的人載入，載不起來由它報。 */
export class TurnTable {
  readonly #sqlite: Sqlite;
  readonly #options: TurnTableOptions;
  readonly #calendar: ZonedCalendar;
  #db: DatabaseSync;
  /** 讀不了的那個版本：同一個 `revision` 不再重試，檔變了或重啟才再讀。 */
  readonly #failedRevisions = new Map<string, string>();

  constructor(sqlite: Sqlite, options: TurnTableOptions) {
    this.#sqlite = sqlite;
    this.#options = options;
    this.#calendar = new ZonedCalendar(options.timeZone);
    let db: DatabaseSync | undefined;
    try {
      db = this.#open();
      if (this.#usable(db)) {
        this.#db = db;
        return;
      }
    } catch (error) {
      if (!isCorrupt(error)) throw error;
    }
    closeQuietly(db);
    this.#db = this.#create();
  }

  /** 刪掉重建成空表。 */
  reset(): void {
    closeQuietly(this.#db);
    this.#db = this.#create();
  }

  close(): void {
    this.#db.close();
  }

  /**
   * 跟存放處對帳一次。回來時，叫之前已經落盤的都在表裡。
   *
   * @returns 讀不了的有哪幾條，見 `TurnStatsCoverage.unreadable`。
   * @throws 會話目錄在但讀不到；{@link TurnTableCorruptError}。
   */
  async sync(progress: SyncProgress = () => {}): Promise<readonly string[]> {
    let result = await this.#syncOnce(progress);
    // 列與讀之間被搬走或刪掉的，重列一次就看得到它現在在哪。
    if (result.vanished) result = await this.#syncOnce(progress);
    return result.unreadable;
  }

  async #syncOnce(
    progress: SyncProgress,
  ): Promise<{ readonly unreadable: readonly string[]; readonly vanished: boolean }> {
    const listed = await this.#list();
    const known = this.#guard(() => this.#threads());
    const unreadable = new Set<string>();
    const names = new Map<string, string>();
    for (const threadId of [...known.keys(), ...listed.moving]) {
      const { directory, tombstone } = this.#paths(this.#options.sessionsDir, threadId);
      for (const path of [directory, tombstone]) names.set(basename(path), threadId);
    }
    for (const name of listed.unreadableNames) {
      // 子代理的會話不是一條對話；目錄名裡編過的 `/` 認得出來。`.partial` 是搬到一半的副本，那一條另外算。
      if (name.includes('~002F') || name.endsWith('.partial')) continue;
      unreadable.add(names.get(name) ?? name);
    }

    let vanished = false;
    let done = 0;
    const total = listed.sources.size;
    progress(done, total);
    for (const [threadId, source] of listed.sources) {
      const record = known.get(threadId);
      if (record !== undefined) this.#mark(record, source.deleted);
      if (listed.moving.has(threadId) || this.#failedRevisions.get(threadId) === source.revision) {
        unreadable.add(threadId);
      } else if (record?.revision !== source.revision) {
        const outcome = await this.#read(threadId, source);
        if (outcome === 'vanished') vanished = true;
        if (typeof outcome === 'string') unreadable.add(threadId);
        else this.#guard(() => this.#replace(record, source, outcome));
      }
      done += 1;
      progress(done, total);
    }

    for (const record of known.values()) {
      if (listed.sources.has(record.threadId)) continue;
      const place = await this.#placeOf(record.threadId);
      if (place === undefined && this.#surelyGone(record, listed)) {
        this.#guard(() => this.#transaction(() => this.#remove(record.id)));
        continue;
      }
      unreadable.add(record.threadId);
      if (place !== undefined) this.#mark(record, place === 'deleted');
    }
    return { unreadable: [...unreadable].sort(), vanished };
  }

  /** 會話目錄與舊路徑上的墓碑。 */
  #paths(
    directory: string,
    threadId: string,
  ): { readonly directory: string; readonly tombstone: string } {
    return {
      directory: sessionPathsIn(directory, threadId).sessionDirectory,
      tombstone: legacyTwoFilePathsIn(directory, threadId).header,
    };
  }

  /** 沒列出來的那一條還留著東西的是哪一邊；兩邊都沒有就是 `undefined`。 */
  async #placeOf(threadId: string): Promise<'live' | 'deleted' | undefined> {
    const { sessionsDir, deletedDir } = this.#options;
    for (const [place, root] of [
      ['live', sessionsDir],
      ['deleted', deletedDir],
    ] as const) {
      const { directory, tombstone } = this.#paths(root, threadId);
      if ((await exists(directory)) || (await exists(tombstone))) return place;
    }
    return undefined;
  }

  #mark(record: ThreadRecord, deleted: boolean): void {
    if (record.deleted === deleted) return;
    this.#guard(() =>
      this.#db
        .prepare('UPDATE threads SET deleted = ? WHERE id = ?')
        .run(Number(deleted), record.id),
    );
  }

  /** 兩邊都沒有東西的那一條，是不是真的不在了，而不是看不到它在的地方。 */
  #surelyGone(record: ThreadRecord, listed: Listed): boolean {
    if (!listed.sessionsDirExists || listed.named === undefined) return false;
    if (listed.named.has(record.threadId)) return false;
    return !record.deleted || listed.deletedDirExists;
  }

  async #list(): Promise<Listed> {
    const { sessionsDir, deletedDir, cwd, logBudget, warn } = this.#options;
    let before = await this.#deletions();
    for (let attempt = 0; ; attempt += 1) {
      const live = openJsonlSessionStore({ directory: sessionsDir, logBudget, warn });
      const listing = await live.list();
      const deleted = await listDeleted(deletedDir, this.#options);
      const after = await this.#deletions();
      if (JSON.stringify(before) !== JSON.stringify(after) && attempt === 0) {
        before = after;
        continue;
      }
      const sources = new Map<string, Source>();
      const add = (store: JsonlSessionStore, from: JsonlSessionListing, isDeleted: boolean) => {
        for (const { header, revision } of from.sessions) {
          if (!isListedThread(header, cwd) || sources.has(header.id)) continue;
          sources.set(header.id, { store, header, revision, deleted: isDeleted });
        }
      };
      add(live, listing, false);
      if (deleted !== undefined) add(deleted.store, deleted.listing, true);
      const states = [before, after].filter((state) => state !== undefined);
      return {
        sources,
        unreadableNames: new Set([
          ...listing.unreadableNames,
          ...(deleted?.listing.unreadableNames ?? []),
        ]),
        moving: new Set(states.flatMap((state) => this.#movingIn(state))),
        named:
          states.length === 2
            ? new Set(states.flatMap((state) => this.#namedIn(state)))
            : undefined,
        sessionsDirExists: await exists(sessionsDir),
        deletedDirExists: deleted !== undefined,
      };
    }
  }

  /** 現在的刪除紀錄；讀不懂回 `undefined`，這時只憑檔在哪裡判斷刪了沒。 */
  async #deletions(): Promise<ThreadDeletionState | undefined> {
    return readThreadDeletionState(this.#options.deletionsFile).catch((error: unknown) => {
      this.#options.warn(`刪除紀錄讀不了，找不到的對話先留著：${String(error)}`);
      return undefined;
    });
  }

  #movingIn({ intent }: ThreadDeletionState): string[] {
    return intent?.projectKey === this.#options.projectKey ? [intent.threadId] : [];
  }

  #namedIn(state: ThreadDeletionState): string[] {
    const deleted = state.deleted.filter(
      (record) => record.projectKey === this.#options.projectKey,
    );
    return [...this.#movingIn(state), ...deleted.map((record) => record.threadId)];
  }

  async #read(
    threadId: string,
    source: Source,
  ): Promise<DerivedThread | 'unreadable' | 'vanished'> {
    let events: readonly SessionEvent[];
    try {
      events = await (await source.store.open(threadId, 'read')).read({ salvage: true });
    } catch (error) {
      if (error instanceof SessionNotFoundError) return 'vanished';
      if (!UNREADABLE_ERRORS.some((kind) => error instanceof kind)) throw error;
      return this.#fail(threadId, source, error);
    }
    // `salvage` 撿得回沒寫完的最後一行，也會默默略過中間壞掉的行；後者少了事件，算出來的不能用。
    const gap = events.findIndex((event, index) => event.seq !== index);
    if (gap >= 0) return this.#fail(threadId, source, `第 ${String(gap)} 顆事件不見了`);
    try {
      return { title: scanPrompts(events, this.#options.title).title, turns: deriveTurns(events) };
    } catch (error) {
      // 本文只驗過事件的外框，`data` 形狀不對會在這裡拋。
      return this.#fail(threadId, source, error);
    }
  }

  #fail(threadId: string, source: Source, why: unknown): 'unreadable' {
    this.#failedRevisions.set(threadId, source.revision);
    this.#options.warn(`對話 "${threadId}" 讀不了，沿用上一次的統計：${String(why)}`);
    return 'unreadable';
  }

  #replace(record: ThreadRecord | undefined, source: Source, derived: DerivedThread): void {
    const { header, revision, deleted } = source;
    const owner = ownerOf(header);
    this.#transaction(() => {
      if (record !== undefined) this.#remove(record.id);
      const thread = this.#db
        .prepare(
          'INSERT INTO threads (thread_id, revision, deleted, owner_kind, embedder, user_id, title) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          header.id,
          revision,
          Number(deleted),
          owner.kind,
          owner.kind === 'embed' ? owner.embedder : null,
          owner.kind === 'none' ? null : owner.userId,
          derived.title === undefined ? null : storable(derived.title),
        ).lastInsertRowid;
      const insertTurn = this.#db.prepare(
        `INSERT INTO turns (thread, turn_seq, asked_at, last_start_at, outcome, status, label_source, topics_version, rating, wait_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertTopic = this.#db.prepare(
        'INSERT INTO turn_topics (turn, position, topic) VALUES (?, ?, ?)',
      );
      const insertText = this.#db.prepare(
        'INSERT INTO turn_text (turn, question, answer) VALUES (?, ?, ?)',
      );
      for (const turn of derived.turns) {
        const id = insertTurn.run(
          thread,
          turn.turnSeq,
          turn.askedAt,
          turn.lastStartAt,
          turn.outcome,
          turn.label?.status ?? null,
          turn.label?.source ?? null,
          turn.label?.topicsVersion ?? null,
          turn.rating ?? null,
          turn.waitMs,
        ).lastInsertRowid;
        turn.label?.topics.forEach((topic, position) => insertTopic.run(id, position, topic));
        insertText.run(id, storable(turn.question), storable(turn.answer));
      }
    });
  }

  #remove(thread: number): void {
    const turns = 'SELECT id FROM turns WHERE thread = ?';
    // 刪掉的列號之後可能給別題用。
    this.#db.prepare(`DELETE FROM temp.scanned WHERE turn IN (${turns})`).run(thread);
    this.#db.prepare(`DELETE FROM turn_text WHERE turn IN (${turns})`).run(thread);
    this.#db.prepare(`DELETE FROM turn_topics WHERE turn IN (${turns})`).run(thread);
    this.#db.prepare('DELETE FROM turns WHERE thread = ?').run(thread);
    this.#db.prepare('DELETE FROM threads WHERE id = ?').run(thread);
  }

  /**
   * 先掃關鍵字：把符合其他條件的題目命中沒有記在 `scan` 底下，之後的 {@link select} 帶同一個 `scan` 就不必再掃。掃完之後才進表的題目、
   * 或那時還不符合其他條件的，由 `select` 自己掃，所以結果跟沒先掃過一樣。用完要 {@link forget}。
   */
  scan(scan: number, query: TurnStatsQuery & { filter: { keyword: string } }, moment: QueryMoment) {
    this.#guard(() => {
      this.#enter(moment);
      const { conditions } = this.#where(query, moment);
      const hit = keywordHit(conditions, query.filter.keyword);
      this.#db
        .prepare(
          `INSERT INTO temp.scanned (scan, turn, hit)
             SELECT ${conditions.bind(scan)}, v.id, ${hit} FROM (${TURN_VIEW}) v WHERE ${conditions.sql()}`,
        )
        .run({ ':since': sinceOf(moment), ...conditions.values });
    });
  }

  /** 丟掉 {@link scan} 記的。 */
  forget(scan: number): void {
    this.#db.prepare('DELETE FROM temp.scanned WHERE scan = ?').run(scan);
  }

  /** 關鍵字以外的條件。 */
  #where(
    { filter, scope }: TurnStatsQuery,
    moment: QueryMoment,
  ): { readonly conditions: Conditions; readonly inScope: string; readonly countOutside: boolean } {
    const conditions = new Conditions();
    const inScope = scope === undefined ? '1' : conditions.owners(scope);
    // 有關鍵字或指名使用者時，範圍外連數都不數：那個數字會洩漏別人寫過什麼。
    const countOutside =
      scope !== undefined &&
      filter.keyword === undefined &&
      !(filter.owners ?? []).some((owner) => owner.kind !== 'none' && owner.userId !== undefined);
    if (!countOutside) conditions.add(inScope);
    conditions.add(
      `asked_at < ${conditions.bind(Math.min(filter.askedBefore ?? moment.asOf, moment.asOf))}`,
    );
    if (filter.from !== undefined) {
      conditions.add(`asked_at >= ${conditions.bind(this.#calendar.startOf(filter.from))}`);
    }
    if (filter.to !== undefined) {
      const end = this.#calendar.startOf(addDays(filter.to, 1));
      conditions.add(`asked_at < ${conditions.bind(end)}`);
    }
    if (filter.owners !== undefined) conditions.add(conditions.owners(filter.owners));
    if (filter.outcomes !== undefined) conditions.oneOf('outcome', filter.outcomes);
    if (filter.statuses !== undefined) conditions.oneOf('status', filter.statuses);
    if (filter.ratings !== undefined) conditions.oneOf('rating', filter.ratings);
    if (filter.labeled !== undefined) {
      conditions.add(`raw_status IS ${filter.labeled ? 'NOT ' : ''}NULL`);
    }
    if (filter.topics !== undefined) {
      const wanted = resolveTopicIds(moment.topics, filter.topics);
      const list = wanted.map((topic) => conditions.bind(topic)).join(', ');
      conditions.add(
        `EXISTS (SELECT 1 FROM turn_topics p JOIN temp.topic_now n ON n.raw = p.topic
           WHERE p.turn = v.id AND n.topic IN (${list}))`,
      );
    }
    return { conditions, inScope, countOutside };
  }

  /**
   * 查一次：題數、分組與第一批的列都從同一份命中算。
   *
   * @param scan - 先掃過的那一次（{@link scan}）。
   */
  select(
    query: TurnStatsQuery,
    moment: QueryMoment,
    scan?: number,
  ): {
    readonly totals: TurnTotals;
    readonly groups: Partial<Record<TurnGrouping, readonly TurnGroup[]>>;
    readonly conversations: readonly MatchedConversation[];
    readonly rows: readonly TurnRow[];
    readonly outOfScopeTurns?: number;
  } {
    return this.#guard(() => {
      const { filter } = query;
      this.#enter(moment);
      const { conditions, inScope, countOutside } = this.#where(query, moment);
      if (filter.keyword !== undefined) {
        const hit = keywordHit(conditions, filter.keyword);
        conditions.add(
          scan === undefined
            ? hit
            : `coalesce((SELECT hit FROM temp.scanned s
                 WHERE s.scan = ${conditions.bind(scan)} AND s.turn = v.id), ${hit})`,
        );
      }
      this.#db.exec('DROP TABLE IF EXISTS temp.hits');
      this.#db
        .prepare(
          `CREATE TEMP TABLE hits AS
             SELECT v.*, ${inScope} AS in_scope FROM (${TURN_VIEW}) v
             WHERE ${conditions.sql()}`,
        )
        .run({ ':since': sinceOf(moment), ...conditions.values });
      const outside = countOutside
        ? (this.#db.prepare('SELECT count(*) AS n FROM temp.hits WHERE NOT in_scope').get() as {
            n: number;
          })
        : undefined;
      if (outside !== undefined) this.#db.exec('DELETE FROM temp.hits WHERE NOT in_scope');

      const conversations = this.#conversations();
      const first = conversations.slice(0, query.firstConversations ?? 0);
      const groups: Partial<Record<TurnGrouping, readonly TurnGroup[]>> = {};
      for (const grouping of query.groupBy ?? []) groups[grouping] = this.#groups(grouping);
      const result = {
        totals: this.#totals(),
        groups,
        conversations,
        rows: this.#rows(
          first.flatMap(({ threadId, turnSeqs }) =>
            turnSeqs.map((turnSeq) => ({ threadId, turnSeq })),
          ),
          filter.keyword,
          moment,
        ),
        ...(outside !== undefined && { outOfScopeTurns: outside.n }),
      };
      this.#db.exec('DROP TABLE temp.hits');
      return result;
    });
  }

  /** 照指名的拿列；不在的略過。 */
  rows(
    refs: readonly TurnRef[],
    keyword: string | undefined,
    moment: QueryMoment,
  ): readonly TurnRow[] {
    return this.#guard(() => {
      this.#enter(moment);
      return this.#rows(refs, keyword, moment);
    });
  }

  /**
   * 該貼標籤的題目，見 `TurnBacklogReady`。
   *
   * @param unreadable - 日誌現在讀不了的對話。
   */
  backlog(
    { from, to, addedVersion }: TurnBacklogQuery,
    unreadable: readonly string[],
    moment: QueryMoment,
  ): Omit<TurnBacklogReady, 'state'> {
    return this.#guard(() => {
      this.#enter(moment);
      const rows = this.#db
        .prepare(
          `SELECT thread_id, turn_seq, deleted, outcome, raw_status IS NULL AS unlabeled
             FROM (${TURN_VIEW}) v
             WHERE asked_at >= :from AND asked_at < :to
               AND (raw_status IS NULL OR (label_source = 'model' AND topics_version < :added
                 AND EXISTS (SELECT 1 FROM turn_topics p
                   WHERE p.turn = v.id AND p.position = 0 AND p.topic = :other)))
             ORDER BY asked_at DESC, thread_id`,
        )
        .all({
          ':since': sinceOf(moment),
          ':from': from ?? Number.MIN_SAFE_INTEGER,
          ':to': Math.min(to ?? moment.asOf, moment.asOf),
          ':added': addedVersion ?? 0,
          ':other': OTHER_TOPIC_ID,
        }) as {
        thread_id: string;
        turn_seq: number;
        deleted: number;
        outcome: TurnOutcome;
        unlabeled: number;
      }[];
      const broken = new Set(unreadable);
      const counts = { unlabeled: 0, relabel: 0, deleted: 0, open: 0, unreadable: 0 };
      const sendable = rows.filter((row) => {
        const kind =
          row.deleted === 1
            ? 'deleted'
            : row.outcome === 'open'
              ? 'open'
              : broken.has(row.thread_id)
                ? 'unreadable'
                : row.unlabeled === 1
                  ? 'unlabeled'
                  : 'relabel';
        counts[kind] += 1;
        return kind === 'unlabeled' || kind === 'relabel';
      });
      return { conversations: byConversation(sendable), ...counts };
    });
  }

  /** 把這一刻在跑的對話與主題的合併放進暫存表。 */
  #enter({ running, topics }: QueryMoment): void {
    this.#db.exec('DELETE FROM temp.running; DELETE FROM temp.topic_now;');
    const insert = this.#db.prepare('INSERT OR IGNORE INTO temp.running (thread_id) VALUES (?)');
    for (const threadId of running) insert.run(threadId);
    const now = this.#db.prepare('INSERT INTO temp.topic_now (raw, topic) VALUES (?, ?)');
    const raws = this.#db.prepare('SELECT DISTINCT topic FROM turn_topics').all() as {
      topic: string;
    }[];
    for (const { topic } of raws) now.run(topic, resolveTopicIds(topics, [topic])[0]!);
  }

  #totals(): TurnTotals {
    const row = this.#db
      .prepare(
        `SELECT count(*) AS turns, count(DISTINCT thread) AS conversations, ${USERS},
           count(*) FILTER (WHERE owner_kind = 'none') AS unattributed,
           count(*) FILTER (WHERE outcome = 'completed') AS completed,
           count(*) FILTER (WHERE outcome = 'failed') AS failed,
           count(*) FILTER (WHERE outcome = 'interrupted') AS interrupted,
           count(*) FILTER (WHERE outcome = 'open') AS open,
           count(*) FILTER (WHERE status = 'answered') AS answered,
           count(*) FILTER (WHERE status = 'partial') AS partial,
           count(*) FILTER (WHERE status = 'unanswered') AS unanswered,
           count(*) FILTER (WHERE raw_status IS NULL) AS unlabeled,
           count(*) FILTER (WHERE rating = 'positive') AS positive,
           count(*) FILTER (WHERE rating = 'negative') AS negative
         FROM temp.hits`,
      )
      .get() as Record<string, number>;
    const n = (name: string): number => row[name]!;
    return {
      turns: n('turns'),
      conversations: n('conversations'),
      users: { accounts: n('accounts'), embeds: n('embeds') },
      unattributedTurns: n('unattributed'),
      outcomes: {
        completed: n('completed'),
        failed: n('failed'),
        interrupted: n('interrupted'),
        open: n('open'),
      },
      statuses: {
        answered: n('answered'),
        partial: n('partial'),
        unanswered: n('unanswered'),
      },
      unlabeledTurns: n('unlabeled'),
      ratings: { positive: n('positive'), negative: n('negative') },
      medianWaitMs: this.#medianWait(),
    };
  }

  #medianWait(): number | null {
    const waits = (
      this.#db
        .prepare('SELECT wait_ms AS ms FROM temp.hits WHERE wait_ms IS NOT NULL ORDER BY wait_ms')
        .all() as { ms: number }[]
    ).map(({ ms }) => ms);
    if (waits.length === 0) return null;
    const middle = waits.length >> 1;
    return waits.length % 2 === 1 ? waits[middle]! : (waits[middle - 1]! + waits[middle]!) / 2;
  }

  #groups(grouping: TurnGrouping): readonly TurnGroup[] {
    const [key, from, order] =
      grouping === 'topic'
        ? [
            'n.topic',
            // 併到同一個主題的兩個標籤，一題只算一次。
            `(SELECT DISTINCT h.*, n.topic FROM temp.hits h
                JOIN turn_topics p ON p.turn = h.id JOIN temp.topic_now n ON n.raw = p.topic) n`,
            'turns DESC, key',
          ]
        : [`${grouping}_of(asked_at)`, 'temp.hits', 'key'];
    const rows = this.#db
      .prepare(
        `SELECT ${key} AS key, count(*) AS turns, ${USERS},
           count(*) FILTER (WHERE status = 'unanswered') AS unanswered
         FROM ${from} GROUP BY 1 ORDER BY ${order}`,
      )
      .all() as {
      key: string;
      turns: number;
      accounts: number;
      embeds: number;
      unanswered: number;
    }[];
    return rows.map(({ accounts, embeds, ...rest }) => ({ ...rest, users: { accounts, embeds } }));
  }

  #conversations(): readonly MatchedConversation[] {
    const rows = this.#db
      .prepare('SELECT thread_id, turn_seq FROM temp.hits ORDER BY asked_at DESC, thread_id')
      .all() as { thread_id: string; turn_seq: number }[];
    return byConversation(rows);
  }

  #rows(refs: readonly TurnRef[], keyword: string | undefined, moment: QueryMoment): TurnRow[] {
    const select = this.#db.prepare(
      `SELECT v.*, x.question${keyword === undefined ? '' : ', x.answer'} FROM (${TURN_VIEW}) v
         JOIN turn_text x ON x.turn = v.id WHERE v.thread_id = :thread AND v.turn_seq = :seq`,
    );
    const topicsOf = this.#db.prepare(
      'SELECT topic FROM turn_topics WHERE turn = ? ORDER BY position',
    );
    return refs.flatMap(({ threadId, turnSeq }) => {
      const row = select.get({
        ':since': sinceOf(moment),
        ':thread': threadId,
        ':seq': turnSeq,
      }) as TurnViewRow | undefined;
      return row === undefined ? [] : [rowOf(row, topicsOf, keyword, moment.topics)];
    });
  }

  #threads(): Map<string, ThreadRecord> {
    const rows = this.#db.prepare('SELECT id, thread_id, revision, deleted FROM threads').all() as {
      id: number;
      thread_id: string;
      revision: string;
      deleted: number;
    }[];
    return new Map(
      rows.map(({ id, thread_id: threadId, revision, deleted }) => [
        threadId,
        { id, threadId, revision, deleted: deleted === 1 },
      ]),
    );
  }

  #transaction(work: () => void): void {
    this.#db.exec('BEGIN');
    try {
      work();
      this.#db.exec('COMMIT');
    } catch (error) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // 有些錯 SQLite 自己已經退掉了。
      }
      throw error;
    }
  }

  #guard<T>(work: () => T): T {
    try {
      return work();
    } catch (error) {
      if (!isCorrupt(error)) throw error;
      throw new TurnTableCorruptError(`統計表壞了：${String(error)}`, { cause: error });
    }
  }

  #create(): DatabaseSync {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      rmSync(`${this.#options.file}${suffix}`, { force: true });
    }
    const db = this.#open();
    const { sessionsDir, cwd } = this.#options;
    db.exec(`BEGIN; ${SCHEMA} PRAGMA user_version = ${String(TABLE_VERSION)}; COMMIT;`);
    db.prepare('INSERT INTO source (sessions_dir, cwd) VALUES (?, ?)').run(sessionsDir, cwd);
    return db;
  }

  #open(): DatabaseSync {
    const { file } = this.#options;
    // 先以 `0600` 建好，SQLite 才開得到；附屬檔的權限跟著主檔。
    closeSync(openSync(file, 'a', 0o600));
    chmodSync(file, 0o600);
    const db = new this.#sqlite.DatabaseSync(file, { timeout: LOCK_WAIT_MS });
    try {
      // 斷電最多丟最後幾個交易，下一次對帳就補回來。
      db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;
        CREATE TEMP TABLE running (thread_id TEXT PRIMARY KEY) WITHOUT ROWID;
        CREATE TEMP TABLE scanned (scan INTEGER, turn INTEGER, hit INTEGER NOT NULL, PRIMARY KEY (scan, turn)) WITHOUT ROWID;
        CREATE TEMP TABLE topic_now (raw TEXT PRIMARY KEY, topic TEXT NOT NULL) WITHOUT ROWID;`);
      const day = (at: SQLInputValue): string => this.#calendar.dayOf(Number(at));
      const options = { deterministic: true };
      db.function('day_of', options, day);
      db.function('week_of', options, (at) => mondayOf(day(at)));
      db.function('month_of', options, (at) => `${day(at).slice(0, 7)}-01`);
    } catch (error) {
      closeQuietly(db);
      throw error;
    }
    return db;
  }

  /** 這個檔是不是這一版、這個會話目錄的。 */
  #usable(db: DatabaseSync): boolean {
    const { user_version: version } = db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    if (version !== TABLE_VERSION) return false;
    const source = db.prepare('SELECT sessions_dir, cwd FROM source').get() as
      { sessions_dir: string; cwd: string } | undefined;
    return source?.sessions_dir === this.#options.sessionsDir && source.cwd === this.#options.cwd;
  }
}

/** 照對話收成一組，對話的先後照第一次出現，題目由小到大。 */
function byConversation(
  rows: readonly { readonly thread_id: string; readonly turn_seq: number }[],
): readonly MatchedConversation[] {
  const seqs = new Map<string, number[]>();
  for (const row of rows) {
    const own = seqs.get(row.thread_id);
    if (own === undefined) seqs.set(row.thread_id, [row.turn_seq]);
    else own.push(row.turn_seq);
  }
  return [...seqs].map(([threadId, turnSeqs]) => ({
    threadId,
    turnSeqs: turnSeqs.sort((a, b) => a - b),
  }));
}

/** 不重複的使用者。嵌入身分要嵌入方與使用者代號都一樣才是同一人。 */
const USERS = `count(DISTINCT CASE owner_kind WHEN 'account' THEN user_id END) AS accounts,
  count(DISTINCT CASE owner_kind WHEN 'embed' THEN json_array(embedder, user_id) END) AS embeds`;

/** 問「在跑沒有」與讀日誌之間差的那一下，前台又可能晚一點才聽到開跑。 */
const RUNNING_SLACK_MS = 1_000;

function sinceOf(moment: QueryMoment): number {
  return moment.asOf - RUNNING_SLACK_MS;
}

interface TurnViewRow {
  readonly id: number;
  readonly thread_id: string;
  readonly title: string | null;
  readonly turn_seq: number;
  readonly asked_at: number;
  readonly deleted: number;
  readonly owner_kind: TurnOwner['kind'];
  readonly embedder: string | null;
  readonly user_id: string | null;
  readonly outcome: TurnOutcome;
  readonly raw_status: TurnLabelStatus | null;
  readonly label_source: 'model' | 'correction' | null;
  readonly topics_version: number | null;
  readonly rating: TurnRating | null;
  readonly wait_ms: number | null;
  readonly question: string;
  readonly answer?: string;
}

function rowOf(
  row: TurnViewRow,
  topicsOf: StatementSync,
  keyword: string | undefined,
  topics: readonly TurnTopic[],
): TurnRow {
  const match = keyword === undefined ? undefined : matchIn(row, keyword);
  return {
    threadId: row.thread_id,
    turnSeq: row.turn_seq,
    ...(row.title !== null && { title: row.title }),
    askedAt: row.asked_at,
    owner:
      row.owner_kind === 'account'
        ? { kind: 'account', userId: row.user_id! }
        : row.owner_kind === 'embed'
          ? { kind: 'embed', embedder: row.embedder!, userId: row.user_id! }
          : { kind: 'none' },
    deleted: row.deleted === 1,
    outcome: row.outcome,
    ...(row.raw_status !== null && {
      label: {
        topics: resolveTopicIds(
          topics,
          (topicsOf.all(row.id) as { topic: string }[]).map(({ topic }) => topic),
        ),
        status: row.raw_status,
        source: row.label_source!,
        topicsVersion: row.topics_version!,
      },
    }),
    ...(row.rating !== null && { rating: row.rating }),
    waitMs: row.wait_ms,
    question: excerpt(row.question, 0),
    ...(match !== undefined && { match }),
  };
}

function matchIn(row: TurnViewRow, keyword: string): TurnRow['match'] {
  const wanted = asciiLower(keyword);
  for (const field of ['question', 'answer'] as const) {
    const text = row[field] ?? '';
    const at = asciiLower(text).indexOf(wanted);
    if (at >= 0) return { field, snippet: excerpt(text, at) };
  }
  return undefined;
}

/** 從 `at`（code unit）附近截一段，換行換成空白。 */
function excerpt(text: string, at: number): string {
  return makeSnippet(
    text.replace(/\s/gu, ' '),
    Array.from(text.slice(0, at)).length,
    TURN_EXCERPT_CODE_POINTS,
  );
}

/**
 * 這一題的提問或回答裡有沒有關鍵字。相關子查詢排在便宜的條件之後才跑，只掃其他條件都符合的題目；提問裡有就不必掃回答，SQLite 的 `OR`
 * 在這個位置兩邊都會算。
 */
function keywordHit(conditions: Conditions, keyword: string): string {
  const pattern = conditions.bind(`%${keyword.replace(/[%_\\]/gu, '\\$&')}%`);
  return `(SELECT CASE WHEN question LIKE ${pattern} ESCAPE '\\' THEN 1 ELSE answer LIKE ${pattern} ESCAPE '\\' END
     FROM turn_text x WHERE x.turn = v.id)`;
}

/** 一組 AND 起來的條件與它們綁的值。 */
class Conditions {
  readonly values: Record<string, SQLInputValue> = {};
  readonly #terms: string[] = [];
  #next = 0;

  bind(value: SQLInputValue): string {
    const name = `:p${String(this.#next)}`;
    this.#next += 1;
    this.values[name] = value;
    return name;
  }

  add(term: string): void {
    this.#terms.push(term);
  }

  oneOf(column: string, values: readonly string[]): void {
    this.add(`${column} IN (${values.map((value) => this.bind(value)).join(', ')})`);
  }

  /**
   * 擁有者是其中一個。空的是一個都不是。指名的帳號收成一個 JSON 參數：買方管理員的範圍是每一個一般使用者帳號，
   * 一個帳號一個 `OR` 的話，一千個就超過 SQLite 的運算式深度上限。
   */
  owners(matches: readonly TurnOwnerMatch[]): string {
    const accounts: string[] = [];
    const terms: string[] = [];
    for (const match of matches) {
      if (match.kind === 'account' && match.userId !== undefined) {
        accounts.push(match.userId);
        continue;
      }
      const parts = [`owner_kind = ${this.bind(match.kind)}`];
      if (match.kind === 'embed' && match.embedder !== undefined) {
        parts.push(`embedder = ${this.bind(match.embedder)}`);
      }
      if (match.kind === 'embed' && match.userId !== undefined) {
        parts.push(`user_id = ${this.bind(match.userId)}`);
      }
      terms.push(`(${parts.join(' AND ')})`);
    }
    if (accounts.length > 0) {
      const ids = this.bind(JSON.stringify(accounts));
      terms.push(`(owner_kind = 'account' AND user_id IN (SELECT value FROM json_each(${ids})))`);
    }
    return terms.length === 0 ? '0' : `(${terms.join(' OR ')})`;
  }

  sql(): string {
    return this.#terms.join(' AND ');
  }
}

function ownerOf(header: StoredSessionHeader): TurnOwner {
  const owner = ownerOfHeader(header);
  if (owner === undefined) return { kind: 'none' };
  return owner.kind === 'account'
    ? { kind: 'account', userId: owner.userId }
    : { kind: 'embed', embedder: owner.embedder, userId: owner.userId };
}

/** SQLite 的字串函式遇到 NUL 就停，後面的會搜不到。 */
function storable(text: string): string {
  return text.replaceAll('\0', '\uFFFD');
}

async function listDeleted(
  directory: string,
  { logBudget, warn }: Pick<TurnTableOptions, 'logBudget' | 'warn'>,
): Promise<
  { readonly store: JsonlSessionStore; readonly listing: JsonlSessionListing } | undefined
> {
  try {
    if (!(await exists(directory))) return undefined;
    const store = openJsonlSessionStore({ directory, logBudget, warn });
    return { store, listing: await store.list() };
  } catch (error) {
    warn(`已刪除存放區讀不到，那裡的對話先留著上一次的統計：${String(error)}`);
    return undefined;
  }
}

async function exists(path: string): Promise<boolean> {
  return orIfAbsent(async () => (await stat(path), true), isMissing, false);
}

function closeQuietly(db: DatabaseSync | undefined): void {
  try {
    db?.close();
  } catch {
    // 檔壞了關不乾淨也一樣要刪。
  }
}
