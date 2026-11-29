/**
 * 會話累計的**宿主註冊端**（[#3356](https://github.com/DemianLi/nexus-agent/issues/3356)）：token 總帳與會話統計兩個投影單元
 * （`@nexus/core` 的 `tokenUsageUnit`、`sessionStatsUnit`），由宿主在每次組裝時註冊進投影註冊表，經 `projection` frame 上線。
 * 線上的形狀、版本閘門與初值的讀法在 `@nexus/wire` 的 `session-totals.ts`。
 *
 * 宿主自己註冊，**不在出貨清單上、關不掉**，也**不看有沒有掛真模型**——腳本模型、沒帶
 * `--live` 的組裝一樣有。兩個單元都只折 root 日誌：子代理自己的那一份沒有即時的版本，背景子代理的歷史頁另外對它自己的日誌用
 * {@link SESSION_LEDGER_UNITS} 折一次（`wire-handler.ts` 的 `handleSubagentHistory`）。
 *
 * @module
 */

import { sessionStatsUnit, tokenUsageUnit } from '@nexus/core';
import type { NexusPlugin, PluginEntry, ProjectionUnit } from '@nexus/core';

/** 會話累計的兩個單元，照註冊順序。 */
export const SESSION_LEDGER_UNITS: readonly ProjectionUnit[] = Object.freeze([
  tokenUsageUnit as ProjectionUnit,
  sessionStatsUnit as ProjectionUnit,
]);

/** 把兩個單元註冊進這次組裝的投影註冊表。 */
export function createSessionLedgerPlugin(): PluginEntry {
  const plugin: NexusPlugin = {
    name: 'session-totals',
    apply(registry) {
      for (const unit of SESSION_LEDGER_UNITS) registry.projections.register(unit);
    },
  };
  return { plugin };
}
