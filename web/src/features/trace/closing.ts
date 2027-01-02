/**
 * 最新那一組的收尾與等待中：讀 `status` 補收尾列、讀掛著的中斷判斷是不是停在等人。
 *
 * @module
 */

import type { ConversationState, PendingInput, TrajectoryTurn } from '@nexus/wire';
import { stoppedByTurnClock } from '@/shared/lib/stop-cause';
import { ENDING_LABEL } from '@/features/trace/model';
import type { EndingReason, TraceRow, TurnHead } from '@/features/trace/model';

/** 最新那一組的收尾：回覆上的旗標標不到的（停在工具執行中被停止、整輪失敗）讀 `status`。 */
export function closeWithStatus(rows: TraceRow[], state: ConversationState): void {
  const reason: EndingReason | undefined =
    state.status === 'stopped'
      ? stoppedByTurnClock(state.stopCause)
        ? 'timed-out'
        : 'stopped'
      : state.status === 'failed'
        ? 'failed'
        : undefined;
  const lastRow = rows.at(-1);
  if (reason === undefined || lastRow === undefined) return;
  if (rows.some((row) => row.kind === 'ending' && row.reason === reason)) return;
  rows.push({
    kind: 'ending',
    key: `status:${reason}`,
    target: lastRow.target,
    reason,
    summary: reason === 'failed' && state.error !== undefined ? state.error : ENDING_LABEL[reason],
  });
}

const WAITING_OF: Record<PendingInput['kind'], NonNullable<TurnHead['waiting']>> = {
  approval: 'approval',
  question: 'question',
  unknown_outcome: 'unknown-outcome',
};

const WAITING_ORDER = ['approval', 'unknown-outcome', 'question'] as const;

/**
 * 最後一組現在是不是停在等人：掛著中斷，而且這一組的收尾是 `completed` 或還沒收。`aborted`、`failed` 那些是真的結束了，
 * 不會還在等。幾種同時掛著時照 {@link WAITING_ORDER} 取。
 */
export function waitingOf(state: ConversationState, head: TurnHead): TurnHead['waiting'] {
  if (head.end !== undefined && head.end !== 'completed') return undefined;
  const kinds = new Set(state.pendings.map((pending) => WAITING_OF[pending.kind]));
  return WAITING_ORDER.find((waiting) => kinds.has(waiting));
}

/**
 * 按下核准（或答完問題）之後、續接的那一輪還沒進投影的空檔：畫面的中斷已經清掉，投影最後一個實體輪仍是停在中斷點的
 * `completed`。這段時間這一組還在跑，不是完成。
 */
export function resumingOf(state: ConversationState, last: TrajectoryTurn | undefined): boolean {
  return (
    state.status === 'running' &&
    last?.end === 'completed' &&
    last.decisions.some((decision) => decision.kind === 'interrupt')
  );
}
