/**
 * 統計表的 worker 入口：`node:sqlite` 是同步的，讀日誌、對帳與查詢都在這裡做，不佔前台的事件圈。前台那一側是 `turn-stats.ts`。
 *
 * - 一次做一件，照送來的順序。
 * - **檔案直接列在 `package.json` 的 `exports`**：worker 要有自己的入口檔，不列就編不進 `lib/`，出貨版起不來。
 * - 只能 import 輕的東西（`@nexus/core/session-files`，不是 `@nexus/core`），理由見那個檔頭。
 *
 * @module
 */

import { parentPort, workerData } from 'node:worker_threads';

import { createSessionLogBudget, defaultLogBudgetBytes } from '../session-log-budget.js';
import { TurnTable, TurnTableCorruptError } from './turn-table.js';
import type { QueryMoment, TurnTableOptions } from './turn-table.js';
import type { TurnRef, TurnStatsQuery } from './turn-stats-query.js';

/** 前台交給 worker 的設定。 */
export type TurnStatsWorkerData = Omit<TurnTableOptions, 'logBudget' | 'warn'>;

/** 前台送來的一件事。 */
export type TurnStatsRequest =
  | { readonly op: 'sync' }
  | { readonly op: 'select'; readonly query: TurnStatsQuery; readonly moment: QueryMoment }
  | {
      readonly op: 'rows';
      readonly refs: readonly TurnRef[];
      readonly keyword: string | undefined;
      readonly moment: QueryMoment;
    };

/** 每一種事的結果。 */
export interface TurnStatsReplies {
  readonly sync: readonly string[];
  readonly select: ReturnType<TurnTable['select']>;
  readonly rows: ReturnType<TurnTable['rows']>;
}

/** worker 送回來的。`rebuilt` 是表壞了、已經清空，要重新對帳。 */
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

const port = parentPort!;
const send = (message: TurnStatsMessage): void => port.postMessage(message);

let opened: Promise<TurnTable> | undefined;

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
  opened ??= open().catch((error: unknown) => {
    opened = undefined;
    throw error;
  });
  const table = await opened;
  try {
    switch (request.op) {
      case 'sync':
        return await table.sync((done, total) => send({ type: 'progress', done, total }));
      case 'select':
        return table.select(request.query, request.moment);
      case 'rows':
        return table.rows(request.refs, request.keyword, request.moment);
    }
  } catch (error) {
    if (error instanceof TurnTableCorruptError) table.reset();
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
        rebuilt: error instanceof TurnTableCorruptError,
      });
    }
  });
});
