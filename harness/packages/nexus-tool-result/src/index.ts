/**
 * `@nexus/tool-result`：工具結果的**寫法**這個定義套件（決議 §3-4 第 16 條，定義套件、實作、消費者三角色分開；
 * [#1458](https://github.com/DemianLi/nexus-agent/issues/1458) Q4 (a)，Part of #1385）。
 *
 * 遷出的插件要回「這次呼叫沒有生效」的工具結果、認出這次呼叫的 `tool_call_id`、替結果標上日誌讀的錯誤碼，但**不能 import
 * `@nexus/core`**（決議 §3-4 第 17 條：外部插件只相依 SDK 與服務定義套件；#1420 的 lint 擋它）。工具作者拿
 * `toolErrorResult` 與 `ToolErrorInfo` 的位置就是這個套件。
 *
 * ## 為什麼不放 `@nexus/tools`、`@nexus/sdk`、`@nexus/session`
 *
 * - `@nexus/tools` 是**登記處接縫**的定義（token、`register`），它的測試釘死相依只有 `@langchain/core`；放進來會讓
 *   「只想註冊工具的消費者」連帶背上 core 的 peer。
 * - `@nexus/sdk` 是插件規範本身（manifest、token、一致性套件），決議第 17 條要它不相依 core。
 * - `@nexus/session` 是會話日誌的**讀法**（投影單元讀日誌）；這三個值是工具結果的**寫法**，兩邊的消費者不同，放一起名實不符。
 *
 * ## 偏離登記：只做單向轉出，實作留在 `@nexus/core`（同 `@nexus/session`，#1435 Q1 (c)）
 *
 * `markToolError` 與 `toolErrorOf` 共用 core 模組層的同一張 `WeakMap`（日誌讀的就是它），實作搬出來會出現兩張表、
 * 兩份「工具錯誤」的判準（#1458 Q4 (b) 不選的理由）。所以（抽出實作是橫跨核心的一刀，表達不出來，退到最接近的實作，同 `@nexus/session`、`@nexus/projections`）：
 *
 * - 轉出的值**留在 `@nexus/core`，由這個套件單向轉出**。相依是單向的：這個套件相依 `@nexus/core`，core 不 import 它。
 * - **`@nexus/core` 放 `peerDependencies`，`devDependencies` 留 `workspace:*`**（#1421 PM 決策 3）：不能讓安裝結果出現第二份
 *   core——兩份 core 就是兩張 `WeakMap`，標上去的碼日誌讀不到。
 * - **撤除條件**：SDK 與定義套件要發布到私有 registry 之前，把轉出的值的實作連同 `toolErrorOf` 一起搬進這個套件
 *   （屆時 core 改從這裡 import）。
 *
 * 只放今天有消費者的東西（`packages/AGENTS.md`「Require a current owner and need」）：`toolRefusal`、`toolCallIdOf`、`markToolError`
 * 與一個型別的消費者是 `@nexus/plugin-ask-user`；**`callThreadId`、`toolCallSessionAddress`**（#1469 Q4 (a)）的消費者是
 * `@nexus/plugin-present`——它的交付表以「thread＋呼叫者位址＋`callId`」為鍵，鍵的前兩段要從呼叫設定算（監聽者那一頭拿到的
 * `exec.thread`、`exec.agent` 與這兩個函式算出來的是同一個值，`thread-id-reaches-handlers.test.ts` 實測）。`ask-user` 在 #1458
 * Q1 (c) 之後不再依 thread 查答題管道，所以 #1458 時沒放；這裡是檔頭預留的「等逐條 thread 的消費者出現」。
 *
 * **`EXTERNAL_MCP_CONTENT_NOTICE`、`REFERENCE_RULE`**（#2537）的消費者是 `@nexus/plugin-mcp`：前者是它接在工具結果與資源結果本文
 * 前面的一行，後者是它系統提示詞那一句的規則子句；`@nexus/plugin-sandbox-policy` 的政策句也接 `REFERENCE_RULE`（#2557）。實作留在 core 的 `untrusted-content.ts`、只轉出不複製：`REFERENCE_RULE` 是從
 * core 的 `REFERENCE_WARNING`（harness 引用會話時用）切出來的，複製一份就有兩個出處；撤除時 `REFERENCE_WARNING` 要跟著一起搬。
 * `REFERENCE_RULE` 是提示詞的字句、不是工具結果的寫法；字句更貼切的 `@nexus/system-prompt` 只相依 `@nexus/sdk`、不 import core，
 * 轉不出它。
 *
 * **型別 `Events`、`PipelineExecution`**（#3554）的消費者是 `@nexus/plugin-workspace-changes`：訂工具管線事件要事件表與一次執行的
 * 形狀當型別。只轉出型別。
 *
 * **`approvalDenied`、`APPROVAL_REJECTED_BY_USER`、`APPROVAL_INVALID_REPLY`**（#2557）的消費者是 `@nexus/plugin-sandbox-policy` 的升級工具：
 * 問人被拒或回覆認不得時，它放在拒絕結果 `error` 上的 `ToolErrorInfo`，碼與核准閘門（core 的 `approval.ts`）同一組。實作留在 core 的
 * `tool-error-codes.ts`。
 *
 * @module
 */

export {
  APPROVAL_INVALID_REPLY,
  APPROVAL_REJECTED_BY_USER,
  approvalDenied,
  callThreadId,
  EXTERNAL_MCP_CONTENT_NOTICE,
  markToolError,
  REFERENCE_RULE,
  toolCallIdOf,
  toolCallSessionAddress,
  toolRefusal,
} from '@nexus/core';

// 事件表與工具呼叫視圖的型別（#3554）：訂 `events` handle 的插件宣告 `subscribes` 與監聽者簽名要用。
export type { Events, PipelineExecution } from '@nexus/core';

// 錯誤碼的型別：`markToolError` 的第二個參數、`rootOnly` 拒絕樁與升級工具拒絕結果的 `error`。
export type { ToolErrorInfo } from '@nexus/core';
