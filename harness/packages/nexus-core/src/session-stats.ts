/**
 * 會話統計：一份會話日誌折疊成**輪數、步數、模型耗時、工具耗時**。純折疊，不回寫任何東西。
 * 見 [#266](https://github.com/DemianLi/nexus-agent/issues/266)。
 *
 * 照 dsh 的 `sessionStats` 投影單元（`packages/session/session-stats/src/projection.ts`，SHA
 * `c291e79`）：同樣是 `init`／`apply`／`view` 三件、狀態是純 JSON、不相干的事件回同一個參照。
 *
 * ## 載體與跟 dsh 對不上的幾格
 *
 * 宿主（`harness/apps/harness/src/session-totals-host.ts`）把這個單元註冊進投影註冊表，經 `projection` frame 上線。離線掃描
 * 經 {@link deriveSessionStats}。
 *
 * - **步是模型呼叫，不是 dsh 的步。** 邊界是 `model/start`／`model/end`（見
 *   {@link ./model-calls.ts}），只包模型那一段、工具落在外面。**顆數對得上**——一步恰好一次
 *   模型請求——所以 `steps` 照 dsh 的意思數；`llmMs` 也同義：dsh 量 `step/start` →
 *   `assistant/message`，一樣是請求開始到回應組好。**脈絡溢出的那一輪例外**：摘要器重叫一次
 *   模型，算兩步（`model-calls.ts` 的偏離那一節）。
 * - **失敗與中止的呼叫也計時。** dsh 被取消的步不計時（沒有組好的訊息）；我們的 `llmMs` 不看
 *   `model/end` 的 `outcome`，那段牆鐘照算。步數兩邊一樣都算。
 * - **首字延遲與解碼（`ttftMs`／`ttftSteps`、`decodeMs`／`decodeTokens`）叫法同上面那個單元。** 首字時刻是
 *   `model/first-token`。一次呼叫在它的 `model/end` 才進帳：有首字就算 TTFT（首字減 `model/start`）；解碼（`model/end` 減首字）
 *   另外要有用量、而且正常回來（`model/end` 沒有 `outcome`）。一次都沒有的日誌，這幾格**缺席**，不是 0：0 會被讀成
 *   「瞬間就回」。輸出速度是 `decodeTokens ÷ decodeMs`，讀的那一側算（`@nexus/wire` 的 `outputTokensPerSecondOf`）。
 *
 * ## 輪怎麼數：沒有輪號，靠位置
 *
 * dsh 用事件上的輪號，只數「至少有一個已結束步」的輪。我們的 `turn/start` 不帶輪號，所以
 * 看位置：`message` 與 `goal` 開一輪，**`resume` 併回前一輪**——核准之後的那顆 `turn/start`
 * 在 dsh 那側是同一輪裡的等待，不是新的一輪；直接數 `turn/start` 會讓每次核准多算一輪。
 * 一輪要等到它的第一顆 `model/end` 才算數：沒叫到模型的輪不算，同 dsh。
 *
 * **前景 subagent 那份沒有 `turn/start`**（入口點只包 root 的輪），一份就是一次委派，整份算一輪。**背景的每一輪**（派出去與每次
 * `subagent.send`）各有 `turn/start`／`turn/end`（`harness/apps/harness/src/background-subagents.ts`），照一般的輪數。
 *
 * ## 數字是逐份日誌的
 *
 * subagent 的模型呼叫與工具事件寫進它自己那份（`forCall`），所以 **root 那份的 `steps` 不是
 * 整場的總數**。要整場的就把每一份各折一次再加。
 *
 * ## 工具耗時與兩個清空點
 *
 * `tool/call` → `tool/result` 以 `callId` 配對，同 dsh。沒配到的呼叫在輪收尾時丟掉——dsh 只有
 * `turn/end`，我們的失敗是另一顆 `turn/failed`，兩顆都丟。**另外在 `session/end-seed` 丟**：
 * dsh 沒有這條路。沒丟的話，崩潰前那顆沒配對的 `tool/call` 會跟重啟 resume 之後的結果配上，
 * `toolMs` 吃進人不在鍵盤前的那一整段。
 *
 * **核准的等待不進帳**，靠的是兩條：被閘門中斷的那一輪以 `turn/end` 收尾（清空），resume
 * 之後同一個 `callId` 再記一顆 `tool/call`（覆寫派發時間）。前一條是承重的，後一條是保險。
 *
 * @module
 */

import type { SessionEvent } from './session-log.js';
import { isTurnCloser, startsLogicalTurn, startsSegment } from './turn-fold.js';

/** 整份日誌的數字。必填的四格在第一個有貢獻的事件之前是 0，選填的四格是缺席。 */
export interface SessionStats {
  /** 至少叫過一次模型的輪。`resume` 併回前一輪。 */
  readonly turns: number;
  /** 結束了的模型呼叫——完成、失敗、中止都算。 */
  readonly steps: number;
  /** 模型呼叫的牆鐘總和，ms。 */
  readonly llmMs: number;
  /** 配對到的 `tool/call` → `tool/result` 牆鐘總和，ms。 */
  readonly toolMs: number;
  /** `model/start` → `model/first-token` 的總和，ms。缺席＝沒有一次呼叫記過首字；與 `ttftSteps` 同在同缺。 */
  readonly ttftMs?: number;
  /** 算進 `ttftMs` 的呼叫數。 */
  readonly ttftSteps?: number;
  /** `model/first-token` → `model/end` 的總和，ms。只算有首字、有用量、正常回來的呼叫；與 `decodeTokens` 同在同缺。 */
  readonly decodeMs?: number;
  /** 算進 `decodeMs` 的那些呼叫的輸出 token 總和。 */
  readonly decodeTokens?: number;
}

/** 折疊狀態：數字加上還在路上的邊界。純 JSON。 */
export interface SessionStatsState extends SessionStats {
  /** 目前這一輪已經算進 `turns` 了沒。 */
  readonly turnCounted: boolean;
  /** 還沒結束的那次模型呼叫。 */
  readonly openModelCall: OpenModelCall | null;
  /** 還沒落定的工具呼叫的派發時間，以 `callId` 為鍵。 */
  readonly pendingCalls: Readonly<Record<string, number>>;
}

/** 一次還在路上的模型呼叫已經看到的東西。 */
interface OpenModelCall {
  /** 它的 `model/start` 的 `seq`，首字與用量靠它認是不是自己的。 */
  readonly seq: number;
  readonly startedAt: number;
  readonly firstTokenAt?: number;
  readonly outputTokens?: number;
}

/** 一次呼叫結束時，首字延遲與解碼兩組各加多少；沒有東西可加的那一組不放 key。 */
function timingsAfter(
  state: SessionStatsState,
  open: OpenModelCall | null,
  end: SessionEvent<'model/end'>,
): Pick<SessionStats, 'ttftMs' | 'ttftSteps' | 'decodeMs' | 'decodeTokens'> {
  if (open?.firstTokenAt === undefined) return {};
  const ttft = {
    ttftMs: (state.ttftMs ?? 0) + Math.max(0, open.firstTokenAt - open.startedAt),
    ttftSteps: (state.ttftSteps ?? 0) + 1,
  };
  if (open.outputTokens === undefined || end.data.outcome !== undefined) return ttft;
  return {
    ...ttft,
    decodeMs: (state.decodeMs ?? 0) + Math.max(0, end.time - open.firstTokenAt),
    decodeTokens: (state.decodeTokens ?? 0) + open.outputTokens,
  };
}

/** 空的 `pendingCalls`，換新的時候不必每次配一個。 */
const NO_PENDING: Readonly<Record<string, number>> = Object.freeze({});

/**
 * 會話統計的單元。形狀照 dsh 的 `ProjectionDefinition`，見檔頭。
 *
 * `apply` 對不相干的事件回**同一個參照**——dsh 那側拿 `Object.is` 閘住變更流，照抄。
 */
export const sessionStatsUnit = {
  key: 'session-stats',
  stateVersion: 2,
  init: (): SessionStatsState => ({
    turns: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
    turnCounted: false,
    openModelCall: null,
    pendingCalls: NO_PENDING,
  }),
  apply: (state: SessionStatsState, event: SessionEvent): SessionStatsState => {
    if (startsLogicalTurn(event))
      return state.turnCounted ? { ...state, turnCounted: false } : state;
    if (isTurnCloser(event)) {
      return Object.keys(state.pendingCalls).length === 0
        ? state
        : { ...state, pendingCalls: NO_PENDING };
    }
    if (startsSegment(event)) {
      // `turnCounted` 不動：重啟之後的 `resume` 接的是崩潰前那一輪。
      return state.openModelCall === null && Object.keys(state.pendingCalls).length === 0
        ? state
        : { ...state, openModelCall: null, pendingCalls: NO_PENDING };
    }
    switch (event.type) {
      case 'model/start':
        return { ...state, openModelCall: { seq: event.seq, startedAt: event.time } };
      case 'model/first-token': {
        const open = state.openModelCall;
        if (open === null || open.seq !== event.data.modelCall) return state;
        return { ...state, openModelCall: { ...open, firstTokenAt: event.time } };
      }
      case 'model/usage': {
        const open = state.openModelCall;
        if (open === null || open.seq !== event.data.modelCall) return state;
        return { ...state, openModelCall: { ...open, outputTokens: event.data.outputTokens } };
      }
      case 'model/end': {
        const open = state.openModelCall;
        return {
          ...state,
          ...timingsAfter(state, open, event),
          turns: state.turnCounted ? state.turns : state.turns + 1,
          steps: state.steps + 1,
          llmMs:
            open === null ? state.llmMs : state.llmMs + Math.max(0, event.time - open.startedAt),
          turnCounted: true,
          openModelCall: null,
        };
      }
      case 'tool/call':
        return {
          ...state,
          pendingCalls: { ...state.pendingCalls, [event.data.callId]: event.time },
        };
      case 'tool/result': {
        // 自己的 key 才算：`callId` 是模型給的，叫 `constructor` 的結果不能讀到繼承來的函式、
        // 把 `toolMs` 變成 NaN。同 dsh。
        const { callId } = event.data;
        if (!Object.hasOwn(state.pendingCalls, callId)) return state;
        const dispatched = state.pendingCalls[callId]!;
        const pendingCalls = Object.fromEntries(
          Object.entries(state.pendingCalls).filter(([id]) => id !== callId),
        );
        return {
          ...state,
          toolMs: state.toolMs + Math.max(0, event.time - dispatched),
          pendingCalls,
        };
      }
      default:
        return state;
    }
  },
  view: (state: SessionStatsState): SessionStats => ({
    turns: state.turns,
    steps: state.steps,
    llmMs: state.llmMs,
    toolMs: state.toolMs,
    ...(state.ttftMs === undefined ? {} : { ttftMs: state.ttftMs, ttftSteps: state.ttftSteps! }),
    ...(state.decodeMs === undefined
      ? {}
      : { decodeMs: state.decodeMs, decodeTokens: state.decodeTokens! }),
  }),
};

/**
 * 把一份日誌從頭折到尾。
 *
 * @param events - 一份日誌的事件，照 `seq` 排。
 * @returns 那一份的數字。**只有這一份**——subagent 的在它們自己那份，見檔頭。
 */
export function deriveSessionStats(events: Iterable<SessionEvent>): SessionStats {
  let state = sessionStatsUnit.init();
  for (const event of events) state = sessionStatsUnit.apply(state, event);
  return sessionStatsUnit.view(state);
}
