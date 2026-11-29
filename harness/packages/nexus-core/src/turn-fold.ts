export const TURN_CLOSER_TYPES = ['turn/end', 'turn/failed'] as const;

export type TurnCloserType = (typeof TURN_CLOSER_TYPES)[number];

export interface TurnFoldEvent {
  readonly type: string;
  readonly data?: unknown;
}

export type TurnTransition =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'open';
      /** `kind` 不是 `resume`：開了新的邏輯輪。 */
      readonly logical: boolean;
      /** 上一輪還開著（而且不是從 `session/end-seed` 之前帶過來的）就又來了這一顆。 */
      readonly supersedes: boolean;
    }
  | { readonly kind: 'close'; readonly by: 'end' | 'failed' }
  | { readonly kind: 'carry' };

export interface TurnFoldState {
  /** 下一顆的索引。 */
  readonly nextIndex: number;
  /** 最後一顆 `session/end-seed` 之後第一格的索引。 */
  readonly segmentStart: number;
  /** 最後一顆 `turn/start` 的索引；沒有是 -1。 */
  readonly start: number;
  /** 最後一顆開邏輯輪的 `turn/start` 的索引；沒有是 -1。 */
  readonly logicalStart: number;
  /** `start` 之後第一顆 `turn/end` 的索引；沒有是 -1。 */
  readonly endAt: number;
  /** `start` 之後第一顆 `turn/failed` 的索引；沒有是 -1。 */
  readonly failedAt: number;
  /** 最後一輪開著的時候碰到過 `session/end-seed`。 */
  readonly carried: boolean;
  /** `start` 之後出現過 `interrupt/raised`。 */
  readonly interruptRaised: boolean;
  /** 最近吃進來的那一顆造成的轉換。 */
  readonly last: TurnTransition;
  /**
   * 最近吃進來的那一顆若是收輪事件（{@link TURN_CLOSER_TYPES}），是哪一種；不是就是 `null`。
   * **不看它有沒有真的收掉一輪**：沒有輪、輪已經收了再來的那一顆也答「是」（`last` 對那種答 `none`）。
   * 要逐顆收尾事件各做一件事、不管輪開著沒有的讀方（工具呼叫配對的清空、「同一個邏輯輪取最後一顆 `turn/end`」）讀它。
   */
  readonly closer: 'end' | 'failed' | null;
}

export function initialTurnFold(offset = 0): TurnFoldState {
  return {
    nextIndex: offset,
    segmentStart: offset,
    start: -1,
    logicalStart: -1,
    endAt: -1,
    failedAt: -1,
    carried: false,
    interruptRaised: false,
    last: { kind: 'none' },
    closer: null,
  };
}

function kindOf(event: TurnFoldEvent): unknown {
  const data = event.data;
  if (typeof data !== 'object' || data === null) return undefined;
  return (data as { readonly kind?: unknown }).kind;
}

/** 這一顆是不是收輪的事件種類（`turn/end`、`turn/failed`）。逐顆的述詞，不看輪開著沒有；要問「它有沒有真的收掉一輪」讀 {@link TurnFoldState.last}。 */
export function isTurnCloser(event: TurnFoldEvent): boolean {
  return (TURN_CLOSER_TYPES as readonly string[]).includes(event.type);
}

/** 這一顆是不是新舊生命週期的切點（`session/end-seed`）。逐顆的述詞；要問「它有沒有讓一輪變成帶過來的」讀 {@link TurnFoldState.last}。 */
export function startsSegment(event: TurnFoldEvent): boolean {
  return event.type === 'session/end-seed';
}

export function startsLogicalTurn(event: TurnFoldEvent): boolean {
  return event.type === 'turn/start' && kindOf(event) !== 'resume';
}

function isOpen(state: TurnFoldState): boolean {
  return state.start >= 0 && state.endAt < 0 && state.failedAt < 0;
}

export function foldTurn(state: TurnFoldState, event: TurnFoldEvent): TurnFoldState {
  const at = state.nextIndex;
  const next = {
    ...state,
    nextIndex: at + 1,
    last: { kind: 'none' } as TurnTransition,
    closer: null,
  };
  switch (event.type) {
    case 'turn/start': {
      const logical = startsLogicalTurn(event);
      return {
        ...next,
        start: at,
        logicalStart: logical ? at : state.logicalStart,
        endAt: -1,
        failedAt: -1,
        carried: false,
        interruptRaised: false,
        last: { kind: 'open', logical, supersedes: isOpen(state) && !state.carried },
      };
    }
    case 'turn/end':
    case 'turn/failed': {
      const ending = event.type === 'turn/end';
      const marked = { ...next, closer: ending ? ('end' as const) : ('failed' as const) };
      if (state.start < 0) return marked;
      const slot = ending ? state.endAt : state.failedAt;
      if (slot >= 0) return marked;
      return {
        ...marked,
        ...(ending ? { endAt: at } : { failedAt: at }),
        last: isOpen(state) ? { kind: 'close', by: ending ? 'end' : 'failed' } : { kind: 'none' },
      };
    }
    case 'session/end-seed': {
      const open = isOpen(state);
      return {
        ...next,
        segmentStart: at + 1,
        carried: state.carried || open,
        last: open ? { kind: 'carry' } : { kind: 'none' },
      };
    }
    case 'interrupt/raised':
      return state.start < 0 ? next : { ...next, interruptRaised: true };
    default:
      return next;
  }
}

export function foldTurns(events: readonly TurnFoldEvent[]): TurnFoldState {
  let state = initialTurnFold();
  for (const event of events) state = foldTurn(state, event);
  return state;
}

export interface TurnViewOptions {
  /**
   * `segment`（預設）：只看最後一顆 `session/end-seed` 之後這一段，之前的輪當沒有。
   * `whole`：整份日誌，帶過來的輪照樣是最後一輪。
   */
  readonly scope?: 'segment' | 'whole';
  /** 預設 `true`。`false` 時 `turn/failed` 不算收，只有 `turn/end` 收得掉輪。 */
  readonly failedCloses?: boolean;
}

export interface TurnView {
  /** `none`：範圍內沒有輪；`open`：最後一輪還開著；`closed`：收了。 */
  readonly phase: 'none' | 'open' | 'closed';
  /** 最後一輪的 `turn/start` 索引；`phase` 是 `none` 就是 -1。 */
  readonly start: number;
  /** 怎麼收的：最先落下的那一種收尾；沒收是 `null`。 */
  readonly closedBy: 'end' | 'failed' | null;
  /** 最後一輪是從 `session/end-seed` 之前帶過來的。 */
  readonly carried: boolean;
  /** 範圍內最近一個邏輯輪的 `turn/start` 索引；沒有是 -1。輪收了之後它還在。 */
  readonly logicalStart: number;
  /** 最後一輪的 `turn/start` 之後出現過 `interrupt/raised`。 */
  readonly interruptRaised: boolean;
}

const NO_TURN: TurnView = {
  phase: 'none',
  start: -1,
  closedBy: null,
  carried: false,
  logicalStart: -1,
  interruptRaised: false,
};

export function turnView(state: TurnFoldState, options: TurnViewOptions = {}): TurnView {
  const { scope = 'segment', failedCloses = true } = options;
  const floor = scope === 'segment' ? state.segmentStart : 0;
  const logicalStart = state.logicalStart >= floor ? state.logicalStart : -1;
  if (state.start < floor) return { ...NO_TURN, logicalStart };
  const failedAt = failedCloses ? state.failedAt : -1;
  const closedBy = closer(state.endAt, failedAt);
  return {
    phase: closedBy === null ? 'open' : 'closed',
    start: state.start,
    closedBy,
    carried: state.carried,
    logicalStart,
    interruptRaised: state.interruptRaised,
  };
}

function closer(endAt: number, failedAt: number): 'end' | 'failed' | null {
  if (endAt >= 0 && (failedAt < 0 || endAt < failedAt)) return 'end';
  return failedAt >= 0 ? 'failed' : null;
}

export function turnTransitions(events: readonly TurnFoldEvent[]): TurnTransition[] {
  const out: TurnTransition[] = [];
  let state = initialTurnFold();
  for (const event of events) {
    state = foldTurn(state, event);
    out.push(state.last);
  }
  return out;
}

/**
 * 這一段最後一輪的狀態，只折尾巴：從最後一顆 `turn/start` 或 `session/end-seed` 起折，不碰更早的事件。
 *
 * 這一段之內的答案跟折整份相同（`start`、`phase`、`closedBy`、`interruptRaised`）。
 * `logicalStart` 與 `carried` 要看更早的事件，這裡不回答。
 */
export function latestTurnView(
  events: readonly TurnFoldEvent[],
  options: Pick<TurnViewOptions, 'failedCloses'> = {},
): Pick<TurnView, 'phase' | 'start' | 'closedBy' | 'interruptRaised'> {
  let from = events.length - 1;
  while (from >= 0) {
    const type = events[from]?.type;
    if (type === 'turn/start' || type === 'session/end-seed') break;
    from -= 1;
  }
  if (from < 0) return { phase: 'none', start: -1, closedBy: null, interruptRaised: false };
  let state = initialTurnFold(from);
  for (let at = from; at < events.length; at += 1) {
    const event = events[at];
    if (event !== undefined) state = foldTurn(state, event);
  }
  const { phase, start, closedBy, interruptRaised } = turnView(state, options);
  return { phase, start, closedBy, interruptRaised };
}
