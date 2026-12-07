import { foldTurn, initialTurnFold } from '@nexus/core';
import type { TurnFoldEvent, TurnFoldState } from '@nexus/core';

export interface TurnEdge {
  /** 這一顆開了一輪（任何一種 `turn/start`，含 `resume`）。 */
  readonly begin: boolean;
  readonly closer: 'end' | 'failed' | null;
}

export class TurnEdges {
  #fold: TurnFoldState = initialTurnFold();

  /** 吃下一顆（照日誌順序），回這一顆在輪的邊上是什麼。 */
  push(event: TurnFoldEvent): TurnEdge {
    this.#fold = foldTurn(this.#fold, event);
    return { begin: this.#fold.last.kind === 'open', closer: this.#fold.closer };
  }
}
