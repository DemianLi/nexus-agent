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

/** 哪一份投影拿不到，它負責的那幾項就缺席；兩份都拿不到是 `undefined`。 */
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
