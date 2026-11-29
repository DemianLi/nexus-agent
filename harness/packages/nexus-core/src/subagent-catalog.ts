/**
 * 子代理的**父端目錄**：父會話日誌上的 `subagent/catalog`，一顆指一份子會話日誌，並指回派它的那一顆 `tool/call`
 * （[#1023](https://github.com/DemianLi/nexus-agent/issues/1023)，地圖 [#1015](https://github.com/DemianLi/nexus-agent/issues/1015)）。
 *
 * ## 照 dsh 的那一半
 *
 * dsh 的子代理連結分在兩頭（`packages/subagent/subagent/src/catalog.ts`、`descriptor.ts`，`5badb15`）：
 *
 * - **父 → 子**：父會話自己的 required 事件 `subagent/catalog { version, childId, childCreatedAt, mode, label }`，
 *   是直接子代理的持久權威（Agent Note `2026-09-01-parent-owned-subagent-catalog`）。只發布**成功的事實**：一次性的
 *   子代理在 provider 交出本地子會話之後、run 回到呼叫端之前寫；continuable 先接受第一句話、再寫目錄、最後回 id。
 * - **子 → 父**：子會話的 header `parentSession`。子日誌裡的 `subagent/descriptor` 記身分與組成，不指回呼叫。
 *
 * 這裡照抄事件名、寫在父那一份、只發布成功的事實；子 → 父照舊靠 header 的 `parentSession`。
 *
 * ## 多一格 `callId`：標準沒有這個功能，不是表達不出來
 *
 * dsh 的目錄**不指呼叫**。它的子代理工具標成可併發（`tool-subagent` 的 `isConcurrencySafe: () => true`），同一步派兩個時
 * 兩顆 catalog 的先後對不回各自的呼叫；前景 run 的結果值帶著子會話 id（`{ kind: 'foreground', runId }`），但那是工具的
 * `value`，不落盤。#1023 要從子日誌找得到派它的那一輪與那一顆 `tool/call`，所以多記 `callId`。**這不是偏離規則說的
 * 「基礎建設表達不出來」**，是標準沒有、卡上要的功能，射程只有這一格。
 *
 * ## 沒抄的三格
 *
 * - `version`：dsh 的 catalog 自帶載荷版本，因為它的折疊對每一種載荷嚴格驗；我們的詞彙版本是整份日誌一個
 *   （`SESSION_LOG_FORMAT_VERSION`），同其餘每一種事件。
 * - `childCreatedAt`：子會話的 header 在持久化那一側自己蓋 `createdAt`（`attachSessionPersistence`），寫目錄的一方
 *   拿不到同一個值；這顆事件自己的 `time` 就是子會話出生的那一刻。
 * - `label`：dsh 的 `label` 是委派的短描述；我們的 `task`／`subagent` 只有 `description`，**那是整段任務**，不是標籤，
 *   抄進來等於把任務全文複製一份到目錄。
 *
 * ## 「那一輪」從位置讀，不另記
 *
 * 我們的 `tool/call` 沒有 `turn`（見 `session-log.ts` 的 `tool/call`）。root 那份以落在哪一對 `turn/start`／`turn/end`
 * 之間定輪，所以 {@link subagentLinks} 往前折一遍，到 catalog 那顆為止記著：最近一顆同 `callId` 的 `tool/call` 與最近一顆**開邏輯輪的**
 * `turn/start`（`turn-fold.ts` 的邏輯輪：`resume` 是回覆核准、接著上一輪，不另開一輪——同評分與會話統計對「輪」的那一份判法）。
 * **不全檔搜 `callId`**：被核准閘門中斷的呼叫 resume 之後以同一個 `callId` 再記一顆（`session-log.ts` 的 `tool/call`），
 * 供應商的 id 也不保證全域不重複；記著的那一顆一定是同一輪裡最近的那一次派出（新的邏輯輪一開就清）。
 *
 * @module
 */

import type { SessionLog, SessionEvent } from './session-log.js';
import { foldTurn, initialTurnFold } from './turn-fold.js';

/** 子代理的生命週期：前景跑完就結束（`one-shot`），背景的收得到後續的話（`continuable`）。同 dsh 的 `mode`。 */
export type SubagentCatalogMode = 'one-shot' | 'continuable';

/** `subagent/catalog` 的載荷。 */
export interface SubagentCatalogData {
  /** 子會話的 id（`<root>/<runId>`，見 `SessionRegistry`），就是子日誌 header 的 `id`。 */
  readonly childId: string;
  /** 派它的那一顆 `tool/call` 的 `callId`。dsh 沒有這一格，見檔頭。 */
  readonly callId: string;
  readonly mode: SubagentCatalogMode;
}

/**
 * 在父那一份記一顆 `subagent/catalog`。**記不進去就往外拋，派出失敗**（[#1702](https://github.com/DemianLi/nexus-agent/issues/1702)），
 * 照 dsh：目錄是直接子代理的持久權威，`appendCatalog` 不吞（`packages/subagent/subagent/src/catalog.ts:144`）；continuable
 * 寫不進去時撤掉剛准入的 activation 再重拋（`manager.ts:1401-1416`），錯一路回到派它的那次工具呼叫成錯誤結果
 * （`packages/core/tools/src/index.ts:1594-1595`）。少一顆目錄的子代理只剩 header 的 `parentSession` 指得回去，派出成功卻在
 * 父那一頭查不到，比派出失敗難查。撤回由呼叫的人做：前景的在 `registry.ts` 的 `pickSessionForCall`、背景的在
 * `harness/apps/harness/src/background-subagents.ts` 的 `start`。
 *
 * @param parent - 派它的那一份（今天一律是 root：子代理不再派子代理）。
 * @param data - 那一顆的載荷。
 * @throws `append` 拋的錯，原樣。
 */
export function appendSubagentCatalog(parent: SessionLog, data: SubagentCatalogData): void {
  parent.append('subagent/catalog', data);
}

/** 一顆目錄解出來的連結。 */
export interface SubagentLink extends SubagentCatalogData {
  /** 那顆 `subagent/catalog` 在父日誌上的 `seq`。 */
  readonly catalogSeq: number;
  /** 派它的那顆 `tool/call` 的 `seq`；往回找不到（日誌被截過）就沒有。 */
  readonly callSeq?: number;
  /**
   * 那一輪起頭那顆 `turn/start` 的 `seq`：最近一顆開邏輯輪的（`turn-fold.ts`），同評分（`currentMessageFeedback`）
   * 對「輪」的鍵；往回找不到就沒有。
   */
  readonly turnSeq?: number;
}

/**
 * 父日誌上每一顆 `subagent/catalog` 解成連結，照日誌順序。**一顆都沒有就是空的**——31 以前的日誌、或沒派過子代理，
 * 讀的人照「沒記」表態（「—」），不推論成沒有子代理。
 *
 * **繼承來的前綴裡的目錄不算**（[#1579](https://github.com/DemianLi/nexus-agent/issues/1579)）：那是父會話派的子代理。照 dsh 的
 * `subagentCatalog` 投影（`packages/subagent/subagent/src/catalog.ts:121-126`，`event.seq < inheritedEventCount` 就略過，`687f282e`）。
 * 往回找派它的呼叫照樣看整份（自己區段的目錄指的呼叫不會在前綴裡，但讀法不必知道這件事）。
 *
 * @param events - 父那一份日誌的全部事件。
 * @param inheritedEventCount - 切點（`SessionLog.inheritedEventCount`）；之前的目錄略過。省略即 0。
 * @returns 每一顆的連結。
 */
export function subagentLinks(
  events: readonly SessionEvent[],
  inheritedEventCount = 0,
): readonly SubagentLink[] {
  const links: SubagentLink[] = [];
  let turns = initialTurnFold();
  /** 目前這個邏輯輪裡，每個 `callId` 最近一顆 `tool/call` 的 `seq`；新的邏輯輪一開就清。 */
  const callSeqs = new Map<string, number>();
  /**
   * 最近一個邏輯輪起頭那顆 `turn/start` 的 `seq`。**`session/end-seed` 不重設**（fold 的 `whole` 範圍）：重啟之後的 `resume` 接的
   * 是重啟前那個邏輯輪，派出去的子代理要記在那一輪（#3344 沒有說明的差異第 5 條：刻意，`subagent-catalog.turn-shapes.test.ts` 釘住）。
   */
  let turnSeq: number | undefined;
  for (const event of events) {
    turns = foldTurn(turns, event);
    if (turns.last.kind === 'open' && turns.last.logical) {
      callSeqs.clear();
      turnSeq = event.seq;
    }
    if (event.type === 'tool/call') callSeqs.set(event.data.callId, event.seq);
    if (event.type !== 'subagent/catalog' || event.seq < inheritedEventCount) continue;
    const data = event.data;
    const callSeq = callSeqs.get(data.callId);
    links.push({
      childId: data.childId,
      callId: data.callId,
      mode: data.mode,
      catalogSeq: event.seq,
      ...(callSeq !== undefined && { callSeq }),
      ...(turnSeq !== undefined && { turnSeq }),
    });
  }
  return links;
}

/**
 * 從子會話這一頭找回派它的地方：拿子日誌 header 的 `parentSession` 打開父日誌，再交給這裡。
 *
 * @param parentEvents - 父那一份日誌的全部事件。
 * @param childId - 子會話的 id（它的 header `id`）。
 * @returns 那一顆連結；父日誌上沒有這個子代理的目錄（舊日誌、或派出那一刻沒記成）就是 `undefined`。
 */
export function subagentLinkOf(
  parentEvents: readonly SessionEvent[],
  childId: string,
): SubagentLink | undefined {
  return subagentLinks(parentEvents).find((link) => link.childId === childId);
}
