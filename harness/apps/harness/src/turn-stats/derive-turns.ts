/**
 * 從一份 root 日誌算出每一題的列。純函式，不讀檔。
 *
 * **切題目的規則同 `../turn-labels/turn-label-llm.ts` 的 `labelableTurns`**，`derive-turns.test.ts` 逐題比對兩邊。那一支只交收尾了的、
 * 失敗的回答清空，這裡還要結果、等待時間、半段回答與還沒收尾的那一題，所以自己折一遍。
 *
 * ## 結果
 *
 * 沒有收尾的那一題，正在跑與跑到一半行程死了，日誌長得一樣：這裡交 `unclosed`，由查詢那一刻有沒有行程在跑決定。
 * 停下來等人的是 `waiting`。事件要原樣交進來，不能先補結（`readColdSession` 會把正在跑的也補成中斷）。
 *
 * ## 等待時間
 *
 * 模型呼叫（`model/start` 到 `model/end`）與工具執行（`tool/call` 到 `tool/result`）區間的聯集：
 *
 * - 同一個 `callId` 會重複（核准後重進、供應商重用），所以照日誌順序配最近的那一顆。
 * - 停在等人那一刻還沒有結果的工具，算到停下來為止；核准後的 `resume` 會再記一顆 `tool/call`，從那裡重新起算。
 * - 收尾時還開著的算到收尾。
 * - 算不出來是 `null`：還沒收尾、沒有收尾的紀錄就斷了、舊日誌沒記模型呼叫、一個區間都沒有、時鐘倒退。
 *
 * @module
 */

import {
  foldTurn,
  inheritedEventCount,
  initialTurnFold,
  nexusContent,
  startsLogicalTurn,
  startsSegment,
} from '@nexus/core/session-files';
import type { SessionEvent } from '@nexus/core';
import type { TurnLabelStatus } from '@nexus/wire';

import { effectiveTurnLabels, labelTopics } from '../turn-labels/turn-label-events.js';
import { ratingsByTurn } from '../turn-ratings.js';
import type { TurnRating } from './turn-stats-query.js';

/** 存進表裡的結果。`waiting`、`unclosed` 查詢時才換成 `TurnOutcome`。 */
export type StoredOutcome = 'completed' | 'failed' | 'interrupted' | 'waiting' | 'unclosed';

export interface DerivedTurn {
  readonly turnSeq: number;
  readonly askedAt: number;
  /** 這一題最後一次開跑（提問或核准後的 `resume`）的時刻。 */
  readonly lastStartAt: number;
  readonly outcome: StoredOutcome;
  readonly question: string;
  readonly answer: string;
  readonly waitMs: number | null;
  readonly label?: {
    readonly topics: readonly string[];
    readonly status: TurnLabelStatus;
    readonly source: 'model' | 'correction';
    readonly topicsVersion: number;
  };
  readonly rating: TurnRating | undefined;
}

const INTERRUPTED_END_KINDS: ReadonlySet<string | undefined> = new Set(['aborted', 'interrupted']);

type Interval = readonly [start: number, end: number];

/** 一題的等待時間怎麼累計。 */
class WaitClock {
  readonly #intervals: Interval[] = [];
  readonly #models: number[] = [];
  readonly #tools = new Map<string, number>();
  #sawModel = false;
  #sawReply = false;
  #known = true;
  #pausedAt: number | undefined;

  accept(event: SessionEvent): void {
    switch (event.type) {
      case 'model/start':
        this.#sawModel = true;
        this.#models.push(event.time);
        break;
      case 'model/end':
        // 取的是聯集，同時跑的哪一個先結束不影響總和，不必認是哪一次呼叫。
        this.#finish(this.#models.pop(), event.time);
        break;
      case 'tool/call':
        this.#tools.set(event.data.callId, event.time);
        break;
      case 'tool/result':
        this.#finish(this.#tools.get(event.data.callId), event.time);
        this.#tools.delete(event.data.callId);
        break;
      case 'interrupt/raised':
        this.#pausedAt ??= event.time;
        break;
      case 'assistant/message':
        this.#sawReply = true;
        break;
      default:
        break;
    }
  }

  /** 這一段跑完了（收尾，或停下來等人）。 */
  close(at: number): void {
    for (const start of this.#models) this.#intervals.push([start, at]);
    const stopped = this.#pausedAt ?? at;
    for (const start of this.#tools.values()) {
      // 同一則回覆叫了好幾支，停下來之後才輪到的還沒開始跑。
      if (this.#pausedAt === undefined || start < stopped) this.#intervals.push([start, stopped]);
    }
    this.#models.length = 0;
    this.#tools.clear();
    this.#pausedAt = undefined;
  }

  /** 沒有收尾就斷了：不知道跑到什麼時候。 */
  abandon(): void {
    this.#known = false;
  }

  total(): number | null {
    if (!this.#known || this.#intervals.length === 0 || (this.#sawReply && !this.#sawModel)) {
      return null;
    }
    let total = 0;
    let reached = Number.NEGATIVE_INFINITY;
    for (const [start, end] of [...this.#intervals].sort((a, b) => a[0] - b[0])) {
      if (end < start) return null;
      total += Math.max(0, end - Math.max(start, reached));
      reached = Math.max(reached, end);
    }
    return total;
  }

  /** `start` 是 `undefined`：開始的那一顆在停下來等人之前，已經算過了。 */
  #finish(start: number | undefined, at: number): void {
    if (start !== undefined) this.#intervals.push([start, at]);
  }
}

interface OpenTurn {
  readonly seq: number;
  readonly askedAt: number;
  readonly question: string;
  readonly parts: string[];
  readonly wait: WaitClock;
  lastStartAt: number;
  /** 停在等人：下一顆 `resume` 接回這一題。 */
  paused: boolean;
  /** `unclosed` 是正在跑，或跑到一半沒有收尾。 */
  outcome: StoredOutcome;
}

/**
 * 一份 root 日誌自己的題目，照 `turnSeq` 排；分叉繼承來的前綴裡的題目不列。
 *
 * @param events - 整份日誌，`seq` 從 0 連續、沒有補結。
 */
export function deriveTurns(events: readonly SessionEvent[]): readonly DerivedTurn[] {
  const turns: OpenTurn[] = [];
  let current: OpenTurn | undefined;
  // 這一輪在跑的是哪一題（message，或接回它的 resume）；目標續行這類背後沒有人的是 `undefined`。
  let active: OpenTurn | undefined;
  const cutOff = (): void => {
    if (current?.outcome === 'unclosed') current.wait.abandon();
    if (current?.outcome === 'unclosed' || current?.outcome === 'waiting') {
      current.outcome = 'interrupted';
    }
  };
  let fold = initialTurnFold();
  for (const event of events) {
    fold = foldTurn(fold, event);
    const transition = fold.last;
    if (transition.kind === 'open') {
      if (!startsLogicalTurn(event)) {
        active = current?.paused === true ? current : undefined;
        if (active !== undefined) {
          active.paused = false;
          active.outcome = 'unclosed';
          active.lastStartAt = event.time;
        }
      } else if (event.type === 'turn/start' && event.data.kind === 'message') {
        cutOff();
        current = {
          seq: event.seq,
          askedAt: event.time,
          question: event.data.text,
          parts: [],
          wait: new WaitClock(),
          lastStartAt: event.time,
          paused: false,
          outcome: 'unclosed',
        };
        turns.push(current);
        active = current;
      } else {
        // 目標續行與子代理結算的輪背後沒有人。停著等人的那一題留著；跑到一半的不會再有收尾。
        if (current?.outcome === 'unclosed') cutOff();
        active = undefined;
      }
    } else if (transition.kind === 'close') {
      if (active !== undefined) {
        active.wait.close(event.time);
        active.outcome = outcomeOf(event, active.paused);
      }
      active = undefined;
    } else if (startsSegment(event)) {
      // 停在核准點的那一題重啟後還能續跑，留著；跑到一半的收掉。
      if (current?.paused === true && current.outcome === 'unclosed') {
        current.wait.abandon();
        current.outcome = 'waiting';
      } else if (current?.outcome === 'unclosed') {
        cutOff();
      }
      active = undefined;
    } else if (active !== undefined) {
      active.wait.accept(event);
      if (event.type === 'interrupt/raised') active.paused = true;
      if (event.type === 'assistant/message') {
        const text = textOf(event.data.message);
        if (text !== '') active.parts.push(text);
      }
    }
  }
  const inherited = inheritedEventCount(events);
  const labels = effectiveTurnLabels(events);
  const ratings = ratingsByTurn(events);
  return turns
    .filter((turn) => turn.seq >= inherited)
    .map((turn) => {
      const label = labels.get(turn.seq);
      return {
        turnSeq: turn.seq,
        askedAt: turn.askedAt,
        lastStartAt: turn.lastStartAt,
        outcome: turn.outcome,
        question: turn.question,
        answer: turn.parts.join('\n'),
        waitMs: turn.outcome === 'unclosed' ? null : turn.wait.total(),
        ...(label !== undefined && {
          label: {
            topics: labelTopics(label),
            status: label.status,
            source: label.source,
            topicsVersion: label.topicsVersion,
          },
        }),
        rating: ratings.get(turn.seq)?.rating,
      };
    });
}

function outcomeOf(closer: SessionEvent, paused: boolean): StoredOutcome {
  if (closer.type === 'turn/failed') return 'failed';
  const kind = closer.type === 'turn/end' ? closer.data.reason?.kind : undefined;
  if (kind === 'blocked') return 'failed';
  if (INTERRUPTED_END_KINDS.has(kind)) return 'interrupted';
  return paused ? 'waiting' : 'completed';
}

/** 一則回覆的文字區塊。 */
function textOf(message: Parameters<typeof nexusContent>[0]): string {
  const content = nexusContent(message);
  if (typeof content === 'string') return content.trim();
  return content
    .flatMap((block) => {
      const typed = block as { readonly type?: unknown; readonly text?: unknown };
      return typed.type === 'text' && typeof typed.text === 'string' ? [typed.text] : [];
    })
    .join('')
    .trim();
}
