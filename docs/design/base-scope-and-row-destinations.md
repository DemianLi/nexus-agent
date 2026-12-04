# 底座範圍與清單上每一列的去處（#3382）

**狀態：已拍板（demian 2026-11-30，第 2 節 T1–T12 全照傾向）。** 必答 1–3 的去處與理由以這份為準；必答 4 的兩件開放題（manifest 的 `reload`、`REQUIRED_TREE_ENTRY_IDS` 與 `ROW_RULES`）demian 開放給設計，已照 T8、T9 定案。T11、T12 修改已合的契約文件，同一個 PR 已改 [`plugin-contract-and-kernel.md`](plugin-contract-and-kernel.md)。#2571、#2572、#2573、#3029 的正文依第 9 節補寫，#3027–#3029 與 #3383 的實作仍凍結，等 demian 說解。

| 項目 | 值 |
| --- | --- |
| 地圖 | [#3024](https://github.com/DemianLi/nexus-agent/issues/3024) |
| 設計卡 | [#3382](https://github.com/DemianLi/nexus-agent/issues/3382) |
| 前置設計 | [`plugin-contract-and-kernel.md`](plugin-contract-and-kernel.md)（#3026，已合；以下「契約文件」，K 號是它的條文編號） |
| 對照的 develop | `cda1cec9b`（`cda1cec9b4efbecba3aa7702ba55c653a0b0a302`）。卡正文寫的 `1f89fed19` 是更早的一版，下面的數字都對 `cda1cec9b` 重數過 |
| 對照表 | [`docs/design/cordis-rutis-comparison.md`](cordis-rutis-comparison.md)（以下「表」，列號 A1–A16、B1–B19、C1–C21，引用以「demian 拍板」欄為準） |
| Cordis／rutis 參考 | `references/cordis` `01b39624`、`references/rutis` `921892d9`；出處不重抄，直接指表的列號 |

翻寫界線照契約文件開頭：只對齊語意，不搬程式碼。

## 1. 這份文件管什麼

契約文件定了插件的形狀與內核語意，沒定「底座本身有多大」與「清單上每一列在新契約下變成什麼」。這份回答 #3382 的四個必答：

1. 底座的範圍（第 4 節）。
2. 宿主讀插件狀態的接縫與 18 句 import 的去處（第 5 節）。
3. 清單上 48 列非函式列的去處（第 6 節）。
4. 一列受什麼規則管，也就是容器怎麼讀 `ROW_RULES`（第 7 節）。

第 8 節列 B8、B12、B18、C5、C13 五列的落點，第 9 節列拍板之後各卡要補的正文。

**名詞。** 「底座」是 Rust 組合行程裡不能被插件取代的部分：容器（收斂迴圈、綁定圖、事件紀錄）與內核（`harness/native/sandbox-spawner/host/src/kernel/`）上已經定的強制點。「插件」是 manifest 加單一 `apply` 的那一種（K1），跑在 TS 葉子裡（契約 K13、C17）。「底座設定」是不再是清單上的列、改由底座的 manifest 宣告 schema 的設定區段（C6）。

## 2. 拍板結果

**已拍板（demian 2026-11-30，T1–T12 全照設計原本的傾向）。** 下表「結果」欄就是拍板內容，與 #3382 卡正文〈已拍板〉一致；「若之後要推翻，連動的是」只供日後翻案時查要改哪裡。

| # | 決定什麼 | 結果 | 若之後要推翻，連動的是 |
| --- | --- | --- | --- |
| T1 | 六項按名字關的環節與日誌、管線、模型呼叫、子代理、loop 的去處（第 4.1 節） | 五項是插件（重複提醒、摘要策略、觀察策略、模型用量、工具結果修剪），會話檢查點與其餘五個環節留底座 | 第 6.2 節 `@nexus/core/*` 八列的去處、#3029 批 7 |
| T2 | 子代理整個留底座，還是只留「開子對話」的容器操作、目錄與委派工具做成插件 | 整個留底座（開子對話吃容器資源、關係寫在日誌，政策旋鈕是底座設定） | `background-subagents`、`subagent-model-selection` 兩列變成插件設定 |
| T3 | 檔案工具組（`tool-fs`、`tool-fs-search` 管的那組工具）留底座，還是做成插件 | 留底座，跟 `fs` 內建服務同一邊；這份不展開 | 兩列跟著工具組變成它的插件設定 |
| T4 | 模型供應端（`live-model`、`cli-script`）是插件 | 是；`agent-default-model` 留底座設定，指向供應端那一列。型錄（宿主要列給使用者選的模型清單）由供應端用 `model.catalog@1` 提供，宿主以 M2 讀；取不到就沒有 live 模型，`--live` 起不來（`startupFailure: live` 照舊） | `live-model` 變底座設定，模型呼叫步直接內建連線 |
| T5 | 32 列 `#settings/*` 的去處 | 29 列併進底座設定、2 列變插件（`live-model`、`cli-script`）、1 列拿掉（`history-source`） | 第 6.2 節 |
| T6 | 命令的執行（今天的 `@nexus/plugin-commands`）併進底座 | 併進底座，登記處與執行同一邊；宿主不再 import 插件套件 | 宿主從底座套件子路徑 `@nexus/commands/executor` import 的三個名字（`createCommandExecutor`、`CommandAttachmentRejected`、`runsWhileBusy`）改走 handle |
| T7 | 「宿主讀插件狀態」要不要新增 manifest 的「日誌折疊狀態」宣告（第 5.1 節的 M3） | 新增，這是缺的那條接縫 | `recordedPlanMode`、`recordedSandboxMode` 改由插件自己在續接時處理 |
| T8 | manifest 的 `reload`（第 7.3 節） | (a) 拿掉 | (b)、(c) |
| T9 | `REQUIRED_TREE_ENTRY_IDS` 與 `ROW_RULES`（第 7.4 節） | (a) 併成一張 | (b) 分開、都納入 B18 |
| T10 | 配套入口第二刀（ADR 0002）不在這張決定；兩個走向對新契約的影響寫在第 6.3 節 | 兩個走向下，八列都不再是清單上的獨立列 | — |
| T11 | **修改了已拍板的 #3026 §7 批 3**：T6 讓 `commands` 不再是批 3 要補 manifest 的插件 | 批 3 拿掉 `commands`；`commands` 的 manifest 不補，命令執行的程式併進底座（第 4.2 節）。契約文件已改：§7 的清單與批 3、§14 的缺 manifest 名單 | T6 不同意時批 3 照舊 |
| T12 | **修改了已拍板的 #3026 §15.3**：該節寫 `reload` 仍管 `startup-read`、`mount-restart`、`next-thread` 三個值，第 7.1 節刪 `mount-restart`（今天沒有任何一列用它） | 刪，連同 `liveFields` 一起寫進資料檔的 schema。契約文件 §15.3 已改成兩個值 | 不同意就保留這個值，其餘不變 |

## 3. 判準

四個必答共用同一組判準，後面每一列的理由都指回它。

| 判準 | 內容 | 依據 |
| --- | --- | --- |
| P1 | **崩潰後要由期望樹與日誌重建的東西留底座**：它出錯，葉子重起也補不回來 | A10、A12 |
| P2 | **強制點留底座**：葉子被攻破時，答案不能由葉子決定（日誌寫入、工具管線的授權與閘門求值、檔案圍堵）。葉子邊界就是信任邊界 | C17、B3、K18 |
| P3 | **可關、可換的政策是插件**：今天能「按名字關掉」的環節，本來就是選配；它只透過 handle、事件與訂閱表達，不需要碰容器 | C10、A2 |
| P4 | **宿主不 import 插件的值**：宿主與插件之間只有 handle、訂閱、日誌事件、manifest 宣告的資料四種接縫 | B11、B14、C5 |
| P5 | **鷹架不進出貨**：相容葉與 vendored Cordis 只走測試路徑，最後一顆遷完就刪；底座不為它留任何名字 | C18、K14 |

## 4. 必答 1：底座的範圍

### 4.1 十一個環節

「六項」是 `src/fold.ts` 裡 `registry.disabledEntries.has(...)` 的六處（`:1688`、`:1797`、`:1830`、`:1874`、`:1891`、`:1914`，對 `cda1cec9b`）；其餘五個是卡列的環節。

| # | 環節 | 實作今天住在 | 去處 | 理由 | 依據 |
| --- | --- | --- | --- | --- | --- |
| 1 | 重複提醒 | `nexus-core/src/repeat-reminder.ts` | **插件** | 純政策，關得掉。要的只有 `agent/pre-step` 事件與讀日誌；不碰容器 | P3、C10、A2 |
| 2 | 摘要 | `summarization.ts`、`summarizer-engine.ts`、`summary-cutoffs.ts`、`summary-head.ts` | **拆兩半。** 摘要事件的型別與切點怎麼折進模型歷史：**底座**。何時摘要、怎麼產生摘要：**插件** | 模型歷史唯一從日誌推導（#2336 S2），重建靠它（P1）。摘要策略可關、可換（P3）。關掉摘要時，日誌上已有的摘要事件仍照折 | P1、P3、A12 |
| 3 | 觀察策略（先讀後改） | `observation.ts` | **插件** | 政策，不是安全邊界：它用 `tools/execute` 的閘門與 fs handle 的版本 token。若要強制，登記成宣告式規則（契約文件 5.10），葉子被攻破時它的答案不算數 | P3、K18 |
| 4 | 模型用量 | `model-usage.ts`、`token-usage.ts` | **插件** | 訂閱模型呼叫事件、寫用量事件；事件型別由底座定義 | P3、C5 |
| 5 | 會話檢查點 | `session-checkpoint-policy.ts` | **底座** | 它是步界的 flush：#2571 之後日誌寫入者是組合行程，flush 時機是日誌寫入契約的一部分；放在葉子裡，葉子可以跳過，A12 的重建就沒有依據 | P1、P2、A12、C17 |
| 6 | 工具結果修剪 | `tool-result-pruner.ts`、`tool-result-prune-log.ts` | **插件** | 政策。「修剪」這件事記成日誌事件，事件型別與折進歷史的規則屬底座，跟摘要同形 | P3、P1 |
| 7 | 會話日誌 | `session-log.ts`、`session-store.ts`、`session-format.ts`、`session-persistence.ts` | **底座** | 唯一的事實來源；寫入者在組合行程握租約與 `fsync`（#2571）。A12 的重建、K17 的事件紀錄都靠它 | P1、P2、A12、A10 |
| 8 | 工具管線 | `tool-pipeline.ts`、`tool-resolution.ts`、`tool-call-step.ts`、`tool-list-step.ts`、`tool-barrier.ts`、`tool-events.ts` | **底座**（管線）；工具本體是插件，今天就是 | 管線是授權與閘門求值的地方，每個工具呼叫都要過它（B3、K18、契約文件 5.10）。工具的實作在葉子，管線按名字呼叫 | P2、C17、B3 |
| 9 | 模型呼叫 | `model-call-step.ts`、`model-calls.ts`、`model-route.ts`、`model-selection.ts`、`stream-retry.ts`、`llm-failure.ts` | **底座**（呼叫步：重試、失敗分類、日誌三事件）；**插件**（供應端：連線、型錄、`ModelPort` 的實作） | 步與重試屬 loop（A13 的指紋與暫時性重試只寫在 Rust 收斂迴圈）；供應端是可換的（P3）。`ModelPort` 是 #3351 要定的介面 | P1、P3、A13 |
| 10 | 子代理 | `subagent-graph.ts`、`subagent-catalog.ts`、`subagent-delegation.ts`、`subagent-descriptor.ts`、`subagent-tool-filter.ts`、`subagent-turn-limit.ts` | **底座**（T2） | 開子對話占用容器資源，也受擁有者配額管，父子關係寫在日誌（`session-relationships.ts`）。留底座可以讓配額與回收照 B3、契約 K12 走。若 demian 要拆：底座只留「開子對話、關子對話」兩個容器操作，目錄與委派工具做成插件 | P1、P2、B3、契約 K12 |
| 11 | agent loop | `loop-agent.ts`、`native-loop/`、`langgraph-agent.ts` | **底座** | loop 是收斂迴圈的使用者，崩潰後從日誌續（A12）；#2573 搬進組合行程。不是清單上的一列 | P1、A10、A12 |

**C18 與切換前**：上表每一項在切換之前照舊跑在 TS 樹上。相容葉只走測試路徑、不進出貨（K14、P5），它不承載任何底座項目，所以表上沒有一列是「為了相容葉才留在底座」；`nexus-compat` 這個樹上的列隨相容葉一起刪（第 7.4 節）。

**環節 2、3、4、6 與 1 變成插件之後的樣子**：每一個是一顆 manifest 加單一 `apply` 的插件，設定 schema 在自己的 manifest 宣告（C6）；它們的實作離開 `nexus-core`，落到各自的套件（第 6.2 節的 `@nexus/core/*` 八列，五列變成它們的設定）。**按名字關掉**這件事消失：關閉就是從期望樹拿掉那一列，`fold.ts` 六處的 `disabledEntries.has(...)` 隨之刪除，底座不再在名字上分岔。環節 5 留底座，所以它的設定列併進底座設定（`session-checkpoint-policy`，第 6.2 節），關閉是一個設定值，不是一列的有無。

**agent loop 不是清單上的一列。** `--agent-loop`（`harness/apps/harness/src/cli.ts:206`、`serve-run.ts:440`，經 `assembly-root.ts:327` 的 `parseAgentLoop`）值只有 `langgraph` 與 `native`（`nexus-core/src/agent-assembly.ts:109`）。這個選擇器隨 #2363（#2336 的 K13 子卡，刪 LangGraph）消失，不需要去處；清單上的 `#settings/agent-loop` 管的是同一步平行工具呼叫的上限，是 loop 的設定，併進底座設定（第 6.2 節）。

### 4.2 #3415 要認定的九個套件

#3026 批 7（#3415）把設計第 7 節批表沒列的套件交給這張認定：`nexus-agent-loop`、`nexus-approval-channel`、`nexus-commands`、`nexus-fs`、`nexus-projections`、`nexus-session`、`nexus-skills`、`nexus-tools` 各自的 `src/provider.ts`（八份，PM 在卡上的留言），加 `nexus-tool-adapter` 的 package.json。

八份 `provider.ts` 是同一個形狀：一棵樹掛一列行程級的登記處（`ContractService` 的子類別，用 `ctx.fiber`、`ctx.effect`），插件經登記處登記工具、命令、投影、技能來源、`pre-step` listener 等，宿主經 `entries()` 之類的把手把它們折進每條 thread。它們對應的八列就是 `BUILTIN_ROW_IDS`（`builtin-rows.ts:5`）：`tools`、`projections`、`skill-sources`、`commands`、`approval-channel`、`session-lookup`、`fs`、`pre-step`。`nexus-session` 的 `provider.ts` 另有一個落盤確認提供者（`session-durability` 那一列）。

| 套件 | 提供的東西 | 去處 | 理由 |
| --- | --- | --- | --- |
| `nexus-tools` | 工具登記處、閘門、`tools/result` 觀察者、逐條 thread 的工具來源 | **底座服務**：介面 id 由底座的 manifest 宣告，提供者就是底座本身，Rust 持有登記處 | 登記是 effect，登記處的狀態要隨 effect 收（A2）；折進 thread 是工具管線的入口（環節 8）。K2：沒有「另一棵樹上的提供者列」 |
| `nexus-commands` | 命令登記處 | **底座服務** | 登記與執行同一邊（T6） |
| `nexus-projections` | 投影單元登記處（共用語意：同 key 同 `stateVersion` 引用計數共用） | **底座服務** | 推動留在每條 thread 的登記處（`createProjectionFold`），登記處就是容器的一個表 |
| `nexus-skills` | 技能來源路徑登記處 | **底座服務** | 路徑驗證在登記時；來源順序就是優先序，由期望樹順序決定（K10） |
| `nexus-agent-loop` | `pre-step` listener 登記處 | **底座服務** | `pre-step` 是 loop 的接縫（環節 11），`gate(listener)` 的退路在這裡（契約文件 5.10） |
| `nexus-approval-channel` | 答題管道（入口的事實：serve 有人、CLI 沒有） | **底座服務**，值由宿主交進來 | 管道是入口的事實，不是設定；提供者本來就不推導 |
| `nexus-session` | 會話查找、落盤確認 | **底座服務** | 查找挑法在 `@nexus/core`（`pickSessionForCall`），日誌是底座（環節 7） |
| `nexus-fs` | fs 查找（依 thread 找 fs 把手）、行程級圍堵事實 | **底座服務** | 圍堵是 P2 的強制點 |
| `nexus-tool-adapter` | 把 LangChain 工具包成容器的工具來源（`FoldedThreadSource`） | **葉子 SDK 的一部分**，不是底座也不是插件 | 對 Cordis 的相依只在 `devDependencies`（`@nexus/cordis`、`@nexus/plugin-echo`，測試用，`package.json:23`、`:25`），`src/` 沒有 Cordis 字樣；它隨 #2363（#2336 的 K13 子卡）拆。批 7 只要把 devDependencies 換成新一致性套件的夾具 |

**「底座服務」的形狀**：介面 id 加版本寫在底座的 manifest（K7 的服務鍵），提供者是底座，消費者在自己的 manifest `consumes` 宣告。八個登記處都不再是清單上的列，也不是 `ctx.fiber` 底下掛的 `Service` 子類別；它們在期望樹上仍有一格（供診斷、必掛檢查與卸載順序用），格的種類是 `base-service`（第 7.4 節）。`RowContributions` 的 12 格（`plugin-contributions.ts:22`）就是這些登記處的讀面，宿主不再「取」，由容器內建的管線直接用。

### 4.3 跟 #2336 交會

| 交會點 | 誰等誰 |
| --- | --- |
| #2573（loop 搬進組合行程）前置已寫「#2336 整串做完」 | **#2573 等 #2336**：#2362（#2336 的 K12 子卡，native 改預設）要先發過一個版本，#2363（K13 子卡，刪 LangChain／LangGraph）做完，loop 才收斂成一條。不等的話 Rust 要實作兩個 loop |
| #3342 的 `LoopAgent` interface、#3351 的 `ModelPort` | 這兩個是 TS 側的縫：Rust loop 實作的就是它們的下一個實作（#2573 正文第 1、3 點）。`LoopAgent` 已在 develop（`harness/packages/nexus-core/src/loop-agent.ts:106`）；`ModelPort`（#3351）還沒合。兩者都不等這張，也不擋這張；#2573 補正文時照它們合進去的形狀 |
| `--agent-loop` 的 `langgraph`／`native` 選擇 | 隨 #2363 刪；#3029 與 #3027 不為它留名字（P5） |
| 摘要（環節 2）的暫存層（`summary-history-staging.ts`）與「摘要不寫歷史檔」的長期方向（#2336〈長期方向〉，D221 Q2） | 不排工；跟摘要插件化同一批做時要先定，列在 #3029 批 7 的前置裡 |

### 4.4 #2571、#2572、#2573 的正文要補什麼

- **#2571**：日誌歸底座（環節 7），寫入者在組合行程；會話檢查點（環節 5）一併搬，成為日誌寫入契約的一部分，不是葉子上的 middleware。
- **#2572**：政策 hook 與攔截的搬法：閘門是工具管線（環節 8）的一部分，求值在 Rust；攔截類插件登記宣告式規則（契約文件 5.10）。觀察策略（環節 3）、工具結果修剪（環節 6）是插件，不搬進 Rust，只搬它們依賴的事件型別。
- **#2573**：照 4.3 節：等 #2336 的 #2362、#2363；loop、模型呼叫步、子代理的容器操作（環節 9、10、11）一起搬；模型供應端不搬，是插件。

## 5. 必答 2：宿主讀插件狀態的接縫

### 5.1 缺的那條接縫與四種機制

〈現況〉說缺的是一條「宿主讀插件狀態」的接縫。18 句 import 讀完之後，實際上**大半不是宿主在讀插件**：

- `assembly-root.ts:1280-1303` 是宿主**供給**：它用 `createHostServicesPlugin` 把 MCP 池、憑證、沙箱包裝等交進樹，鍵的名字從插件套件 import，只因為插件是消費者。
- `cli.ts` 與 `serve-run.ts` 的 `recorded*Mode` 是對**日誌事件**的折疊。
- `PLAN_COMMAND_NAME`、`INSTRUCTION_FILE_CANDIDATES` 等是**常數**。
- 真正的「宿主讀」只有 `assembly-root.ts:1477` 的 `services.get(WORKSPACE_CHANGES_SERVICE)` 一處。

所以這一題的答案是四種機制，加一條新的：

| 機制 | 內容 | 依據 |
| --- | --- | --- |
| M1 宿主供給 | 宿主是政策表上的提供者主體。介面 id 與版本由消費者插件的 manifest 在 `consumes` 宣告並標 `provider: host`；宿主用 codegen 產的型別實作，**不 import 插件套件**。可過橋的標在介面上（B12） | B11、B3、B12 |
| M2 宿主讀 | 宿主是政策表上的消費者主體，有自己的授權；讀就是拿一個型別化 handle。呼叫回四類錯誤 | B11、B3 |
| M3 日誌折疊狀態（**新增，T7**） | 插件在 manifest 宣告一份「由日誌折出的狀態」：事件型別、欄位、合併規則（例如取最後一筆）。Rust 照期望樹與日誌折出來，宿主和插件都從 handle 讀快照。續接時 Rust 折整份日誌，不需要把事件送進宿主；崩潰重起後同樣重建（A12）。要觀察變化走 B14 的訂閱推送 | B14、A12、C5、K17 |
| M4 搬出宿主 | 邏輯本來就屬插件，只是寫在宿主：移進插件，宿主不再知道 | P4 |
| M5 靜態值 | 常數與名字：移進政策表（政策的事實）、移進底座內建服務，或用事件取代字串比對 | B3、C5 |

**M3 為什麼新增**：沒有它，`recordedPlanMode(resumed.events)` 只有兩條路：宿主把整份日誌事件送進插件（過橋、帶時限、帶版號，貴而且不必要），或宿主繼續 import 插件的函式（違反 P4）。M3 是 B14 已定的「要觀察插件狀態就在介面宣告」的一個特例，沒有改契約文件的任何條文，只是把「狀態」的宣告形式寫出來；T7 若不同意，退路是兩個 `recorded*Mode` 改成插件自己在續接事件上處理（M4）。

**取不到時的行為（四類錯誤，宿主是呼叫端時）**：

| 收到 | 宿主怎麼做 |
| --- | --- |
| `Unavailable`（帶重試時間） | 這一次的功能回呼叫端「暫不可用」，帶重試時間，**不阻塞**（K9：跨行程一律非同步、帶時限）。必掛列的 handle 在啟動期取不到，由 B18 與啟動檢查擋下，不在執行期才發現 |
| `Expired` | 重取一次 handle 再呼叫一次；第二次仍 `Expired` 當 `Unavailable` |
| `Denied` | 政策表沒給這個主體這項授權：這是設定錯誤，由 B18 在 CI 與提交期望樹時擋下（第 7.5 節）；執行期出現就是缺陷，進稽核與診斷，該功能關閉，不重試 |
| `ContractMismatch` | 該列 `Failed`（K7）；宿主對那個功能 fail-closed，不降級到舊版 |

宿主是**提供者**時（M1），四類錯誤由消費者插件收：宿主做不到就回對應的錯誤（例如沒有工作區根時 MCP 池回 `Unavailable`），消費者用 `Option` handle 決定降級。下表「取不到時」那一欄分兩種寫。

### 5.2 逐名字表

`git grep -n "@nexus/plugin-" -- harness/apps/harness/src` 在 `cda1cec9b` 的結果，排除 `*.test.ts`、fixture，以 import 陳述為單位剔掉型別 import（開頭 `import type`，或每個名字都帶 `type`）。剩 **18 句、32 個名字**，與卡正文一致。`assembly-root.ts:61` 的 `import type { McpConnectionPool, McpCredentials }`、`background-delegation.ts:74` 的 `import type { SandboxModeController }` 是型別，不在表上；`measure/cordis-1386/coexist.ts:222` 的 `typeof import(...)` 在 `src/measure/` 底下，是型別，同樣不算。

「用法」欄的行號對 `cda1cec9b`。一句有多個名字的，逐名字一行。

| 句 | 位置 | 名字 | 方向 | 新接法 | 取不到時 |
| --- | --- | --- | --- | --- | --- |
| I01 | `assembly-root.ts:60` | `MCP_POOL_SERVICE`（用於 `:1280`） | 供給 | M1：介面 `mcp.pool@1`（mcp manifest 的 `consumes`，`provider: host`）。池是**行程級**資源，活得比一條對話長，所以不能住在對話級容器裡的插件，必須是宿主提供，經橋呼叫（B12：schema 可序列化才准標可過橋） | 宿主不收錯誤（它是提供者）。沒有池（有宿主橋的那條路）→ 宿主回 `Unavailable`；mcp 的 handle 是 `Option`，缺席＝每列自己連（同今天） |
| I01 | 同上 | `MCP_HOST_ROW_SERVICE`（`:1281`） | 供給 | M1：`mcp.host-row@1`，可過橋；有宿主時 thread 只向宿主 `open` 一份綁定 | 宿主不收錯誤（它是提供者）。宿主橋不在 → 回 `Unavailable`；mcp 該列不連線 |
| I01 | 同上 | `MCP_CREDENTIALS_SERVICE`（`:1286`） | 供給 | M1：`mcp.credentials@1`，憑證是型別化的祕密參照（C11）：`apply` 時以 handle 傳，明文不落地 | 宿主不收錯誤（它是提供者）。沒給憑證 → 回 `Unavailable`：寫了引用的列連不上（同今天）；消費者沒授權 → `Denied` 進稽核 |
| I02 | `assembly-root.ts:87` | `MCP_SANDBOX_SERVICE`（`:1291`） | 供給 | M1：`mcp.sandbox-wrapper@1` | 宿主不收錯誤（它是提供者）。回 `Unavailable`：宣告了 sandbox 的列不連線（同今天） |
| I02 | 同上 | `MCP_GUARD_SERVICE`（`:1293`） | 供給 | M1：`mcp.guard-wrapper@1` | 宿主不收錯誤（它是提供者）。回 `Unavailable`：stdio 照舊直接起（同今天「缺席或包不了＝照舊」） |
| I03 | `assembly-root.ts:89` | `GIT_STARTER_SERVICE`（`:1302`） | 供給 | M1：`workspace-changes.git-starter@1`，工作區根由宿主給 | 宿主不收錯誤（它是提供者）。沒有工作區 → 回 `Unavailable`；`workspace-changes` 那列依 `requiredWhen`（第 7.1 節）判 |
| I03 | 同上 | `WORKSPACE_CHANGES_SERVICE`（讀，`:1477`） | **讀** | M2：宿主拿 `workspace-changes.read@1` 的 handle，政策表授權宿主 | `Unavailable`（那列沒掛）→ 宿主不帶 `workspaceChanges`，功能不出現（同今天 `undefined`）；`Expired` 重取；`ContractMismatch`→ 那個功能 fail-closed |
| I04 | `assembly-root.ts:97` | `CONTAINED_FILESYSTEM`（`:1303`，傳成 `fsContainment`） | 供給（常數） | M5：「有沒有圍堵」是宿主的事實，介面 `fs.containment@1` 由**底座**的 manifest 宣告（`fs` 是底座服務，第 4.2 節）；常數由 codegen 出，宿主不 import 插件 | 宿主不收錯誤（它供給的是一個事實，不是呼叫）。沒有圍堵時不供給，`sandbox-policy` 看到 `Option` handle 為空而只貢獻那句不宣稱圍堵的政策（同今天） |
| I05 | `assembly-root.ts:108` | `SandboxModeController`（類別，`:1206`） | 供給（類別） | M4：沙箱模式的狀態住進 `sandbox-policy` 自己，控制器由那一列逐 thread 建，宿主**不建控制器**。控制器的起始值（續接的日誌記的值，新會話是 `--sandbox`）經逐 thread 的宿主服務 `sandboxPolicy` 交過去，不走列設定：列設定是行程級的，serve 的起始值逐 thread 不同；組裝回來之後，宿主再照權限組合 `start` 回的值靜默切一次。續接值由宿主用底座 `@nexus/core` 的 `recordedSandboxMode` 折（`@nexus/session` 轉出的是同一個；M3 未實作）。有圍堵時，宿主讀寫這一格（fence、git、`toolMode`、權限組合起始值、委派上限、背景委派）一律經 `sandbox.mode@1`（`@nexus/fs` 的 `sandboxModeToken`，服務名 `sandboxMode`）；沒有圍堵時沒有這一格，`toolMode` 照起始值 | 宿主對 `sandbox.mode@1` 是**呼叫端**，逐次取、不留 handle。有圍堵（這條 thread 有可寫根）時那一列必掛：沒掛，每次組裝都在建 fence 與組裝之前拋，重讀關掉它之後的每條新 thread 也是。掛了而取不到模式：組裝拒絕（啟動試組 `kernelRowsPending` 時放行）；fence、git 與背景委派逐次取，取不到就拋（**fail-closed**），不放行。沒有圍堵時不拍快照，委派照跑 |
| I06 | `cli.ts:41` | `createCommandExecutor`（`:789`） | 函式 | M5：命令執行併進底座（T6），宿主 import 底座套件的子路徑 `@nexus/commands/executor`；底座不是插件，不違反 P4 | 底座套件，不會 `Unavailable`；命令定義來自登記處 |
| I07 | `cli.ts:70` | `PLAN_COMMAND_NAME`（`:438`、`:1388`） | 常數 | M4：續接時的「計劃模式還開著」那句提示（`RESUMED_PLAN_MODE_NOTICE`，`:438`）是 plan-mode 專屬文字，移進 plan-mode 插件，由它訂閱續接事件發出；宿主只印通用的通知事件，不知道命令叫 `plan` | 不適用 |
| I07 | 同上 | `recordedPlanMode`（`:1389`） | 日誌折疊 | M3：plan-mode 宣告 `mode` 狀態（事件 `plan/mode`，取最後一筆）；續接提示由插件自己看這份狀態發 | 不適用（宿主不再讀）；插件被關時沒有狀態，也不發提示（同今天 `commands.find(...) !== undefined` 那一條） |
| I08 | `cli.ts:76` | `recordedSandboxMode`（`:1142`） | 日誌折疊 | M3：sandbox-policy 宣告 `mode` 狀態（事件 `sandbox/mode`，取最後一筆）；宿主用 `sandbox.mode@1` 讀 | `Unavailable`→ 續接照預設起算（同今天「沒有 fence 就照常從預設起算」），但有 `--workspace` 的衝突檢查改在 B18（`--sandbox` 與 `--workspace` 的關係屬必掛條件，第 7.2 節） |
| I09 | `serve-run.ts:99` | `McpConnectionPool`（`:913`） | 供給（類別） | M1：同 I01 的 `mcp.pool@1`。池的實作離開 `@nexus/plugin-mcp`，放進宿主側的套件（行程級，不屬任何對話的插件）；mcp 插件只保留使用它的那一半 | 宿主不收錯誤（它是提供者）；同 I01 |
| I10 | `serve-run.ts:100` | `recordedSandboxMode`（`:1914`） | 日誌折疊 | M3，同 I08 | 同 I08 |
| I11 | `wire-handler.ts:171` | `createCommandExecutor`（`:2437`） | 函式 | M5：命令執行併進底座（T6），宿主 import 底座套件的子路徑 `@nexus/commands/executor`；底座不是插件，不違反 P4 | 底座套件，不會 `Unavailable`；命令定義來自登記處 |
| I11 | 同上 | `CommandAttachmentRejected`（`:3587`） | 類別（錯誤） | M5：同 I06，例外類別隨命令執行併進底座，從 `@nexus/commands/executor` import | 不適用 |
| I11 | 同上 | `runsWhileBusy`（`:3549`） | 函式 | M5：同 I06，函式隨命令執行併進底座，從 `@nexus/commands/executor` import | 底座套件 |
| I12 | `thread-service-grants.ts:11` | `MCP_POOL_SERVICE`（表上 `:30`） | 授權表 | M5＋B3：變成介面 id 加版本，寫在政策表，不 import；見第 5.3 節 | 宿主是政策的維護者，不收錯誤；消費者（mcp）未授權 → `Denied`（今天是登記當下就拋），B18 在提交前就擋 |
| I12 | `thread-service-grants.ts:11` | `MCP_HOST_ROW_SERVICE`（表上 `:31`） | 授權表 | M5＋B3：變成介面 id 加版本，寫在政策表，不 import；見第 5.3 節 | 宿主是政策的維護者，不收錯誤；消費者（mcp）未授權 → `Denied`（今天是登記當下就拋），B18 在提交前就擋 |
| I12 | `thread-service-grants.ts:11` | `MCP_HOST_BRIDGE_SERVICE`（表上 `:32`） | 授權表 | M5＋B3：變成介面 id 加版本，寫在政策表，不 import；見第 5.3 節 | 宿主是政策的維護者，不收錯誤；消費者（mcp）未授權 → `Denied`（今天是登記當下就拋），B18 在提交前就擋 |
| I12 | `thread-service-grants.ts:11` | `MCP_CREDENTIALS_SERVICE`（表上 `:33`） | 授權表 | M5＋B3：變成介面 id 加版本，寫在政策表，不 import；見第 5.3 節 | 宿主是政策的維護者，不收錯誤；消費者（mcp）未授權 → `Denied`（今天是登記當下就拋），B18 在提交前就擋 |
| I12 | `thread-service-grants.ts:11` | `MCP_SANDBOX_SERVICE`（表上 `:34`） | 授權表 | M5＋B3：變成介面 id 加版本，寫在政策表，不 import；見第 5.3 節 | 宿主是政策的維護者，不收錯誤；消費者（mcp）未授權 → `Denied`（今天是登記當下就拋），B18 在提交前就擋 |
| I12 | `thread-service-grants.ts:11` | `MCP_GUARD_SERVICE`（表上 `:35`） | 授權表 | M5＋B3：變成介面 id 加版本，寫在政策表，不 import；見第 5.3 節 | 宿主是政策的維護者，不收錯誤；消費者（mcp）未授權 → `Denied`（今天是登記當下就拋），B18 在提交前就擋 |
| I13 | `thread-service-grants.ts:19` | `FS_CONTAINMENT_SERVICE`（表上 `:42`） | 授權表 | 同 I12 | 同 I12（消費者是 sandbox-policy） |
| I13 | `thread-service-grants.ts:19` | `SANDBOX_POLICY_SERVICE`（表上 `:43`） | 授權表 | 同 I12 | 同 I12（消費者是 sandbox-policy） |
| I14 | `plugin-trial.ts:17` | `McpConnectionPool`（`:72`） | 供給（類別） | M1，同 I09。試掛用的池是宿主自己建的，來源同 serve | 宿主不收錯誤（它是提供者）；同 I01 |
| I14 | 同上 | `FIRST_CONNECT_WAIT_MS`（`:75`） | 常數 | M5：數字是池的參數，跟池一起搬進宿主側的池套件 | 不適用 |
| I15 | `mcp-host-http-row.ts:14` | `hostHeaders`（`:54`） | 函式 | M4：組宿主端 HTTP 列標頭是宿主那一側的事（它服務的是宿主自己建的列），跟池一起搬進宿主側的池套件，兩邊都從那裡取 | 不適用 |
| I16 | `shared-reserved-writes.ts:18` | `INSTRUCTION_FILE_CANDIDATES`（`:51`） | 常數 | M5：「共用區裡保留不准寫的指示檔名」是政策，不是 agent-instructions 的事實。**方向反過來**：名單住進政策表，`agent-instructions` 用 `policy.reserved-paths@1` 的 handle 取它搜尋的檔名 | `Unavailable`→ 保留名單取不到時，共用區寫入 fail-closed（拒絕寫入） |
| I17 | `embed/profile.ts:14` | `name as mcpPluginName`（`:136`） | 常數（插件名） | M5：不比插件名。工具的來源列在 manifest 宣告 `tags`（mcp 標 `external-tool-source`），嵌入設定檔的過濾改看 tag，宿主不知道 mcp 這個名字 | 不適用 |
| I18 | `eval/injection-deferral/runner.ts:16` | `AGENT_INSTRUCTIONS_BUDGET_NOTICE`（`:196`） | 常數（字串） | M5：不比字串。agent-instructions 發一個型別化事件 `instructions/budget-notice`（型別在它的 manifest），評測讀日誌事件判斷 | 不適用（評測路徑）；讀日誌是 C5 的唯讀訂閱 |

**核對**：I01–I18 共 18 句；名字 3+2+2+1+1+1+2+1+1+1+3+6+2+2+1+1+1+1＝32，逐名字表正好 32 列（I01 三列、I11 三列、I12 六列、I13 兩列都逐名字拆開了），腳本核對的輸出在 PR 內文的 Evidence。

### 5.3 `thread-service-grants.ts` 怎麼變成 B3 的政策表

今天（`thread-service-grants.ts:27-48`）：鍵是模組 specifier，值是允許它讀的宿主服務名，一共兩個模組：`@nexus/plugin-mcp` 七個（含 `CHANNEL_SERVICE`）、`@nexus/plugin-sandbox-policy` 五個。不在表上的模組一個都不能讀；登記時宣告了沒授權的服務就拋，那一列起不來。

變成政策表的一類項目：

| 欄 | 今天 | 政策表 |
| --- | --- | --- |
| 主體 | 模組 specifier（字串） | 主體路徑（機關／單位／使用者／列 id，K7b、B15），出廠的授權掛在出貨的列 id 上，不再掛 specifier |
| 能力 | 服務名（從插件套件 import 的常數） | 介面 id 加版本，加宣告式綁定參數（路徑範圍、配額，K18） |
| 檢查在哪 | 登記當下（`deniedThreadServices`，執行期） | 三處：B18 驗證函式（CI 與出貨前、提交期望樹時、診斷）；綁定時 Rust 內核；被拒進稽核與診斷（B3） |
| 「不在表上就不授權」 | 預設拒絕 | 同；讀不到授權就是 `Denied` |
| 使用者自己插進來的列 | 一個都不能讀 | 同；要授權就在政策表加項目，經 K5 的入口提交 |

宿主自己也是主體，它的授權（M2）寫在同一張表，不另留一條框架直接讀的路（B11）。

## 6. 必答 3：非函式列的去處

### 6.1 重數

開工時對 `cda1cec9b` 重數（`harness/apps/harness/cordis.yml`、`cordis.serve.yml` 的頂層 `- id:`，用 `name:` 分類）：

| 類 | `cordis.yml` | `cordis.serve.yml` | 合計 | 卡正文的數字 |
| --- | --- | --- | --- | --- |
| 函式插件 | 17 | 1（`workspace-changes`） | 18 | 18 |
| `#settings/*` | 28 | 4 | 32 | 32 |
| `@nexus/core/*` 設定列 | 8 | 0 | 8 | 8 |
| 配套入口（`…/invariant`） | 8（七列 `@nexus/plugin-*/invariant` 加 `core-invariant`） | 0 | 8 | 8 |
| 合計 | 61 | 5 | **66** | 66，與 `ROW_RULES`（`plugin-row-rules.ts:28`）的 66 筆一一對得上 |

非函式列 48＝32＋8＋8，數字跟卡正文一致。

### 6.2 逐列去處

「底座設定」欄寫併進哪一個區段；「插件」欄寫變成哪一顆插件的設定。分組理由在表後。

**`#settings/*`，32 列**

| 列 id（`specifier`） | `reload` | 去處 | 區段或插件 | 依據 |
| --- | --- | --- | --- | --- |
| `thread-title`（`#settings/thread-title`） | startup-read | 底座設定 | `threads`（標題上限） | C6、C10 |
| `thread-title-llm` | startup-read | 底座設定 | `threads` | C6、C10 |
| `thread-search` | startup-read | 底座設定 | `threads` | C6、C10 |
| `session-reference` | startup-read | 底座設定 | `threads` | C6、C10 |
| `thread-capacity` | startup-read | 底座設定 | `serve`（行程資源） | C6、C10 |
| `memory-gauge` | startup-read | 底座設定 | `serve` | C6、C10 |
| `ops-endpoints` | startup-read | 底座設定 | `serve` | C6、C10 |
| `embed-login` | startup-read | 底座設定 | `serve` | C6、C10 |
| `browser-session` | startup-read | 底座設定 | `serve` | C6、C10 |
| `deliverable-files` | startup-read | 底座設定 | `threads` | C6、C10 |
| `tool-text` | startup-read | 底座設定 | `tools`（管線） | C6、C10 |
| `projection-flush` | startup-read | 底座設定 | `tools` | C6、C10 |
| `downlink` | startup-read | 底座設定 | `serve` | C6、C10 |
| `tool-result-stash` | startup-read | 底座設定 | `tools` | C6、C10 |
| `spill-policy` | startup-read | 底座設定 | `tools` | C6、C10 |
| `tool-fs-search` | next-thread | 底座設定 | `fs-tools`（T3） | C6、C10 |
| `tool-fs` | next-thread | 底座設定 | `fs-tools`（T3） | C6、C10 |
| `background-subagents` | startup-read | 底座設定 | `subagents`（T2） | C6、C10 |
| `subagent-model-selection` | startup-read | 底座設定 | `subagents`（T2） | C6、C10 |
| `live-model` | startup-read | **插件** | 新插件「模型供應端（live）」的設定（T4） | C10、A2、C17 |
| `agent-default-model`（`#settings/default-model`） | next-thread | 底座設定 | `model`（指向哪一列供應端；值是列 id，型別是 `rowRef`，第 7.2 節） | C6、C10 |
| `cli-script`（`#settings/scripted-model`） | next-thread | **插件** | 「腳本模型供應端」的設定（`turns` 就是腳本，`--dump-config` 看得到）。測試與 CLI 零設定預設用，出貨清單照舊有這一列（T4） | C10、A2、C17 |
| `recursion-limit` | next-thread | 底座設定 | `loop` | C6、C10 |
| `turn-timeout` | startup-read | 底座設定 | `loop` | C6、C10 |
| `goal-round-cap` | startup-read | 底座設定 | `loop`（操作者上限，底座強制，plugin 不能自己放寬，B3） | C6、C10 |
| `thread-deletion-store` | startup-read | 底座設定 | `threads` | C6、C10 |
| `agent-loop`（`#settings/agent-loop`） | next-thread | 底座設定 | `loop`（同一步平行工具呼叫的上限） | C6、C10 |
| `history-source` | next-thread | **拿掉** | #2336 的 D344 第 2 步（#2362 的 2a、3）把 `state`、`shadow` 拿掉之後只剩 `log` 一個值，設定沒有可選的了；跟 2a 同一批刪，在那之前照舊 | #2336 D344（#2362 的 2a、3）、C10 |
| `logger-console`（serve） | startup-read | 底座設定 | `serve` | C6、C10 |
| `attachment-images`（serve） | startup-read | 底座設定 | `serve` | C6、C10 |
| `host-tools`（serve） | startup-read | 底座設定 | `serve` | C6、C10 |
| `process-model`（serve） | startup-read | 底座設定 | `serve` | C6、C10 |

小計：底座設定 29（含 `agent-default-model`）、插件 2、拿掉 1，共 32。

**`@nexus/core/*` 設定列，8 列**（跟第 4.1 節的環節對應）

| 列 id | 去處 | 區段或插件 | 依據 |
| --- | --- | --- | --- |
| `repeat-reminder` | 插件 | 重複提醒（環節 1） | C10、A2 |
| `tool-result-pruner` | 插件 | 工具結果修剪（環節 6） | C10、A2 |
| `summarization` | 插件 | 摘要策略（環節 2 的插件那一半）；折進歷史的規則在底座 | C10、A2 |
| `observation-policy` | 插件 | 觀察策略（環節 3） | C10、A2 |
| `model-usage` | 插件 | 模型用量（環節 4） | C10、A2 |
| `session-checkpoint-policy` | 底座設定 | `session-log`（環節 5：flush 是日誌寫入契約，關閉是一個設定值，不是整列拿掉） | C6、A12、C17、B3 |
| `approval-gate` | 底座設定 | `tools`（核准閘是管線的強制點，環節 8） | C6、A12、C17、B3 |
| `session-persistence` | 底座設定 | `session-log`（環節 7；`--resume`、`--session-log` 要它在，見第 7.2 節的條件） | C6、A12、C17、B3 |

小計：插件 5、底座設定 3。

**配套入口，8 列**：見第 6.3 節；兩個走向下都不再是清單上的獨立列。

**函式插件，18 列**：不是這一題，照 #3029 的批表。

**總帳**：插件 18＋2＋5＝25；底座設定 29＋3＝32；拿掉 1；配套入口併走或拿掉 8；25＋32＋1＋8＝66。

**分組理由**：

- 「只講設定」的 `#settings/*` 列，`apply` 是空的（`harness/apps/harness/src/settings/*.ts` 檔頭都寫「這一顆不裝功能，只講設定」），消費點是宿主與底座的各個環節。C10 說清單上不再有非函式形式的列；這些列沒有功能可插，所以不是改寫成函式插件，而是**併進底座設定**：schema 在底座的 manifest 宣告一次（C6），期望樹有一個 `base` 區塊放它們。
- **列 id 保留**：今天的 `cordis.patch.yml` 與 `--patch` 靠列 id 覆寫（`cordis.yml` 檔頭），底座設定的每一項沿用原來的列 id 作鍵，所以覆寫 `config` 的既有 patch 不用改；`--dump-config` 照樣印得出來。這是遷移成本最低的做法，也是可逆的。
- **`disabled` 與 `insert` 對底座設定項**：今天對「只講設定」的列下 `disabled: true` 就是會失敗，而且那是驗收（`settings/settings-disabled.patch.yml` 檔頭：「這一份的驗收是它會失敗」，#529）。新契約沿用：底座設定項**拒收** `disabled` 與 `insert`，由 B18 在提交期望樹時擋下，訊息指向「要改值就改 `config`」。要「不要這個設定」沒有意義，值取預設就是答案。變成插件的兩列（`live-model`、`cli-script`）是普通的插件列，可以 `disabled`，照 `protectedReason` 與 `required` 判。
- 底座設定的區段只是 manifest 裡的分組，不是新的列種類：區段名 `threads`、`serve`、`tools`、`fs-tools`、`subagents`、`model`、`loop`、`session-log`。
- 變成插件的兩個 `#settings/*`（`live-model`、`cli-script`）今天也是「只講設定」（`apply` 空，`settings/live-model.ts:476`、`scripted-model.ts:59`），供應端的程式在宿主的 `model-provider.ts` 與 core 的模型綁定（`model-bind.ts`、`model-route.ts`）。T4 的傾向是把那段程式搬成 `ModelPort` 的實作（插件），兩列的設定跟著它；這是整個設計裡搬動最大的一項，T4 不同意時兩列併進底座設定的 `model` 區段，其餘不變。

### 6.3 配套入口：ADR 0002 第二刀兩個走向的影響

八個配套入口（`…/invariant`）是跨筆關係的運行時檢查，把事件流對起來看（例如命令與日誌的關係、計劃模式的轉換）。ADR 0002 第二刀（要不要拿掉）沒決定。這張不決定它，只寫兩個走向各對新契約的影響：

| | 走向一：拿掉八個 | 走向二：保留 |
| --- | --- | --- |
| 清單上的列 | 八列消失 | 八列消失（不論哪個走向，它都不應該是獨立的列：C10 的單一 `apply` 下，一顆插件只有一個入口） |
| 檢查在哪 | 不在了 | 每個檢查是所屬插件的一個**訂閱**（K10：manifest 宣告，帶 `kind: invariant`），違規寫進 K17 事件紀錄；`core-invariant` 屬底座，檢查底座自己的關係，是底座的測試與診斷，不是一列 |
| 接線防線 | 由 B18 驗證函式與組合行程的確定性模擬（A15）承接；#1827 的兩段決議需要重新寫 | 保留現有檢查的語意，載體從 Cordis 列換成訂閱 |
| 對 #3029 的影響 | 批表少掉八列的改寫，七顆插件的 `/invariant` 入口檔直接刪 | 七顆插件各自 manifest 多一個訂閱宣告，`/invariant` 入口檔併進 `src/index.ts` |
| 對 #3027 的影響 | 組裝器少一種列 | 組裝器沒有「配套入口」這一種列，仍是普通訂閱 |
| `docs/adr/0002` | 第二刀走向確定，ADR 更新結局 | 第二刀改成「保留」，ADR 更新結局 |

逐列去處（8 列都在 `cordis.yml`；依據 C10、A2、C5）：

| 列 id | 走向一：拿掉 | 走向二：保留 |
| --- | --- | --- |
| `core-invariant` | 拿掉；底座自己的關係靠組合行程的確定性模擬（A15） | 底座的訂閱（檢查底座自己的關係），是底座的測試與診斷，不是一列 |
| `commands-invariant` | 拿掉 | 底座的訂閱：命令執行併進底座（T6），所以它跟 `core-invariant` 同一邊，`@nexus/plugin-commands/invariant` 這個入口隨命令執行搬進底座 |
| `goal-invariant` | 拿掉 | `goal` 插件的訂閱（manifest 宣告，`kind: invariant`） |
| `plan-mode-invariant` | 拿掉 | `plan-mode` 插件的訂閱 |
| `present-invariant` | 拿掉 | `present` 插件的訂閱 |
| `sandbox-policy-invariant` | 拿掉 | `sandbox-policy` 插件的訂閱 |
| `todo-invariant` | 拿掉 | `todo` 插件的訂閱 |
| `workspace-changes-invariant` | 拿掉 | `workspace-changes` 插件的訂閱。**注意**：今天這一列在 `cordis.yml`，而 `workspace-changes` 只在 `cordis.serve.yml`（只有 serve 載），所以 CLI 現在就載著這個檢查、serve 之外沒有它的功能；併進插件之後，檢查跟著插件走，**CLI 就沒有這項檢查了**。要保留 CLI 的檢查就得把 `workspace-changes` 也放進 CLI 的清單，這是行為變更，列給 demian |

**T10 的結果**：這張只認定去處（第 6.2 節：配套入口併走或拿掉）；走向由 demian 在 ADR 0002 的後續決定。

## 7. 必答 4：一列受什麼規則管

### 7.1 `RowRule` 每一欄進容器的形狀

**原則**：容器讀 `ROW_RULES` 這**一份**，不另立第二份。所以這張表要搬到一個兩邊都能讀的形式：一份資料檔（JSON 或 YAML，欄位 schema 由 manifest 工具鏈 codegen 出 Rust 型別與 TS 型別），`plugin-row-rules.ts` 變成讀它的薄層。這是最容易產生第二份真相的地方，所以搬法只有一種：資料檔是來源，TS 與 Rust 都從它 codegen，不手抄。

`RowRule`（`plugin-row-rules.ts:28`）今天 8 欄；拿掉 `pluginName`，新增 `kind`（第 7.4 節）、`rewire`（B8）與 `liveFields`（契約文件 15.3），共 10 欄。

| 欄 | 今天 | 進容器的形狀 | 變化 |
| --- | --- | --- | --- |
| `id` | 列 id，表的鍵 | 同一個鍵空間，期望樹上一格的 id。**鍵不換**（既有 patch 檔不動） | 不變 |
| `kind`（新） | — | `plugin` ｜ `base-setting` ｜ `base-service`，決定下面哪幾欄適用 | 新增 |
| `specifier` | 清單上的 `name:`（模組路徑） | 只對 `plugin` 有意義：載入的定位。`base-setting` 與 `base-service` 沒有 specifier，由 `kind` 加區段名取代 | 縮小 |
| `pluginName` | 插件物件的 `name` | **拿掉**：K1 規定名字只在 manifest（`id`），程式碼不再宣告；兩個名字不同的列（`agent-default-model`、`cli-script`）因此消失這個例外 | 拿掉 |
| `reload` | `startup-read` ｜ `mount-restart` ｜ `next-thread` | 對應 C8、C9、A9：`startup-read`＝宿主起動時讀一次（26 列裡 25 列是底座設定；`live-model` 是變成插件的那一列，它的連線值與型錄在宿主起動時讀進模型清單，所以 `plugin` 也可以是 `startup-read`）；`next-thread`＝新對話用新版（A9，粒度是對話）；`mount-restart` **刪掉**（今天沒有任何一列用，型別有而無列）。欄位級的例外見 `liveFields` | 刪一個值 |
| `reloadNote` | 一句給讀的人 | 保留，診斷輸出用；`mount-restart` 才強制要寫的規則連同它刪 | 不變 |
| `rewire`（新，B8） | — | 改**接線**（不是改設定）的影響，列舉：`consumers-next-thread`（預設：只有接線被改到的消費者在下一條對話重新綁定，提供者不動，K7）或 `host-restart`（提供者是 `startup-read` 的，消費者要等宿主重起）。預設值由 `reload` 推得，只有例外才寫在表上，所以表上幾乎沒有新字 | 新增（B8 要求） |
| `protectedReason` | 17 列「關不掉」的理由 | 保留。K5 提交與 B18 檢查：期望樹要拿掉或停用一列，先查這一欄。K15：核心列不能被隔離，要停整條對話；有這一欄的列歸核心列 | 不變，多一個讀者 |
| `startupFailure` | `always` ｜ `live` | 改名 `required`，值同（`always`、`live`）。B18 的「必掛列」檢查讀它，`startup-audit.ts:96`、`:100` 的兩張導出名單由它導出，不再另算 | 改名 |
| `workspaceRequired` | 兩列，值是錯誤訊息 | 改成 `requiredWhen`：對**呼叫事實**的條件（`workspace`、`flag:resume`、`flag:session-log`），訊息仍是一欄。條件啟停交給期望樹（C11）：期望樹建構時依條件決定那一列要不要在，B18 查「條件成立而列不在」 | 一般化（第 7.2 節） |
| `liveFields`（新，契約文件 15.3） | — | 這一列設定欄位裡哪些 live（C8）：走設定訂閱不重啟，其餘走 K5 的候選切換；預設空。欄位名要能對上 manifest 的設定 schema，CI 檢查。混改走切換 | 新增 |

### 7.2 `STARTUP_READ_PLUGINS` 與表檔頭三處條件

**`STARTUP_READ_PLUGINS`**（`plugin-row-classes.ts:82`，手寫 26 顆 `NexusPlugin` 物件，由測試釘成等於表上 `startup-read` 的列）：

**拿掉**。分類只從表來，分類函式 `classOfRow(id, pluginName)`（`:148`）改成 `classOfRow(id)`，查表即得。它存在的原因是今天「列」由插件物件定義、分類要認物件；新契約下 26 列裡 25 列是底座設定（`#settings/*` 去掉 `live-model` 是 24 列，加 `session-persistence` 是 25 列），沒有插件物件可認；剩下的 `live-model` 變成插件之後，分類照樣查表，不認物件。那條「手寫名單等於表」的測試一併刪，不需要。

**表檔頭三處不在表上的條件**（`plugin-row-rules.ts:7-10`）：

| 條件 | 今天在哪 | 新容器裡 | 機制 |
| --- | --- | --- | --- |
| 給了 `--resume` 或 `--session-log` 時 `session-persistence` 要掛著，訊息依旗標與掉的原因而不同 | `assembly-root.ts` 的 `assertPersistenceFlags` | `requiredWhen: flag:resume`、`requiredWhen: flag:session-log` 寫在 `session-persistence` 這一筆，訊息依條件各一欄；B18 檢查「條件成立而列不在」 | `requiredWhen`（C11、B18） |
| `agent-default-model` 指到的那一列要在而且啟用；指到哪一列是設定值 | `model-provider.ts` 的 `resolveDefaultModel` | 設定 schema 的欄位型別 `rowRef`：值是列 id，B18 查那一列存在且啟用。不寫在表上，寫在 schema 上（每個 `rowRef` 欄位都自動受檢） | schema 型別＋B18 |
| 組裝時對 `PERMISSION_PRESETS_SERVICE` 的檢查與 `assemblyDropErrorFor`：查的是服務有沒有折進來，不是列在不在 | `assembly-root.ts` | 消費者的 `consumes` 標成必要（非 `Option`）：服務不在、提供者不 ACTIVE 就是閘門不過（K7），B18 在提交前就擋 | `consumes`＋B18 |

三處都不再是程式碼裡零散的檢查，各自落在一個已有的機制上；表檔頭那段「不在表上」的說明刪掉。

### 7.3 manifest 的 `reload`

現況：19 份 manifest 都寫 `{ code: 'restart', config: 'next-thread' }`（`nexus-sdk/src/manifest.ts:145` 驗格式，`:189` 拒收 `coexist`）；`:219` 的 `effectiveReload` 只有測試呼叫；執行期決定生效時機的是 `ROW_RULES` 的 `reload` 欄。四顆沒有 manifest（commands、memory、telemetry-otel、workspace-changes）。

| 選項 | 內容 | 評估 |
| --- | --- | --- |
| (a) 拿掉 | manifest 不帶 `reload`；生效時機只在表上，欄位級例外在表的 `liveFields` | `code` 軸在 A9 之後是常數（程式碼一律「新對話用新版」），沒有資訊；`config` 軸是政策，不該由插件自己宣告（見 (c)） |
| (b) 改成從 `ROW_RULES` 導出 | manifest 的 `reload` 由表生成，不手寫 | 導出的值跟表一樣，manifest 裡多一份衍生的字，K1「同一件事宣告兩次」的精神是不要；等於 (a) 加一份噪音 |
| (c) 照舊由插件宣告 | 插件說自己哪些欄位 live | 生效時機是政策（B3：誰能在什麼時機改什麼）。插件在葉子裡，被攻破的葉子可以謊稱「全部 live」來繞過候選切換；而且 19 份全是同一個值，沒有一份用到這個自由度 |

**選 (a)。** 理由：兩軸在 A9 與 C8、C9 拍板之後都有了新的住處（程式碼的過期粒度是 A9 的對話，設定的生效時機是表加 `liveFields`），manifest 上的 `reload` 沒有執行期讀者，也沒有資訊量。第三方插件（表上沒有的列）照今天的規則當 `next-thread`；要有 live 欄位，在表上加一筆，經 K5 提交。`manifest.ts:145` 的格式驗證、`:189` 的 `coexist` 拒收、`:219` 的 `effectiveReload` 隨它刪。

### 7.4 `REQUIRED_TREE_ENTRY_IDS`、`BUILTIN_ROW_IDS` 與 `ROW_RULES`

現況（兩個鍵不同種）：

- `ROW_RULES` 的鍵是**清單的列 id**（66 個）。
- `REQUIRED_TREE_ENTRY_IDS`（`startup-audit.ts:195`）的鍵是**樹的列 id**：`nexus-compat`、`cli`、`serve`、`BUILTIN_ROW_IDS` 的八列、`include`；不從 `ROW_RULES` 導出。
- `BUILTIN_ROW_IDS`（`builtin-rows.ts:5`）八列，另有兩列只在樹上有（`include`、`session-durability`）。

| 選項 | 內容 | 評估 |
| --- | --- | --- |
| (a) 併成一張 | 期望樹的所有列（插件列、底座設定、底座服務）同一個鍵空間，同一張表；必掛靠 `required` 欄 | 兩個鍵不同種的原因是 Cordis 的鷹架：`nexus-compat` 是相容層（C18，最後要刪）、`include` 是 Include（C14、C15 之後由事件紀錄取代）、`cli`／`serve` 是入口列。這些在新容器裡都不存在或變成普通列，鍵空間自然合一。一張表只有一份真相，B18 只查一處 |
| (b) 分開，兩者都納入 B18 | 保留兩張，B18 兩張都讀 | 兩張表有重疊的語意（「必掛」），要多一條「兩張一致」的檢查；遷移完之後兩個鍵空間其實同種，等於刻意保留一個沒有理由的分叉 |

**選 (a)。** 具體：`ROW_RULES` 的 `kind: base-service` 那一種就是今天 `BUILTIN_ROW_IDS` 的八列加 `session-durability`；它們帶 `required: always`；`cli` 或 `serve`（入口列）也是一筆 `base-service`。`nexus-compat` 不進表（P5）；`include` 不進表（C14、C15）。`REQUIRED_TREE_ENTRY_IDS` 刪掉，必掛名單由 `required` 欄導出，跟 `REQUIRED_ENTRY_IDS`（`startup-audit.ts:96`）今天的導出方式一樣。

**`BUILTIN_ROW_IDS` 由誰持有、怎麼進 B18**：持有者是表（八筆 `kind: base-service`，帶 `buildOrder` 整數，取代今天「照建的順序」的陣列順序）。進 B18：底座 manifest 宣告的每一個底座服務介面，表上必須剛好有一筆提供者是底座的 `base-service`；反過來表上每一筆 `base-service` 必須對得上一個介面（第 4.2 節八個登記處加落盤確認加入口）。

**id 不撞名**：對 `cda1cec9b` 核過，`cordis.yml` 與 `cordis.serve.yml` 的 66 個列 id 彼此不重複，也跟 `tools`、`projections`、`skill-sources`、`commands`、`approval-channel`、`session-lookup`、`fs`、`pre-step`、`session-durability`、`cli`、`serve`、`include`、`nexus-compat` 這十三個樹上的 id 沒有重複（腳本輸出在 PR 內文的 Evidence），所以合成一個鍵空間不需要改任何現有的列 id。

**時間上的限制**：這是容器啟用（#3027）之後的形狀。切換之前樹還是 TS 的 Cordis 樹，`REQUIRED_TREE_ENTRY_IDS` 與 `BUILTIN_ROW_IDS` 照舊；合一是切換那一刻做的事，不提早。

### 7.5 B18 驗證函式：輸入與檢查

B18 定一個函式，輸入**期望樹、各份 manifest、政策表**（含這張 `ROW_RULES` 資料檔），用在三處：CI 與出貨前、K5 提交期望樹時、診斷。檢查項（B18 已列的，加上這份設計補的四項）：

| 檢查 | 出處 |
| --- | --- |
| 接不上的 `consumes`、多提供者未明確接線、互等環 | B18 |
| 擁有者與共享前綴 | B18、B15、B16 |
| schema 雜湊 | B18、B10 |
| 必掛列（`required`） | B18 |
| 重複宣告（程式碼有 `name`／`inject`／`Config`，manifest 也有）拒收 | K1 |
| 同步事件型別只有本地監聽者 | K9 |
| 葉子分組：不同擁有者或發行者不共葉 | 契約 K13 |
| `liveFields` 的欄位名在 manifest schema 上 | 契約文件 15.3 |
| **新**：`requiredWhen` 條件成立而列不在 | 第 7.2 節 |
| **新**：`rowRef` 欄位指到的列存在且啟用 | 第 7.2 節 |
| **新**：政策表授權的介面 id 都在某份 manifest 上宣告（沒有指到不存在介面的授權） | 第 5.3 節 |
| **新**：表上每一列的 `kind` 與它對得上的東西一致（`plugin` 有 manifest、`base-service` 有底座介面、`base-setting` 有底座 schema 區段） | 第 7.1 節 |

## 8. B8、B12、B18、C5、C13 的落點

| 列 | 落在哪 | 一句話 |
| --- | --- | --- |
| B8 | 第 7.1 節 `rewire` 欄、第 7.3 節 | 不要 realm；改接線就是改期望樹，只有接線被改到的消費者重新綁定，提供者不動；表的新欄標明改接線的影響，預設從 `reload` 推得 |
| B12 | 第 5.1 節 M1、第 5.2 節 I01、I09 | 可過橋標在 manifest 的介面上，schema 可序列化才准標；MCP 池由宿主提供、經橋呼叫，目錄與編解碼由 manifest 產生 |
| B18 | 第 7.5 節 | 一個驗證函式，輸入期望樹、manifest、政策表；用在 CI、提交、診斷；補了四項檢查 |
| C5 | 第 5.1 節 M3、M5、第 5.2 節 I07、I18 | 不開放可攔截的 `internal/*`；框架通知是對 K17 事件紀錄的唯讀訂閱，I07 與 I18 是兩個用法：插件自己訂閱續接事件、評測讀日誌事件 |
| C13 | 第 7.1 節 `protectedReason`、`required`、第 6.2 節 | 插件不寫清單；自我停用改為宿主依 A16 隔離，狀態進 K17，重啟仍有效；核心列（有 `protectedReason` 或 `required`）不能被隔離，要停整條對話（K15） |

## 9. 拍板之後要補的正文

拍板已在 2026-11-30 做完，這份合進 develop、合併後那一輪綠了之後補寫，內容照下面：

| 卡 | 補什麼 |
| --- | --- |
| #2571 | 第 4.4 節：日誌與會話檢查點歸底座，寫入者在組合行程 |
| #2572 | 第 4.4 節：閘門屬工具管線，求值在 Rust；觀察策略與工具結果修剪是插件，不搬 |
| #2573 | 第 4.3、4.4 節：等 #2336 的 #2362、#2363；loop、模型呼叫步、子代理的容器操作一起搬；供應端不搬 |
| #3029 | **批 3 拿掉 `commands`（T11）**；批 7 的內容改成第 6.2 節與第 4.2 節：九個套件（八個登記處、`nexus-tool-adapter`）的去處；五顆 `@nexus/core/*` 插件與兩顆模型供應端插件各一批或併進批 2；`measure/cordis-1386/` 與測試量具的 import 照 M1–M5 |
| #3027 | `ROW_RULES` 變成資料檔，期望樹有 `base` 區塊與 `base-service` 列；`REQUIRED_TREE_ENTRY_IDS` 在切換時併進表 |
| #3028 | 政策表的格式、`consumes` 的 `provider: host`、manifest 的日誌折疊狀態宣告（M3）、`tags`、`liveFields` 的 CI 檢查 |

**不受這張影響的**：#3027–#3029 與 #3383 的實作仍凍結，等 demian 說解。
