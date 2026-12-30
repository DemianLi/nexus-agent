/**
 * 統計表的 worker 有沒有真的起來（[#3951](https://github.com/DemianLi/nexus-agent/issues/3951)），給 `smoke-built-bin` 與 `verify-packed-install` 共用。
 *
 * worker 有自己的入口檔，載不起來時 serve 照樣起得來、只在日誌講一行，所以要看它做出來的東西：serve 開始聽之後在背景整理，
 * 會在 home 底下建好表。
 *
 * @module
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
