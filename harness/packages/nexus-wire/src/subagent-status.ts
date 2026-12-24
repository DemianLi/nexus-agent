/**
 * 背景子代理「現在在做什麼」上線的形狀。
 *
 * 載體是協定的 `custom` 事件，`data.name` 是 {@link SUBAGENT_STATUS}，`payload` 是 {@link SubagentStatusPayload}。
 * **整份取代**（冪等）：後到的 `items` 就是現況，沒出現在裡面的 runId 就是不在了。
 *
 * - `running`：有一輪正在跑，或有一輪排著且沒被中斷暫停（`subagent.send` 一受理就轉，不等那一輪開跑）。
 * - `idle`：這條 thread 認得它、此刻沒有輪次要跑——已結算還能被 `subagent.send` 叫醒的，和被 `subagent.interrupt`
 *   中斷後暫停的，狀態字相同；還有話暫停著沒跑的另帶 `pending`。**重啟之前派出、日誌上記著身分的（`subagent/descriptor`，#1271）也是 `idle`**：
 *   載體冷讀 root 日誌的 `subagent/catalog` 認得它們，但不復活；`subagent.send` 才把它接回來（`running` 跟著那一輪起來）。
 * - **收過快照而不在 `items` 裡＝收線**（折疊器的 `subagentStatus` 是 `null` 時還沒收過，不下判斷）：這條 thread 的背景子代理載體不認得它了
 *   （thread 被拆；或重啟之前派出、但**叫不醒**的——格式 44 以前派的日誌沒有身分、檔不在了、壞了）。
 *   這時 `subagent.send` 回 `subagent_not_found`，訊息說明原因。委派卡的 meta 來自 root 日誌，重新整理之後還在，所以「歷史裡有、這裡沒有」
 *   的 runId 一律當收線。
 *
 * `pending` 是 `idle` 的子代理還排著、暫停沒跑的句數（按停時還沒被領走的話，含主代理 `send_message` 傳的；派出後還沒起跑就
 * 被按停的任務也算一句）。下一次送話它們先跑。`pendingMessageIds` 是其中帶了編號的那幾句（`subagent.send` 的 `message_id`），
 * web 靠它認自己送的哪幾句回聲還沒跑；沒跑的不一定是最後送的那幾句（跑著時後送的話插進當下那一輪，越過排著的），句數認不出來。
 * **是 0 或空的就不帶，`running` 不帶**；只送數量與編號，不送內容。
 *
 * **有背景派出的組裝，接上的當下就送一份，即使是空的**：沒收過＝不知道，空快照才分得出「還在等」與「真的收線」。
 * 重啟之後有要冷讀的子代理時，**第一份等冷讀完才送**（含叫得醒的），不先送空的——先送空的會讓它們被畫成收線、下一份才翻回來。
 * 沒有背景派出的組裝（沒設 `backgroundSubagents`）一顆都不送，`subagentStatus` 永遠是 `null`。
 *
 * **只有即時，歷史不帶**：它是「現在」的事（同 `title`），日誌上沒有對應的事件，也不為它新增。取而代之的是**新接上的下行
 * 在註冊當下先收到目前那一份**（同 #728 補送還掛著的中斷），所以重新整理、重連之後不必等下一次變動。
 *
 * **對 dsh 的偏離**：dsh 的子代理狀態走 host-wide 的 `session.control` 投影 frame；我們沒有那條通道，每條 thread 各自一條
 * 下行，所以跟 `title`、`todos` 一樣由 pump 合成 `custom` 事件。
 *
 * @module
 */

/** `custom` 事件的 `data.name`：這條 thread 的背景子代理現況。 */
export const SUBAGENT_STATUS = 'subagent/status';

export type SubagentRunStatus = 'running' | 'idle';

/** {@link SUBAGENT_STATUS} 的 `payload`。 */
export interface SubagentStatusPayload {
  readonly items: readonly {
    /** 背景子代理的編號（`bg-…`），就是 `subagent.send` 的 `run_id`。 */
    readonly runId: string;
    readonly status: SubagentRunStatus;
    /** 暫停著還沒跑的句數；正整數，沒有就不帶。 */
    readonly pending?: number;
    /** `pending` 裡帶了編號的那幾句；沒有就不帶。 */
    readonly pendingMessageIds?: readonly string[];
  }[];
}
