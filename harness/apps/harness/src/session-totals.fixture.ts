/**
 * 會話累計（[#3356](https://github.com/DemianLi/nexus-agent/issues/3356)）的測試用組裝：手搭 `createNexusAgent`、直接建
 * `ThreadPump` 與直接呼叫 `historyPage` 的測試不走 `assembly-root.ts`，要自己帶上宿主註冊的兩個單元（`session-totals-host.ts`）。
 *
 * **不能出現在任何產品路徑上**，同 `token-meter.fixture.ts`。
 *
 * @module
 */

import type { SessionEvent } from '@nexus/core';
import { emptyConversation, reduceAll, sessionStatsOf, tokenUsageOf } from '@nexus/wire';
import type { Event, ThreadHistoryQuery, ThreadHistoryResult } from '@nexus/wire';

import { historyPage } from './conversation-history.js';
import { SESSION_LEDGER_UNITS, createSessionLedgerPlugin } from './session-totals-host.js';
import { ThreadPump } from './thread-pump.js';

export { SESSION_LEDGER_UNITS, createSessionLedgerPlugin };

/** 帶著 `createNexusAgent` 組好的投影單元建一個 pump（其餘照預設）。 */
export function pumpWithProjections(
  built: {
    readonly agent: ConstructorParameters<typeof ThreadPump>[0];
    readonly projections: { list(): ConstructorParameters<typeof ThreadPump>[9] };
  },
  threadId: string,
  rootSeed?: readonly SessionEvent[],
): ThreadPump {
  return new ThreadPump(
    built.agent,
    threadId,
    undefined,
    rootSeed,
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    built.projections.list(),
  );
}

/** 一頁歷史，帶會話累計那兩個單元（宿主註冊的就是這兩個）。 */
export function historyPageWithTotals(
  events: readonly SessionEvent[],
  query?: ThreadHistoryQuery,
): ThreadHistoryResult {
  return historyPage(
    events,
    query,
    undefined,
    undefined,
    undefined,
    undefined,
    SESSION_LEDGER_UNITS,
  );
}

/** 一串 frame 折出來的會話累計兩格（沒有就是 `null`）。 */
export function totalsOf(frames: readonly Event[]) {
  const { projections } = reduceAll(emptyConversation(), frames);
  return { tokenUsage: tokenUsageOf(projections), sessionStats: sessionStatsOf(projections) };
}
