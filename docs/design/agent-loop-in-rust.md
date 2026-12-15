# agent loop 搬進每條對話的 Rust 組合行程（#2573）

**狀態：決定已拍板（demian 2026-12-15，#2573〈決定〉1–12）。** 實作還沒開始：今天 loop 仍在葉子（Node）裡跑，組合行程的 `hello` 帶 `runs_loop: false`（`harness/native/sandbox-spawner/host/src/composition/mod.rs:305`）。實作拆成子卡 S1–S11，正文在這份合進去之後照它開。

| 項目 | 值 |
| --- | --- |
| 主卡 | [#2573](https://github.com/DemianLi/nexus-agent/issues/2573) |
| 設計卡（S0） | [#4166](https://github.com/DemianLi/nexus-agent/issues/4166) |
| 對照的 develop | `06a730ed8`（`06a730ed85caef4fdf69798cc889150fc5d70b7c`） |
| 移動規則 | [ADR 0011](../adr/0011-move-to-rust-keeps-service-name-and-method-shape.md) |
| 前置設計 | [`plugin-contract-and-kernel.md`](plugin-contract-and-kernel.md)（#3026）、[`base-scope-and-row-destinations.md`](base-scope-and-row-destinations.md)（#3382） |

以下 `path:line` 都對上面那個 develop，路徑相對 repo 根；只寫 `composition/…`、`pair_protocol.rs`、`pair.rs` 的，在 `harness/native/sandbox-spawner/host/src/` 底下。

## 1. 這份文件管什麼

1. #2573 的十二項決定：答案、日期、理由（第 2 節）。
2. #2336 設計 §八 的邊界清單（`git show archive/docs-2026-11:.docs/agent-loop-off-langchain-design-2026-11-03.md` §八，對 2026-11-03 的 `cc305eb6` 列的）對今天的 develop 重列，每一項定去處（第 4 節）。
3. 橋上要加的 method 與 `pair-vectors.json` 的升版方式（第 5 節）。
4. 模型串流多經過橋一跳的延遲（決定 2 的前提，第 6 節）。

搬哪些環節（agent loop、模型呼叫步、子代理的容器操作、會話檢查點）照 [`base-scope-and-row-destinations.md`](base-scope-and-row-destinations.md) §4.1 的環節 5、9、10、11（`:72`、`:76`–`:78`），這裡不重列。

## 2. 決定（demian 2026-12-15）

十二項都是 2026-12-15 拍板，原文在 #2573〈決定〉。「理由」一欄只寫正文寫出來的理由；正文沒寫的照實標出來，並列它依據的現況。

| # | 題 | 答案 | 理由 | 落在哪張子卡 |
| --- | --- | --- | --- | --- |
| 1 | 把手（D1） | 窄把手：外層只有**送訊息、取消、等閒置**三個操作；串流走事件與會話日誌；`getState` 拿掉，測試改從日誌推導。`seedThread`、`appendLoggedMessages`、`discardSuspended`、`danglingCalls` 隨 loop 以日誌為準而消失。`LoopAgent` 不是容器上的服務，「移動時服務名與方法形狀不變」（[ADR 0011](../adr/0011-move-to-rust-keeps-service-name-and-method-shape.md)）管不到它 | 正文沒寫理由，只寫這四個成員「隨 loop 以日誌為準而消失」。依據的現況：`getState` 今天只給測試（`harness/packages/nexus-core/src/loop-agent.ts:104`）。`LoopAgent` 不在內建列（`harness/apps/harness/src/builtin-rows.ts` 的 `BUILTIN_ROW_IDS`）也不在組合行程的服務表上（`harness/native/sandbox-spawner/host/src/composition/kernel_host.rs` 的 `HOST_SERVICES`），所以 ADR 0011 不適用 | S1、S4、S5、S10 |
| 2 | 模型供應端（D4） | 供應端留在葉子當 TS 插件。橋上加一條模型串流 method（請求一則、chunk 串流框、取消框）；重試、失敗分類、日誌三事件在 Rust。`AsyncLocalStorage` 的環境通道改成串流框上的明確欄位。先量多一跳的代價：首字延遲中位數多 ≤ 5 ms、chunk 間隔中位數多 ≤ 1 ms，超過就回頭重議 | 正文沒寫理由。依據的現況：#3382 已定「模型供應端不搬，是插件」（`base-scope-and-row-destinations.md:119`）；`plugin-contract-and-kernel.md` 原本寫葉子只裝工具，兩句並存的問題在 #2573 留言（2026-12-07）記成待定，這一項就是它的答案。延遲量出來在門檻內（第 6 節） | S2、S3 |
| 3 | 落地方式（D7） | Rust loop 先藏在只有測試路徑會用的開關後面，子卡逐張合、每張 CI 綠；S11 切預設並刪葉子的 TS loop。出貨不開這個開關 | 正文：D316「不另給開關」只管 K12 的出貨退路，不適用這裡 | 全部；S11 收 |
| 4 | 子代理（D8） | 子對話跟父對話同一個組合行程，配額按擁有者算。背景子代理的工具要不要不同的葉子（不同沙箱模式），S6 開工時查清，需要就回報 | 正文沒寫理由。依據的現況：環節 10「子代理」歸底座（`base-scope-and-row-destinations.md:77`） | S6 |
| 5 | 即時框與歷史框（D2） | 即時框由 Rust 產生，歷史框照舊由 `conversation-history.ts` 產生；兩邊對 #3336 的同一批金樣向量對拍，Rust 手寫鏡像、用 `include_str!` 讀向量。合成一個產生者另開卡評估 | 正文沒寫不合成的理由；合成留給另一張卡評估 | S5（#3336 排在它之前） |
| 6 | #2572 移來的 A、B、E（D5） | A（違規記在哪）失效；B（`tool/result` 跟核准對帳）在「葉子不能再寫 `tool/call`、`tool/result`，改由 Rust 依請求與回應寫」成立時失效，做不到就照做；E（管道與政策現值由組合行程從日誌讀）做掉 | 正文：loop 進 Rust 後閘門由 Rust 判，被攻破的葉子不問就自己執行工具本體，對帳本來也擋不住（#2572 issuecomment-7443604709） | S4（`tool/call`、`tool/result` 改由 Rust 寫）、S8 |
| 7 | #2572 Q5 那四項（D6） | 照做、不再分：核准與政策事件從葉子能寫的清單拿掉；追加訊息按名字呼叫（S8），提示詞段按名字呼叫（#3625）；sandbox-policy 委派那一格改成資料；政策切換入口搬到組合行程 | 正文沒另寫理由；四項的來源是 #2572 Q5（#2573 issuecomment-6771362424） | S8、#3625 |
| 8 | 量具（D9） | 同一台機器交錯跑，量四樣：每輪多出的延遲（首字到前台、工具呼叫往返）；`append` 到落盤確認（沿用 #3566 的量具）；組合行程與葉子的 RSS（沿用 #4164 的量具）；錄製重放一致（`snapshot/` 的場景加請求基準檔，含下行框的形狀）。沒有宣告的退步擋合併 | 正文沒另寫理由；沿用既有量具 | 每張子卡；S11 做前後對照 |
| 9 | #3625 的形狀（D10） | 固定段是資料，依呼叫而變的段才是單次函式 | 正文沒寫理由 | #3625 |
| 10 | CLI（D3） | CLI 一律起一對，loop、日誌、政策都在組合行程；`cli.ts` 的 `runTurn`（`harness/apps/harness/src/cli.ts:554`）刪掉，CLI 是窄把手的一個呼叫者。推翻 `plugin-contract-and-kernel.md` 第 13.3 節「日誌與政策函式照 #2571 第 8 點與 #2572 第 7 點仍在 Node」 | 正文沒寫理由 | S10（並對齊 #2571 第 8 點、#2572 第 7 點的正文） |
| 11 | CLI 只剩組合模式 | 不帶 `--composition` 的 CLI 路徑退場，歸 #3910（擴充它的範圍）；S10 接在 #3910 之後 | 正文沒寫理由 | #3910、S10 |
| 12 | 開卡順序 | 先開 S0；S1–S11 等 S0 合進去之後照定案開成 `needs-triage` | 正文沒寫理由 | PM |

決定 10 推翻的是 `plugin-contract-and-kernel.md` 13.3 節 CLI 那一條原本的「日誌與政策函式照 #2571 第 8 點與 #2572 第 7 點仍在 Node」。#2573 正文寫這一句由 S10 一併改；#4166〈要做的事〉3 把它提前到 S0：CLI 那一條改寫成 #2573 之後的樣子並標明「#2573 之後」，13.3 開頭引 #2571、#2572 那句加括號註明決定 10 推翻 CLI 這一半。#2571 第 8 點、#2572 第 7 點的正文與程式仍由 S10 對齊。

## 3. 窄把手與移動規則

[ADR 0011](../adr/0011-move-to-rust-keeps-service-name-and-method-shape.md) 管容器上的服務：搬進 Rust 時服務名與方法形狀不變。`LoopAgent`（`harness/packages/nexus-core/src/loop-agent.ts:106`）不是服務，它是宿主組 loop 時拿到的把手，所以決定 1 能把它收成三個操作：

| 操作 | 做什麼 | 今天對應的 `LoopAgent` 成員 |
| --- | --- | --- |
| 送訊息 | 把一則使用者訊息交給這條對話的 loop，開一輪 | `streamEvents`、`stream`、`invoke` |
| 取消 | 停掉正在跑的那一輪 | 呼叫端傳的 `AbortSignal`（`configurable` 上的 `TURN_CANCEL_CONFIG_KEY`，`harness/apps/harness/src/thread-pump.ts:3180`） |
| 等閒置 | 等這條對話沒有在跑的輪 | 沒有；今天由 pump 自己追 |

輪的過程（模型文字、工具呼叫、結果）不從把手回傳：寫進會話日誌、推成事件。`withConfig` 的步數與並行上限是 Rust loop 讀的設定（底座 `loop` 區段）。今天的呼叫者：`ThreadPump`（前景）、`background-subagents.ts`（背景子代理）、撤回、`cli.ts` 的 `runTurn`；搬完之後前三者與 CLI 都只叫這三個操作（S1、S10）。

## 4. §八 邊界清單的去處

**記號**：「過橋」是 Rust loop 經橋按名字叫葉子，method 見第 5 節；「葉子保管」是過不了橋的 JS 值留在葉子（[ADR 0008](../adr/0008-conversation-container-in-rust.md)：葉子保管過不了橋的 JS 值），Rust 不直接碰。封存版之後的變化寫在「重列」一欄。

### 4.1 封存版的十項

| 項目 | 今天（path:line） | 去處 | 重列 |
| --- | --- | --- | --- |
| 工具 `execute` | `NexusTool.execute(args, exec: ToolExec)`（`harness/packages/nexus-tools/src/index.ts:161`），`tools.register`（`:575`）；native loop 經 `runTool`（`harness/packages/nexus-core/src/native-loop/agent.ts:1229`）叫 | **過橋**：`tool_call`（組合行程 → 葉子），葉子按名字找已登記的工具執行。`ToolExec` 的 `signal`（`:90`）換成那次 `tool_call` 的 `cancel` 框；`concludeTurn()`、`deferContext()`（`:95`、`:104`）收成 `tool_call` 結果裡的欄位；`interrupt()`（`:115`）要等人回覆，改成葉子在 `tool_call` 途中反向發 `tool_interrupt`（`parent` 是那次 `tool_call`）。工具本體與 `NexusTool` 物件葉子保管 | 封存版只有 `execute`；`ToolExec` 上那三個函式是之後加的（契約 `2.1.0` 起），一併定去處。`register` 今天仍收 LangChain 的 `StructuredToolInterface`（`:575`），隨 #2363 拿掉 |
| `tools/pre-execute` 監聽者 | 事件 schema 在 `harness/packages/nexus-sdk/src/hooks.ts:158`；由 `createToolPreExecuteMiddleware`（`harness/packages/nexus-core/src/tool-pipeline.ts:716`）派發 | **過橋**：`hook_call`，`hook` 是 `tools/pre-execute`、`name` 是監聽者名。payload 與回傳是資料 | 封存版把它跟 `tools.gate` 當同一件事；今天分成兩條，`tools.gate` 另列在 4.2 |
| `tools/result` 監聽者 | `tools.onResult(listener)`（`harness/packages/nexus-tools/src/index.ts:620`），由 `notifyToolResult` 發（`harness/packages/nexus-core/src/containment.ts:499`） | **過橋**：`hook_call`，`hook` 是 `tools/result` | payload 上的 `signal` 換成那次 `hook_call` 的 `cancel` 框 |
| `agent/pre-step` 監聽者 | `agentLoop.preStep(name, listener)`，`PreStepListener` 收 `BaseMessage[]` 與 `signal`（`harness/packages/nexus-agent-loop/src/index.ts:104`）；每位包成 `beforeAgent` middleware（`harness/apps/harness/src/pre-step-middleware.ts:102`）。另有工具執行緒的 `agent/pre-step`（`agent.ts:1022`） | **過橋**：`hook_call`，`hook` 是 `agent/pre-step`。這就是決定 7 的「追加訊息按名字呼叫」：`visible` 傳落盤的形狀（資料），`signal` 換成 `cancel` 框 | 今天有兩條 pre-step 通道（契約的 `preStep` 與 `ToolThread` 的事件），兩條都走同一個 `hook_call` |
| projection 監聽者 | `ProjectionUnit` 的 `init`／`apply`／`view`／`detail`（`harness/packages/nexus-core/src/projections.ts:42`），由日誌 fold 驅動（`createProjectionFold`，`:217`） | **不過橋，葉子保管**：投影不在 loop 的步裡，它跟著日誌事件走。S4 之後發號者是組合行程，事件推回葉子（#2573 issuecomment-6770612697），葉子照舊 fold | 跟封存版同 |
| 命令 handler | `handler: (invocation) => CommandResult`（`harness/packages/nexus-core/src/commands.ts:150`），由前台命令執行器叫（`harness/packages/nexus-commands/src/executor.ts:391`） | **不過橋，葉子保管**：命令不在 loop 的步裡。命令要開輪或插話時叫窄把手的「送訊息」「取消」（第 3 節） | `invocation` 上還有 `sessionLog`、`steer`、`openTurn`（`commands.ts:55`–`:110`），後兩者改成叫窄把手 |
| `join` | `sessionLookup.join(installer)`（`harness/packages/nexus-session/src/index.ts:137`），在日誌接上時由 `createSessionRunner` 叫（`harness/packages/nexus-core/src/sessions.ts:147`）；`ToolThread.join`（`harness/packages/nexus-tools/src/index.ts:538`） | **不過橋，葉子保管**：安裝者在葉子綁日誌時跑，不在 loop 的步裡 | 今天有兩個 `join` |
| `onActivationChanged` | `goals.onActivationChanged(log, listener)`（`harness/packages/nexus-goal/src/index.ts:169`），由目標續行驅動器接（`harness/apps/harness/src/goal-driver.ts:291`） | **不過橋，葉子保管**：續行由驅動器叫窄把手的「送訊息」開下一輪 | 跟封存版同 |
| `SessionLog` | `class SessionLog`（`harness/packages/nexus-core/src/session-log.ts:2464`） | **不過橋，葉子保管讀的那一份**：寫入走已有的 `log_append` 等 method（第 5 節），S4 之後發號在組合行程，葉子手上的是事件推回來 fold 出的讀面 | 跟封存版同 |
| `FsService` | `interface FsService`（`harness/packages/nexus-core/src/fs-service.ts:33`），`backend()` 仍回 deepagents 的型別（`:25`） | **不過橋，葉子保管**：工具在葉子裡執行時用，Rust loop 不碰 | deepagents 的型別還在 |
| `AbortSignal` | 每輪的停止訊號放在 `configurable`（`harness/apps/harness/src/thread-pump.ts:3180`） | **不過橋**：每一次過橋的呼叫（`tool_call`、`hook_call`、`model_stream`、`prompt_section`）用橋的 `cancel` 框取消；葉子收到一次呼叫就開一個自己的 `AbortController`，收到 `cancel` 就 abort | 跟封存版同 |
| `GoalService` | `interface GoalService`（`harness/packages/nexus-goal/src/index.ts:116`） | **不過橋，葉子保管** | 跟封存版同 |

### 4.2 重列時多出來的

| 項目 | 今天（path:line） | 去處 |
| --- | --- | --- |
| `ModelPort` | `streamChunks`、`describeModel`、`previewParams`（`harness/packages/nexus-model/src/port.ts:73`）；loop 今天不叫它，宿主先轉成 `BaseChatModel`（`harness/apps/harness/src/model-rows.ts:38`），native loop 走 `bound.invoke`（`harness/packages/nexus-core/src/native-loop/model-node.ts:93`） | **過橋**（決定 2）：`streamChunks` → `model_stream`；`describeModel` → `model_describe`（模型呼叫步的路由、窗口、token 估算要用）。`previewParams` 不過橋：它只給供應端與請求基準檔用，留在葉子 |
| 模型環境通道 | `beginAttemptReport`、`streamFailureReporter`，背後是 `AsyncLocalStorage`（`harness/packages/nexus-model/src/channels.ts:41`） | **不過橋**（決定 2）：改成 `model_stream` 的 chunk 與 result 裡的明確欄位（第 5 節） |
| `llm/stream` waterfall | `events.waterfall('llm/stream', …)`（`harness/packages/nexus-core/src/native-loop/agent.ts:1131`），環繞函式放在 `configurable` 的 `LLM_STREAM_CONFIG_KEY`（`native-loop/events.ts:32`） | **不過橋，葉子保管**：它包的是供應端的串流，供應端在葉子，所以葉子處理 `model_stream` 時把 waterfall 包在供應端外面，Rust 收到的是包過的 chunk |
| `tools.gate`（函式閘門） | `gate(listener)`（`harness/packages/nexus-tools/src/index.ts:591`） | **過橋**：`hook_call`，`hook` 是 `tools/gate`。宣告式的 `gateRules`（`:602`）是資料，今天已由 `approval_gates` 交給 Rust（`composition/approval_port.rs:32`）；函式閘門照 `plugin-contract-and-kernel.md` 5.10 是要另外授權的退路，葉子被攻破時它的答案不算數 |
| 系統提示詞段 | `SectionText = string \| (context) => string`（`harness/packages/nexus-core/src/prompt-sections.ts:72`）；`ToolThread` 的段 `text` 也可以是函式（`harness/packages/nexus-tools/src/index.ts:405`） | 照決定 9：字串的段是資料，葉子在 `register_prompt` 交給 Rust；函式的段**過橋**：`prompt_section` 按名字叫，一次請求一個結果 |
| `ToolThread` 其餘方法 | `threadSource`、`admit`、`provide`、`onDispose` 等（`harness/packages/nexus-tools/src/index.ts:469`–`:562`） | **不過橋，葉子保管**：組 thread 時在葉子裡叫，不在 loop 的步裡 |
| `sessionDurability.checkpoint` | `checkpoint(log)`（`harness/packages/nexus-session/src/index.ts:167`） | **不過橋**：會話檢查點搬進組合行程（環節 5，S7），落盤時機由組合行程決定；插件要求落盤走已有的 `log_flush` |
| `messageFeedback` | `FeedbackService`，方法都收 `log`（`harness/packages/nexus-core/src/feedback.ts:194`） | **不過橋，葉子保管**：不在 loop 的步裡 |
| 宿主的 `assembly.create` | `NexusAssembly`（`harness/apps/harness/src/cordis-root.ts:106`） | S11 刪 TS loop 時一起收：組 loop 的入口換成窄把手 |

### 4.3 重列時消失或改變的

- **LangChain 物件（封存版的 L）還沒消失**：`tools.register` 收 `StructuredToolInterface`（`harness/packages/nexus-tools/src/index.ts:575`），`PreStepListener` 收 `BaseMessage[]`（`harness/packages/nexus-agent-loop/src/index.ts:104`），`ModelRequest` 收 `BaseMessage`（`harness/packages/nexus-model/src/port.ts:54`）。#2363 拿掉之後，過橋的 payload 才都是 nexus 自己的資料形狀；S2 依 #3351、S3 依 #2363 就是這個原因。
- **相容層 `PluginRegistry` 還在**，角色從相容層換成 v2 插件貢獻折進去的目標（`harness/packages/nexus-core/src/registry.ts:1040`）；它不過橋，S11 刪 TS loop 時看還剩誰用。
- 封存版的 `approvalChannel.current()`、`skillSources`、`permissionPresets` 是資料，不在邊界清單裡，這裡不列。

## 5. 橋上的新 method

橋今天的 method（組合行程依它開的 port 收，`composition/mod.rs:277`–`:285`）：葉子執行器 `begin`、`apply`、`dispose`（組合行程 → 葉子）與 `report`、`tree`、`take_service`（葉子 → 組合行程，`composition/leaf_exec.rs:26`–`:31`）；`approval_gates`、`approval_judge`（`approval_port.rs:32`–`:34`）；`log_open`、`log_append`、`log_flush`、`log_close`（`log_port.rs:28`）；`mcp_open`、`mcp_call`、`mcp_watch`、`mcp_release`（`mcp_port.rs:28`–`:32`）；`attach`（`pair_protocol.rs:152`）。沒有 loop 要用的呼叫面。

S2 加下面這些。框的種類都是今天的 `call`、`chunk`、`result`、`cancel`（`pair_protocol.rs` 檔頭〈之後的框〉），只新增 method 名與它們的 payload：

| method | 方向 | 請求 | 回應 | 取消 |
| --- | --- | --- | --- | --- |
| `tool_call` | 組合行程 → 葉子 | 工具名、參數、呼叫身分（thread、callId、agent） | 一個 `result`：工具結果，加 `concludeTurn`（布林）與 `deferred`（補給模型的人話，照呼叫順序） | `cancel` 框；葉子 abort 那次呼叫的訊號 |
| `tool_interrupt` | 葉子 → 組合行程，`parent` 是那次 `tool_call` | `interrupt()` 的 payload | 一個 `result`：人回的值；沒有人可以回答時回錯，葉子轉成 `HumanInputUnavailable` | 外層 `tool_call` 被取消時一起收 |
| `hook_call` | 組合行程 → 葉子 | `hook`（`tools/pre-execute`、`tools/result`、`tools/gate`、`agent/pre-step`）、監聽者名、payload | 一個 `result`：監聽者的回傳（資料） | `cancel` 框 |
| `model_stream` | 組合行程 → 葉子 | 模型列名與請求（訊息、工具、供應端參數；資料） | 每個 `ModelStreamChunk` 一個 `chunk`（payload 是它的 JSON）；`result` 帶完成原因、用量與這次嘗試的回報（原本 `beginAttemptReport`、`streamFailureReporter` 的內容）| `cancel` 框；葉子 abort 供應端的請求 |
| `model_describe` | 組合行程 → 葉子 | 模型列名 | 一個 `result`：`ModelDescription` | 不需要 |
| `prompt_section` | 組合行程 → 葉子 | 段名與這次呼叫的 context | 一個 `result`：段的文字 | `cancel` 框 |
| `register_prompt` | 葉子 → 組合行程 | 固定段的名與文字、會變的段的名 | 一個 `result`（`null`） | 不需要 |

工具與監聽者的名字已經有出口：葉子驗過之後送的 `register{tools, hooks}`（`pair_protocol.rs` 檔頭〈之後的框〉）就是名稱的清單，組合行程只叫清單上的名字。

**版號與向量：**

- 不認得的 method 橋本來就回 `unknown_method`、連線不動（`pair_protocol.rs` 檔頭〈上限與違反協定〉；`pair.rs:842`），框的形狀也沒變，所以**加這些 method 不升 `PAIR_PROTOCOL_VERSION`**（`pair_protocol.rs:99`，TS `harness/packages/nexus-host-bridge/src/pair-protocol.ts:26`），`pair-vectors.json` 不動。組合行程與葉子同一個出貨物、同一個版本一起起，沒有新舊混跑。
- 改到框本身（新的 `type`、既有框加減欄位、加拒絕碼）才升：`PAIR_PROTOCOL_VERSION` 兩邊各加一，`pair-vectors.json` 的 `protocolVersion` 跟著改、`messages` 補新框的向量，三處同一張 PR。兩邊的測試都讀那個檔，版本對不上 `hello` 回 `version` 拒絕。
- 每個新 method 的 payload 另放一份向量檔 `loop-bridge-vectors.json`（跟 `approval-vectors.json`、`session-log-vectors.json` 同一層），Rust 用 `include_str!`、TS 用 import 讀同一份；每個 method 至少一顆請求、回應、錯誤、取消的向量。payload 改形狀時改這份，不升 `PAIR_PROTOCOL_VERSION`。

## 6. 模型串流多一跳的延遲（決定 2）

**結果：在門檻內，決定 2 不必重議。** 首字延遲中位數多 28–183 µs（門檻 5 ms），chunk 間隔中位數多 4–32 µs（門檻 1 ms）。

**量法**（2026-12-15，develop `06a730ed8` 加這張 PR 的量具，同一台開發機）：

- 一對行程：組合行程那一端是 Rust（`harness/native/sandbox-spawner/host/examples/model_stream_hop.rs`），用組合行程自己的 `nexus_host::pair_protocol` 編解碼與切框；葉子那一端是 Node（`harness/apps/harness/src/measure/model-stream-hop.ts`），用 `@nexus/host-bridge` 的 `encodePairMessage`、`PairFrameReader`。兩端走 Unix socket，框就是橋上的 `call`、`chunk`、`result`。跳過 `hello` 握手：它只在連線開頭一次，不在每一塊的路上。
- 假模型串流：一支 async generator，每塊之前等固定的間隔，產出一則約一百位元組的文字增量；兩臂用同一支。
- 兩臂：「葉子內直接讀」是葉子在自己行程裡讀串流，從收到請求起量；「經橋轉一跳」是 Rust 那一端送出 `model_stream` 請求起量，葉子把每一塊包成 `chunk` 框送回。每一臂只用消費串流那一方的時鐘，不跨行程比時間；所以「經橋」那一臂的首字延遲也含請求過橋那一段，就是決定 2 之後 Rust loop 叫模型多出來的全部。
- 每輪兩臂各一次、交錯（單數輪先跑直接讀），先丟 30 輪暖機，再量 300 輪；每輪 50 塊。兩種節奏：間隔 0（每塊之前只讓出一次事件迴圈，最密的情況）與間隔 5 ms。
- 量具本身不打任何端點，也不起真模型。

| 節奏 | 臂 | 首字延遲 中位數／p95（µs） | chunk 間隔 中位數／p95（µs，14,700 個間隔） |
| --- | --- | --- | --- |
| 間隔 0 | 直接讀 | 1.8／3.0 | 13.2／20.0 |
| 間隔 0 | 經橋 | 29.9／92.3 | 17.2／29.4 |
| 間隔 0 | **多出來的（中位數）** | **28.0** | **4.0** |
| 間隔 5 ms | 直接讀 | 5,677.7／5,791.7 | 5,670.3／5,775.6 |
| 間隔 5 ms | 經橋 | 5,860.5／6,328.3 | 5,702.6／5,919.1 |
| 間隔 5 ms | **多出來的（中位數）** | **182.8** | **32.3** |

間隔 5 ms 那一組多出來的比間隔 0 大：等待中的 Rust 那一端每塊都要從睡眠被叫醒，間隔 0 時它一直有東西讀。兩組多出來的都不到門檻的 1/25。

**重跑**：在 `harness/native/sandbox-spawner` 跑 `cargo build --offline --release -p nexus-host --example model_stream_hop`；再用 `model-stream-hop-cli.ts` 檔頭的指令（`TMPDIR` 指到一個短資料夾，參數依序是 peer 的路徑、輪數 300、暖機 30、塊數 50、間隔 µs），stdout 是上表的數字與 `withinBudget`。這份量測沒進 CI：要先有 cargo 產物。

**沒涵蓋的**：葉子與組合行程今天的程式都沒有這條 method，量的是框在兩個行程之間的成本，不含 S2 實作時葉子那一側叫 `ModelPort` 的開銷（兩臂都一樣會有）與 Rust loop 拿到 chunk 之後的處理；也沒量 Linux。S11 的前後對照（決定 8）會量真的「首字到前台」。
