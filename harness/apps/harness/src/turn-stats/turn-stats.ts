/**
 * 統計表的前台那一側：開 worker、背景先整理、把查詢送過去。介面見 `turn-stats-query.ts`，表見 `turn-table.ts`。
 *
 * ## 一次查詢的順序
 *
 * 記下時刻與哪幾條在跑 → 請對話把還沒落盤的寫出去（最多等 {@link STATS_FLUSH_TIMEOUT_MS}）→ 對帳 → 再記一次哪幾條在跑 → 查。
 * 有關鍵字的，等落盤的同時先掃表裡已經有的文字（`TurnTable.scan`）：查詢的時間多半花在這裡，落盤的時限又一樣長短，疊起來才趕得上 1.5 秒。
 *
 * 在跑沒有前後各記一次、取聯集：一題在讀日誌之後才收尾，讀到的還是沒收尾，只看後面那次會把它當成中斷。
 *
 * 同時來的查詢共用對帳：正在跑的那一次可能早於這次落盤，所以排下一次，之後到的都等那一次。
 *
 * ## worker 死了
 *
 * 記一行，當下的查詢回 `failed`，下一次查詢重開、重新整理。資料都在日誌與表裡，沒有東西會丟。
 *
 * @module
 */

import { extname } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import { constrainedMemory } from 'node:process';
import { totalmem } from 'node:os';

import type { TurnTopic } from '@nexus/wire';

import { isCalendarDate } from '../calendar-day.js';
import { TurnStatsQueryError } from './turn-stats-query.js';
import type {
  TurnBacklogQuery,
  TurnBacklogReady,
  TurnRef,
  TurnRowsReady,
  TurnStats,
  TurnStatsBuilding,
  TurnStatsCoverage,
  TurnStatsFilter,
  TurnStatsQuery,
  TurnStatsReady,
  TurnStatsUnavailable,
} from './turn-stats-query.js';
import type { QueryMoment } from './turn-table.js';
import type {
  TurnStatsMessage,
  TurnStatsReplies,
  TurnStatsRequest,
  TurnStatsWorkerData,
} from './turn-stats-worker.js';

/** 查詢前請對話落盤最多等多久。比側欄搜尋的短：整個查詢要在 1.5 秒內回來。 */
export const STATS_FLUSH_TIMEOUT_MS = 300;

/** 表在 harness home 底下的檔名。 */
export const TURN_STATS_FILE = 'turn-stats.sqlite';

/** 關鍵字最多幾個 UTF-16 code unit，同側欄搜尋。 */
const KEYWORD_MAX_LENGTH = 500;

const MIB = 1024 * 1024;

/**
 * worker 的 heap 上限：記憶體的四分之一，256 MiB 到 1 GiB。
 *
 * @param limit - 容器給的記憶體上限；0 是沒有，也可能大過整台機器。
 */
export function workerHeapMiB(limit = constrainedMemory(), total = totalmem()): number {
  const memory = limit > 0 ? Math.min(limit, total) : total;
  return Math.round(Math.min(1024, Math.max(256, memory / 4 / MIB)));
}

/** 對話那一側：前台自己跑對話，或問各條的對話行程。 */
export interface TurnStatsThreads {
  /**
   * 請每條活著的對話把還沒落盤的寫出去。
   *
   * @returns 沒在時限內寫完的有幾條。不拋。
   */
  flush(timeoutMs: number): Promise<number>;
  /** 現在可能有一輪在跑的對話；不確定的也算。 */
  running(): readonly string[];
}

/** 對話就跑在這個行程裡（`single`）的那一種。 */
export function localStatsThreads(handler: {
  liveThreads(): readonly { readonly threadId: string }[];
  flushThread(threadId: string): Promise<void>;
  runningThreads(): readonly string[];
}): TurnStatsThreads {
  return {
    flush: async (timeoutMs) => {
      const threadIds = handler.liveThreads().map(({ threadId }) => threadId);
      let unflushed = threadIds.length;
      const all = Promise.allSettled(
        threadIds.map(async (threadId) => {
          await handler.flushThread(threadId);
          unflushed -= 1;
        }),
      );
      const timer = new AbortController();
      await Promise.race([
        all,
        setTimeout(timeoutMs, undefined, { signal: timer.signal }).catch(() => undefined),
      ]);
      timer.abort();
      return unflushed;
    },
    running: () => handler.runningThreads(),
  };
}

export interface TurnStatsOptions {
  /** 表與它要讀的路徑。沒開落盤就沒有東西可算，整格省略。 */
  readonly table?: TurnStatsWorkerData;
  readonly timeZone: string;
  readonly threads: TurnStatsThreads;
  /** 目前的主題清單；拋了這次查詢就回 `failed`，不拿沒換過的標籤充數。 */
  readonly topics: () => Promise<readonly TurnTopic[]>;
  readonly warn: (message: string) => void;
  readonly now?: () => number;
}

const FAILED: TurnStatsUnavailable = { state: 'unavailable', reason: 'failed' };

/** worker 說表壞了、已經清空，還沒重新對帳。 */
class TableRebuiltError extends Error {}

interface Pending {
  readonly resolve: (value: never) => void;
  readonly reject: (error: Error) => void;
}

/** 一個活著的 worker 與它手上的事。 */
interface Session {
  readonly worker: Worker;
  readonly pending: Map<number, Pending>;
  ready: boolean;
  progress: { readonly done: number; readonly total: number } | undefined;
  running: Promise<readonly string[]> | undefined;
  queued: Promise<readonly string[]> | undefined;
}

export class TurnStatsService implements TurnStats {
  readonly #options: TurnStatsOptions;
  #session: Session | undefined;
  #nextId = 0;
  /** 上一次整理沒成功：重試的期間回 `failed`，不回「整理中」。 */
  #broken = false;
  #closed = false;

  constructor(options: TurnStatsOptions) {
    this.#options = options;
  }

  /** 開始在背景整理；已經在整理或整理好了就什麼都不做。 */
  start(): void {
    const { table } = this.#options;
    if (table === undefined || this.#closed || this.#session !== undefined) return;
    this.#prepare(this.#spawn(table));
  }

  /** 收掉 worker；做到一半的對帳停在上一條，下次接著做。冪等。 */
  async close(): Promise<void> {
    this.#closed = true;
    const session = this.#session;
    if (session === undefined) return;
    this.#drop(session, new Error('統計表已經關掉了'));
    await session.worker.terminate();
  }

  async query(
    query: TurnStatsQuery,
  ): Promise<TurnStatsReady | TurnStatsBuilding | TurnStatsUnavailable> {
    const checked = { ...query, filter: checkFilter(query.filter) };
    const { firstConversations = 0 } = query;
    if (!Number.isSafeInteger(firstConversations) || firstConversations < 0)
      throw new TurnStatsQueryError('第一批的對話數要是 0 以上的整數。');
    return this.#answer(
      async (session, moment, coverage, scan) => ({
        state: 'ready',
        ...coverage,
        ...(await this.#call(session, { op: 'select', query: checked, moment, scan })),
      }),
      checked,
    );
  }

  async rows(
    refs: readonly TurnRef[],
    keyword?: string,
  ): Promise<TurnRowsReady | TurnStatsBuilding | TurnStatsUnavailable> {
    const checked = keyword === undefined ? undefined : checkKeyword(keyword);
    return this.#answer(async (session, moment, coverage) => ({
      state: 'ready',
      ...coverage,
      rows: await this.#call(session, { op: 'rows', refs, keyword: checked, moment }),
    }));
  }

  async backlog(
    query: TurnBacklogQuery,
  ): Promise<TurnBacklogReady | TurnStatsBuilding | TurnStatsUnavailable> {
    return this.#answer(async (session, moment, { unreadable }) => ({
      state: 'ready',
      ...(await this.#call(session, { op: 'backlog', query, unreadable, moment })),
    }));
  }

  async #answer<T>(
    ask: (
      session: Session,
      moment: QueryMoment,
      coverage: TurnStatsCoverage,
      scan: number | undefined,
    ) => Promise<T>,
    query?: TurnStatsQuery,
  ): Promise<T | TurnStatsBuilding | TurnStatsUnavailable> {
    const { table, threads, topics, timeZone, warn, now = Date.now } = this.#options;
    if (table === undefined) return { state: 'unavailable', reason: 'no-session-log' };
    this.start();
    const session = this.#session;
    if (session === undefined) return FAILED;
    if (!session.ready) return this.#broken ? FAILED : building(session);
    let scan: number | undefined;
    try {
      // 條件的「以前」不含這一刻，加一才算得到這一毫秒裡剛寫完的。
      const asOf = now() + 1;
      const before = threads.running();
      const flushing = threads.flush(STATS_FLUSH_TIMEOUT_MS);
      const currentTopics = await topics();
      if (query !== undefined && hasKeyword(query)) {
        scan = this.#nextId;
        this.#nextId += 1;
        const moment = { asOf, running: before, topics: currentTopics };
        await this.#call(session, { op: 'scan', scan, query, moment });
      }
      const unflushed = await flushing;
      const unreadable = await this.#sync(session);
      const moment: QueryMoment = {
        asOf,
        running: [...new Set([...before, ...threads.running()])],
        topics: currentTopics,
      };
      return await ask(session, moment, { asOf, timeZone, unreadable, unflushed }, scan);
    } catch (error) {
      if (error instanceof TableRebuiltError) {
        warn(`[統計] ${error.message}，重新整理`);
        this.#prepare(session);
        return building(session);
      }
      if (!this.#closed) warn(`[統計] 查詢失敗：${String(error)}`);
      return FAILED;
    } finally {
      // worker 沒了就沒有東西要丟。
      if (scan !== undefined) this.#call(session, { op: 'forget', scan }).catch(() => undefined);
    }
  }

  /** 第一次對帳（或表清空之後的那一次）：做完才算準備好。 */
  #prepare(session: Session): void {
    session.ready = false;
    session.progress = undefined;
    this.#sync(session).then(
      () => {
        session.ready = true;
        this.#broken = false;
      },
      (error: unknown) => {
        if (this.#session !== session) return;
        this.#broken = true;
        this.#options.warn(`[統計] 整理失敗，下一次查詢再試：${String(error)}`);
        this.#drop(session, new Error('統計表整理失敗'));
        void session.worker.terminate();
      },
    );
  }

  /** 對帳一次，保證在叫之後才開始。 */
  #sync(session: Session): Promise<readonly string[]> {
    if (session.running === undefined) {
      const run = this.#call(session, { op: 'sync' }).finally(() => {
        session.running = undefined;
      });
      session.running = run;
      return run;
    }
    session.queued ??= session.running
      .catch(() => undefined)
      .then(() => {
        session.queued = undefined;
        return this.#sync(session);
      });
    return session.queued;
  }

  #call<R extends TurnStatsRequest>(
    session: Session,
    request: R,
  ): Promise<TurnStatsReplies[R['op']]> {
    return new Promise((resolve, reject) => {
      if (this.#session !== session) {
        reject(new Error('統計表的 worker 已經不在了'));
        return;
      }
      const id = this.#nextId;
      this.#nextId += 1;
      session.pending.set(id, { resolve, reject });
      session.worker.postMessage({ id, request });
    });
  }

  #spawn(table: TurnStatsWorkerData): Session {
    const worker = new Worker(workerEntry(), {
      workerData: table,
      resourceLimits: { maxOldGenerationSizeMb: workerHeapMiB() },
    });
    // 收尾一定會叫 `close`；半路結束的行程不必等它。
    worker.unref();
    const session: Session = {
      worker,
      pending: new Map(),
      ready: false,
      progress: undefined,
      running: undefined,
      queued: undefined,
    };
    this.#session = session;
    worker.on('message', (message: TurnStatsMessage) => this.#receive(session, message));
    const died = (why: string): void => {
      if (this.#session !== session) return;
      this.#broken = true;
      this.#options.warn(`[統計] worker 停了，下一次查詢重開：${why}`);
      this.#drop(session, new Error('統計表的 worker 停了'));
    };
    worker.on('error', (error) => died(String(error)));
    worker.on('exit', (code) => died(`退出碼 ${String(code)}`));
    return session;
  }

  #receive(session: Session, message: TurnStatsMessage): void {
    switch (message.type) {
      case 'progress':
        session.progress = message;
        return;
      case 'warning':
        this.#options.warn(`[統計] ${message.message}`);
        return;
      default: {
        const pending = session.pending.get(message.id);
        session.pending.delete(message.id);
        if (message.type === 'reply') pending?.resolve(message.value as never);
        else if (message.rebuilt) pending?.reject(new TableRebuiltError(message.message));
        else pending?.reject(new Error(message.message));
      }
    }
  }

  #drop(session: Session, error: Error): void {
    this.#session = undefined;
    for (const { reject } of session.pending.values()) reject(error);
    session.pending.clear();
  }
}

function hasKeyword(
  query: TurnStatsQuery,
): query is TurnStatsQuery & { readonly filter: { readonly keyword: string } } {
  return query.filter.keyword !== undefined;
}

function building({ progress }: Session): TurnStatsBuilding {
  return { state: 'building', done: progress?.done ?? 0, total: progress?.total ?? null };
}

/**
 * worker 的入口檔。編出來時這個模組可能在 `lib/` 的共用 chunk 裡，入口固定在 `lib/turn-stats/`；開發時在 `src/turn-stats/`，
 * 經 `turn-stats-worker-source.mjs` 起。
 */
function workerEntry(): URL {
  const extension = extname(import.meta.filename);
  return new URL(
    extension === '.ts' ? './turn-stats-worker-source.mjs' : './turn-stats/turn-stats-worker.js',
    import.meta.url,
  );
}

function checkFilter(filter: TurnStatsFilter): TurnStatsFilter {
  for (const date of [filter.from, filter.to]) {
    if (date !== undefined && !isCalendarDate(date)) {
      throw new TurnStatsQueryError(`日期要寫成 YYYY-MM-DD，而且真的有那一天：${date}`);
    }
  }
  if (filter.from !== undefined && filter.to !== undefined && filter.from > filter.to) {
    throw new TurnStatsQueryError(`開始的日期 ${filter.from} 晚於結束的 ${filter.to}。`);
  }
  if (filter.askedBefore !== undefined && !Number.isSafeInteger(filter.askedBefore)) {
    throw new TurnStatsQueryError('截止時間要是毫秒的整數。');
  }
  return filter.keyword === undefined
    ? filter
    : { ...filter, keyword: checkKeyword(filter.keyword) };
}

function checkKeyword(keyword: string): string {
  const trimmed = keyword.trim();
  if (trimmed === '') throw new TurnStatsQueryError('關鍵字不能是空的。');
  if (trimmed.length > KEYWORD_MAX_LENGTH) {
    throw new TurnStatsQueryError(`關鍵字最多 ${String(KEYWORD_MAX_LENGTH)} 個字。`);
  }
  if (trimmed.includes('\0')) throw new TurnStatsQueryError('關鍵字不能含 NUL。');
  return trimmed;
}
