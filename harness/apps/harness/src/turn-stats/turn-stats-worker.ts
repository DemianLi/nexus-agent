/**
 * 統計表的 worker 入口：`node:sqlite` 是同步的，讀日誌、對帳與查詢都在這裡做，不佔前台的事件圈。前台那一側是 `turn-stats.ts`。
 *
 * - 一次做一件，照送來的順序。
 * - **表清空之後，下一次對帳做完之前不回答**：排在後面的查詢打在空表上會變成「準備好了、0 題」。一律當失敗送回去。
 * - **檔案直接列在 `package.json` 的 `exports`**：worker 要有自己的入口檔，不列就編不進 `lib/`，出貨版起不來。
 * - 只能 import 輕的東西（`@nexus/core/session-files`，不是 `@nexus/core`），理由見那個檔頭。
 *
 * @module
 */

import { parentPort, workerData } from 'node:worker_threads';

import { createSessionLogBudget, defaultLogBudgetBytes } from '../session-log-budget.js';
import { TurnTable, TurnTableCorruptError } from './turn-table.js';
import type { QueryMoment, TurnTableOptions } from './turn-table.js';
import type { TurnBacklogQuery, TurnRef, TurnStatsQuery } from './turn-stats-query.js';

/** 前台交給 worker 的設定。 */
export type TurnStatsWorkerData = Omit<TurnTableOptions, 'logBudget' | 'warn'>;

/** 前台送來的一件事。 */
export type TurnStatsRequest =
  | { readonly op: 'sync' }
  | {
      readonly op: 'scan';
      readonly scan: number;
      readonly query: TurnStatsQuery & { readonly filter: { readonly keyword: string } };
      readonly moment: QueryMoment;
    }
  | { readonly op: 'forget'; readonly scan: number }
  | {
      readonly op: 'select';
      readonly query: TurnStatsQuery;
      readonly moment: QueryMoment;
      readonly scan: number | undefined;
    }
  | {
      readonly op: 'rows';
      readonly refs: readonly TurnRef[];
      readonly keyword: string | undefined;
      readonly moment: QueryMoment;
    }
  | {
      readonly op: 'backlog';
      readonly query: TurnBacklogQuery;
      readonly unreadable: readonly string[];
      readonly moment: QueryMoment;
    };

/** 每一種事的結果。 */
export interface TurnStatsReplies {
  readonly sync: readonly string[];
  readonly scan: void;
  readonly forget: void;
  readonly select: ReturnType<TurnTable['select']>;
  readonly rows: ReturnType<TurnTable['rows']>;
  readonly backlog: ReturnType<TurnTable['backlog']>;
}

/** worker 送回來的。`rebuilt` 是表壞了、已經清空，或清空之後還沒重新對帳。 */
export type TurnStatsMessage =
  | { readonly type: 'reply'; readonly id: number; readonly value: unknown }
  | {
      readonly type: 'failure';
      readonly id: number;
      readonly message: string;
      readonly rebuilt: boolean;
    }
  | { readonly type: 'progress'; readonly done: number; readonly total: number }
  | { readonly type: 'warning'; readonly message: string };

class TableEmptiedError extends Error {}

const port = parentPort!;
const send = (message: TurnStatsMessage): void => port.postMessage(message);

let opened: Promise<TurnTable> | undefined;
/** 表清空了，還沒重新對帳。 */
let emptied = false;

async function open(): Promise<TurnTable> {
  // Node 22 載入它會在 stderr 印一行「實驗功能」。出廠就會載入，不讓每次啟動都多那一行。
  const { emitWarning } = process;
  process.emitWarning = () => {};
  const sqlite = await import('node:sqlite').finally(() => {
    process.emitWarning = emitWarning;
  });
  return new TurnTable(sqlite, {
    ...(workerData as TurnStatsWorkerData),
    // 這個執行緒的 heap 上限由前台給（`resourceLimits`），額度照它算：放不下的日誌在讀之前就算讀不了，不撐爆 worker。
    logBudget: createSessionLogBudget(() => defaultLogBudgetBytes()),
    warn: (message) => send({ type: 'warning', message }),
  });
}

async function perform(request: TurnStatsRequest): Promise<unknown> {
  // 開不起來的話，前台會收掉這個 worker、下一次重開。
  opened ??= open();
  const table = await opened;
  try {
    if (request.op === 'sync') {
      const unreadable = await table.sync((done, total) => send({ type: 'progress', done, total }));
      emptied = false;
      return unreadable;
    }
    if (request.op === 'forget') return table.forget(request.scan);
    if (emptied) throw new TableEmptiedError('統計表剛清空，還沒重新對帳');
    switch (request.op) {
      case 'scan':
        return table.scan(request.scan, request.query, request.moment);
      case 'select':
        return table.select(request.query, request.moment, request.scan);
      case 'rows':
        return table.rows(request.refs, request.keyword, request.moment);
      case 'backlog':
        return table.backlog(request.query, request.unreadable, request.moment);
    }
  } catch (error) {
    if (error instanceof TurnTableCorruptError) {
      emptied = true;
      table.reset();
    }
    throw error;
  }
}

let tail: Promise<void> = Promise.resolve();
port.on('message', ({ id, request }: { id: number; request: TurnStatsRequest }) => {
  tail = tail.then(async () => {
    try {
      send({ type: 'reply', id, value: await perform(request) });
    } catch (error) {
      send({
        type: 'failure',
        id,
        message: String(error),
        rebuilt: error instanceof TurnTableCorruptError || error instanceof TableEmptiedError,
      });
    }
  });
});
