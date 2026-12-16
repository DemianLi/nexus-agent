/**
 * `GET /threads` 列表上的一列（{@link ThreadSummary}）：**唯一的宣告**，型別由這裡用 `z.infer` 導出。
 *
 * 產生端（harness 的 `session-list.ts`）與向量測試用嚴格的那份（{@link ThreadSummarySchema}）；client 讀列表時照 `wire-parse.ts`
 * 先嚴格、不過再用寬鬆的那份（{@link LOOSE_THREAD_SUMMARY_SCHEMA}，剝掉沒宣告的欄位並記警告），都不過就是不認得的一列。
 * 金樣向量在 `thread-summary-vectors.json`。
 *
 * @module
 */

import { z } from 'zod';

/** 宣告本身：物件工廠當參數，同一份宣告產出嚴格與寬鬆兩份，同 `channel-schema.ts`。 */
function declareThreadSummary(object: typeof z.strictObject) {
  /**
   * 列表上的一列。形狀照 dsh 的 `SessionSummary`，少掉的幾格：`origin`（subagent 不列）、`projections`（我們沒有投影快取）、
   * `agentAvailable`（dsh 後來才加，我們沒有這一格）。多的一格是 `title`：dsh 的清單列把標題放在 `projections` 的 `title` 投影裡；
   * 我們把日誌上最後一顆 `session/title` 直接放進 `title` 這一格，來源見 `@nexus/core` 的 `SessionTitleSource`。
   */
  return object({
    threadId: z.string(),
    /** Unix epoch 毫秒：`max(建立時間, 最後一則人打的字的時間)`，同 dsh。 */
    updatedAt: z.number(),
    /**
     * 這台 server 上這條 thread 的 agent 在跑：有一輪在跑或排著要跑，**或停在等人回答**（核准、提問、計劃審核），
     * 同 dsh 的 `agent/status`（等核准發生在一輪裡面）。按了停止之後停住的那幾件不算。之後的切換走
     * `THREAD_FEED_PATH` 的 `ThreadStatusFrame`，兩邊是同一個判準。
     */
    running: z.boolean(),
    /** 還沒有任何一輪，同 dsh 的 `blank`。 */
    blank: z.boolean(),
    /**
     * 這條會話現在的標題：日誌上最後一顆 `session/title` 的文字（latest-wins，來源見 `@nexus/core` 的
     * `SessionTitleSource`）；一顆都沒有時（例如 18 以前的日誌，或退回標題寫不進去），照退回規則從第一則合格的人話推。**缺席不等於空白**：只有目標排的輪次的 thread 不是空白，但沒有人打過字。
     */
    title: z.string().optional(),
    /**
     * 這條是從哪條 thread 分出來的（`thread.fork`，[#1580](https://github.com/DemianLi/nexus-agent/issues/1580)），對到 dsh `SessionSummary.parentSessionId`
     * （`session-controller/src/list.ts:353-362`）。不是分叉來的不帶。子代理照舊不列，所以這一格只會指向分叉的來源。
     * 列表照會話 header 的 `parentSession` 填（#1580 刀 2），同 dsh `listFields`。
     */
    parentThreadId: z.string().optional(),
    /**
     * 會話建立的時刻（Unix epoch 毫秒），照會話 header 的 `createdAt`（#3926）。頂列 popover 的「這條對話」區塊畫它；
     * 沒送這一格的舊 server 那一列不畫。
     */
    createdAt: z.number().optional(),
    /**
     * 會話的工作目錄，照會話 header 的 `cwd`（#3926）。列得出來的每一列都等於這台 server 的工作目錄（只列這個目錄的），
     * 照樣逐列送：頂列 popover 讀目前這條的那一列，清單上沒有（這一頁新開的）就照 id 補抓
     * 這一列（web 的 `use-session-identity.ts`），不另開一條路。沒送這一格的舊 server 那一列不畫。
     */
    cwd: z.string().optional(),
  }).readonly();
}

export const ThreadSummarySchema = declareThreadSummary(z.strictObject);

/** 寬鬆的那一份：剝掉沒宣告的欄位。只給讀方用（`wire-parse.ts`）；型別同嚴格的，理由見 `channel-schema.ts` 的 `LOOSE_CHANNELS`。 */
export const LOOSE_THREAD_SUMMARY_SCHEMA = declareThreadSummary(
  z.object as unknown as typeof z.strictObject,
);

export type ThreadSummary = z.infer<typeof ThreadSummarySchema>;
