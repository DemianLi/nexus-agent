/**
 * 每一輪開頭人說的那一句，給成本分頁當那一輪的標題。鍵是 `turn/start` 的 `seq`（`TokenMeterTurn.seq`）。
 *
 * 兩個依據，都是確定的鍵、不猜：
 *
 * - 歷史的開輪人話 id 是 `history-<turn/start seq>`（harness 的 `conversation-history.ts`）。
 * - 即時的人話 id 是 `inbox:<runId>`，只有觀測分頁歸輪結果認得的輪（投影帶細節的那幾輪）接得上。
 *
 * 其餘拿不到，呼叫端寫種類與時刻。
 *
 * @module
 */

import type { ConversationState } from '@nexus/wire';

import { itemsOf } from '@/features/trace/rows';
import { traceModel } from '@/features/trace/view';

const HISTORY_ID = /^history-(\d+)$/;

export function turnPrompts(state: ConversationState): ReadonlyMap<number, string> {
  const prompts = new Map<number, string>();
  for (const turn of traceModel(state).turns) {
    if (turn.seq === undefined || turn.head?.kind !== 'message') continue;
    // 第一次模型呼叫之後的是輪中插話。之前超過一則時分不出哪一句開了這一輪（上一輪留下的插話、沒有回覆的
    // 前一輪的話都排在這裡），寫種類與時刻。
    const firstCall = turn.rows.findIndex((row) => row.kind === 'call');
    const inputs = turn.rows
      .slice(0, firstCall < 0 ? undefined : firstCall)
      .filter((row) => row.kind === 'input');
    const own = inputs.length === 1 ? inputs[0] : undefined;
    // 歷史的人話只靠下面那把鍵認：id 對不上這一輪的 `seq`，就是別輪的話。
    if (own?.kind !== 'input' || HISTORY_ID.test(own.entry.id)) continue;
    if (own.summary !== '') prompts.set(turn.seq, own.summary);
  }
  for (const item of itemsOf(state)) {
    const seq = HISTORY_ID.exec(item.entry.id)?.[1];
    if (item.entry.kind !== 'human' || seq === undefined) continue;
    const row = item.rows[0];
    if (row?.kind === 'input' && row.summary !== '') prompts.set(Number(seq), row.summary);
  }
  return prompts;
}
