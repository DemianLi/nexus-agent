/**
 * root 日誌上一輪的邊：一顆一顆事件進來，回「這一顆是不是一輪的開始」「這一顆是不是收輪的事件、哪一種」。
 * 讓訂閱日誌的人（`wire-handler.ts` 的一輪邊緣通知、`thread-pump.ts` 的投影 flush）不自己對輪事件分支，都讀輪的 fold（`@nexus/core` 的 `turn-fold.ts`）。
 *
 * 收輪**不看有沒有真的收掉一輪**：訂閱是在 thread 建好之後才開始聽，續接時補寫的收尾可能是第一顆看到的事件，照樣要通知。
 *
 * @module
 */

import { foldTurn, initialTurnFold } from '@nexus/core';
import type { TurnFoldEvent, TurnFoldState } from '@nexus/core';

/** 一顆事件在一輪的邊上是什麼。 */
export interface TurnEdge {
  /** 這一顆開了一輪（任何一種 `turn/start`，含 `resume`）。 */
  readonly begin: boolean;
  /** 這一顆是收輪的事件：`turn/end` 或 `turn/failed`；都不是就是 `null`。 */
  readonly end: 'end' | 'failed' | null;
}

export class TurnEdges {
  #fold: TurnFoldState = initialTurnFold();

  /** 吃下一顆（照日誌順序），回這一顆在輪的邊上是什麼。 */
  push(event: TurnFoldEvent): TurnEdge {
    this.#fold = foldTurn(this.#fold, event);
    return { begin: this.#fold.last.kind === 'open', end: this.#fold.closer };
  }
}
