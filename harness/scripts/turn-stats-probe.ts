/**
 * 統計表的 worker 有沒有真的起來（[#3951](https://github.com/DemianLi/nexus-agent/issues/3951)），給 `smoke-built-bin` 與 `verify-packed-install` 共用。
 *
 * worker 有自己的入口檔，載不起來時 serve 照樣起得來、只在日誌講一行，所以要看它做出來的東西：serve 開始聽之後在背景整理，
 * 會在 home 底下建好表。
 *
 * @module
 */

import { existsSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { projectKey } from '../apps/harness/src/jsonl-session-store.js';
import {
  askProbe,
  LogScript,
  writeLog,
} from '../apps/harness/src/turn-stats/turn-stats.fixture.js';
import type { TurnStatsQuery } from '../apps/harness/src/turn-stats/turn-stats-query.js';

/**
 * 等 worker 把表建好。
 *
 * @param home - 那台 serve 的 harness home。
 * @returns 失敗訊息；空陣列代表通過。
 */
export async function turnStatsProblems(home: string, timeoutMs = 30_000): Promise<string[]> {
  const file = join(home, 'turn-stats.sqlite');
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (tableReady(file)) return [];
    if (Date.now() > deadline) {
      return [`統計表的 worker 沒把 ${file} 建好（日誌裡找 [統計]）`];
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** 起 serve 之前放一條對話進 `home`，之後查得到東西。`cwd` 是那台 serve 的工作目錄。 */
export function seedTurnStats(home: string, cwd: string): void {
  const key = projectKey(realpathSync(cwd));
  const script = new LogScript();
  script.label(script.answered('採購怎麼報帳', '照採購法'), ['policy']);
  writeLog(join(home, 'sessions', key), 'turn-stats-seed', script.events, {
    cwd: realpathSync(cwd),
  });
}

/**
 * 經測試探針（`turn-stats-probe.mjs`，serve 要帶 `probeArgs(socket)` 起）真的查一次 {@link seedTurnStats} 放的那一題：
 * 表建得好不代表查得到，查詢用的 SQL 與函式隨 Node 內建的 SQLite 走。
 *
 * @returns 失敗訊息；空陣列代表通過。
 */
export async function turnStatsQueryProblems(
  socket: string,
  timeoutMs = 30_000,
): Promise<string[]> {
  const query: TurnStatsQuery = {
    filter: { keyword: '採購法', from: '2026-12-29', topics: ['policy'] },
    groupBy: ['topic', 'day', 'week', 'month'],
    firstConversations: 1,
  };
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let last: unknown;
    try {
      const result = await askProbe(socket, { query });
      if (result.state === 'ready' && result.totals.turns === 1 && result.rows.length === 1) {
        return [];
      }
      last = result;
    } catch (error) {
      last = String(error);
    }
    if (Date.now() > deadline) return [`統計表查不到放進去的那一題：${JSON.stringify(last)}`];
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function tableReady(file: string): boolean {
  if (!existsSync(file)) return false;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    return db.prepare('SELECT count(*) AS n FROM source').get()?.['n'] === 1;
  } catch {
    // 正在建：還沒有表，或被鎖著。
    return false;
  } finally {
    db?.close();
  }
}
