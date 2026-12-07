# 模型 port 只有串流，一次性的呼叫者自己收完

2026-12-07 demian 定（[#3351](https://github.com/DemianLi/nexus-agent/issues/3351)、[#3781](https://github.com/DemianLi/nexus-agent/issues/3781)）。`ModelPort` 放在定義套件 `@nexus/model`，不放 `@nexus/core`：插件不准 import core，而模型要變成提供 `ModelPort` 的插件（[#3727](https://github.com/DemianLi/nexus-agent/issues/3727)）。它只有三個成員：串流（`streamChunks`，收一個請求、回 `ModelStreamChunk` 的串流）、描述（`describeModel`）、參數預覽（`previewParams`），沒有非串流的方法。標題、摘要、eval 這類一次性的呼叫者用 `@nexus/model` 的 `collectModelStream` 把串流收完，它同時交出原始的 `finish_reason`。成員名字避開 `BaseChatModel` 已有的 `stream`／`invoke`：在 [#2363](https://github.com/DemianLi/nexus-agent/issues/2363) 刪掉 `BaseChatModel` 那一面之前，真模型與四個假模型是同一個物件、兩面都有。

## Considered Options

- **串流與非串流各一個方法（照今天 `BaseChatModel`）**：每個實作要寫兩條路，兩條路的用量欄位與完成檢查已經不一致（`cache_write_tokens` 非串流那條會映射，native 走的 content-block 串流（`convertOpenAICompletionsStream`）不會）；fetch 那一疊的帶內錯誤、閒置逾時、完成檢查只看 SSE。
- **只有串流（採用）**：同 dsh 的 adapter SPI（`LlmAdapter` 只有一個抽象方法 `stream`）。一次性的呼叫者多送 `stream` 與 `stream_options` 兩個欄位，換來每個實作只有一條路。
- **`ModelPort` 放 `@nexus/core`（原案）**：插件拿不到型別，切換（[#3383](https://github.com/DemianLi/nexus-agent/issues/3383)）的前置卡 [#3727](https://github.com/DemianLi/nexus-agent/issues/3727) 做不了。

## Consequences

- `@nexus/model` 只相依 `@langchain/core`（沒有用到 `@nexus/sdk` 的東西，宣告了會讓每個相依 `@nexus/core` 的套件在 `pnpm deploy --prod` 缺 peer）；請求與組出來的訊息先用 LangChain 的訊息型別，語彙在 #2363 換。組訊息要用 `@langchain/core` 的執行期程式（`convertOpenAICompletionsStream`、`ChatModelStream`），所以那是一般相依，不是只取型別。
- `beginAttemptReport`、`streamFailureReporter` 兩條環境通道住在 `@nexus/model`：adapter 呼叫，core 開範圍、接住回報。
- 這一步不改任何 loop 的行為：loop 與一次性的呼叫者都還沒用到 port，改走 port 與刪側通道是 #3351 剩下的部分。
