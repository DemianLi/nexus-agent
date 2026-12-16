/**
 * 觀測分頁最上方的會話總覽（[#3944](https://github.com/DemianLi/nexus-agent/issues/3944)）：整條對話的數字，不是各輪加總
 * （軌跡的每輪摘要最多推 200 輪，加總會漏）。
 *
 * | 數字 | 來源 |
 * | --- | --- |
 * | 輪數、模型呼叫次數、模型時間、工具時間 | 會話總帳 `session-stats`（`sessionStatsOf`） |
 * | 工具呼叫次數、核准等待 | `token-meter` 投影的會話總計（`TokenMeterView.session` 的 `toolCalls`、`waitMs`） |
 *
 * 口徑照兩份投影各自的說明（`@nexus/wire` 的 `WireSessionStats`、`TOKEN_METER_CALIBER`），畫面上的名字跟著口徑走，
 * 寫在 `docs/operations.md`〈成本與觀測分頁的口徑與限制〉。哪一份拿不到（舊 server、投影還沒推到、拋過、版本不認得），
 * 它負責的那幾項就缺席、不畫，不補 0。
 *
 * `token-meter` 這裡自己讀：成本分頁的 `tokenMeterOf` 在 `features/cost`，cost 已經依賴本切片，反過來就成環。
 *
 * @module
 */

import { TOKEN_METER_PROJECTION, TOKEN_METER_VERSION, sessionStatsOf } from '@nexus/wire';
import type { ConversationState } from '@nexus/wire';

import { viewOf } from '@/features/trace/trajectory-view';

export interface SessionOverview {
  readonly turns?: number;
  readonly calls?: number;
  readonly modelMs?: number;
  readonly toolMs?: number;
  readonly toolCalls?: number;
  readonly waitMs?: number;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** `token-meter` 會話總計的兩格；投影沒有、拋過、版本不認得、或這兩格不是非負整數就是 `undefined`。 */
function meterSession(
  projections: ConversationState['projections'],
): { readonly toolCalls: number; readonly waitMs: number } | undefined {
  const view = viewOf(projections, TOKEN_METER_PROJECTION, TOKEN_METER_VERSION);
  if (typeof view !== 'object' || view === null) return undefined;
  const session = (view as { readonly session?: unknown }).session;
  if (typeof session !== 'object' || session === null) return undefined;
  const { toolCalls, waitMs } = session as Record<string, unknown>;
  return isCount(toolCalls) && isCount(waitMs) ? { toolCalls, waitMs } : undefined;
}

/** 這條對話的總覽；兩份來源都拿不到就是 `undefined`（不畫總覽）。 */
export function sessionOverviewOf(
  projections: ConversationState['projections'],
): SessionOverview | undefined {
  const stats = sessionStatsOf(projections);
  const meter = meterSession(projections);
  if (stats === null && meter === undefined) return undefined;
  return {
    ...(stats === null
      ? {}
      : { turns: stats.turns, calls: stats.steps, modelMs: stats.llmMs, toolMs: stats.toolMs }),
    ...(meter === undefined ? {} : meter),
  };
}

/** 兩份總覽畫出來會一樣嗎。 */
export function sameOverview(a: SessionOverview | undefined, b: SessionOverview | undefined) {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.turns === b.turns &&
    a.calls === b.calls &&
    a.modelMs === b.modelMs &&
    a.toolMs === b.toolMs &&
    a.toolCalls === b.toolCalls &&
    a.waitMs === b.waitMs
  );
}
