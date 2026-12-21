# 對話級插件契約與內核語意（#3026）

> **snapshot@69e3870e（2026-12-21）**：本文記錄這個時間點的設計與決定，內文不跟著程式碼更新；現況以程式碼、ADR 與 [guardrails.md](../guardrails.md) 為準。偏離只在決策那一列加註。

**狀態：已拍板（demian 2026-11-30，第 2 節全照傾向）。** 第 7、11 題與 A10 的結論已定，與卡正文〈已拍板〉一致；〈完成的樣子〉的審改以 verifier 判定加 demian 拍板為準（demian 2026-11-30，不等 dev-rs）。已有 #3381 對照表「demian 拍板」欄的列，這裡寫成條文。

| 項目 | 值 |
| --- | --- |
| 地圖 | [#3024](https://github.com/DemianLi/nexus-agent/issues/3024) |
| 設計卡 | [#3026](https://github.com/DemianLi/nexus-agent/issues/3026) |
| 對照的 develop | `1f89fed19`（`1f89fed193cb4ac0cdce7138b4656d294290be62`） |
| Cordis 參考 | `references/cordis`，`01b39624`（`v4.0.0-rc.12`） |
| rutis 參考 | `references/rutis`，`921892d9`（核心 crate 0.19.2） |
| 對照表 | [`docs/design/cordis-rutis-comparison.md`](cordis-rutis-comparison.md)（以下「表」，列號 A1–A16、B1–B19、C1–C21，引用以「demian 拍板」欄為準） |
| 內核語意文件 | [`docs/kernel-semantics.md`](../kernel-semantics.md)（第 6 題） |
| ADR | [`docs/adr/0008-conversation-container-in-rust.md`](../adr/0008-conversation-container-in-rust.md) |
| A10 原型 | 已從版控移除，最後一版在 `52785d5bf` 的 `docs/design/a10-prototype/`（第 16 節） |

**翻寫界線**照 #3024〈規則〉：只對齊演算法與語意，不照搬函式切分、內部命名、控制流、註解、錯誤字串與測試；rutis 跟 nexus 同語言，一段程式碼都不搬。Cordis 與 rutis 只以 `references/<名>:行` 加上面的 SHA 引，或直接引表的列號（列上已有出處）。**不改 `docs/ownership/` 底下的檔**（它的出處清單 `provenance.json` 已由 #3393 合進去），只在〈內核語意文件〉連過去。

## 1. 這份文件管什麼

Q21（`archive/docs-2026-11` tag 裡的 `.docs/nexus-cordis-full-rust-2026-11-02.md:23`、`:50`）定「對話行程裡的插件樹照舊是 TS Cordis、插件寫法不變」。出貨物裡不留 Cordis（#3024）就推翻它。這份文件設計替代它的插件契約與內核語意。底座範圍與清單上每一列的去處不在這裡，在 #3382；表的 B8、B12、B18、C5、C13 五列落在 #3382。

方向（demian 2026-11-27）：用 Rust 寫 nexus 自己的容器，不引用 Cordis、rutis 的程式碼。對話級容器進每條對話的 Rust 組合行程，共用 #2569 的內核；Rust 管插件列、生命週期、依賴解析、順序、服務表；葉子行程只留一層 nexus 自己的 TS：照 Rust 的指令執行 apply 與 dispose，保管過不了橋的 JS 值；同一個葉子裡的 TS 插件在依賴解析完之後直接在行程內互叫。葉子裡不另寫一份 TS 容器。

## 2. 拍板結果與還沒做的事

**已拍板（demian 2026-11-30，全照設計原本的傾向）：**

| 題 | 結果 | 內容在 |
| --- | --- | --- |
| 7 | 選項 B：新內核卡 N1–N5 → #3028 → #3027；#2571 不等容器、跟它們並行；#2572 在 #3028 之後；#2573 最後。#3028 拆兩個 PR；契約檢查依 manifest 的 `contract` 欄分流 | 第 9 節 |
| 11 | 選項 (a)：出貨切換時改成每條對話一個 Rust 組合行程加一個 Node 葉子，single 退場；CLI 起一對。#2576 Q7 的預設改成 `per-thread`，「`single` 至少保留一個版本」不再成立 | 第 13 節 |
| A10 | 定案：Rust 擁有所有 fiber 的生命週期、葉子是帶版號的執行器、對話樹是宣告式期望樹 | 第 5.2、16 節 |
| 第二類五項預設 | 七列歸類照 PM 的；A3、A5、A8 葉子那一半照原型改寫；#1981 併進這張；新內核卡 N1–N8，N9 因第 11 題選 (a) 而要開；`ROW_RULES` 多一欄 `live` | 第 17、11.1、6、10、15.3 節 |

**還沒做的事：**

- 〈完成的樣子〉的審：不等 dev-rs（demian 2026-11-30），以 verifier 判定加 demian 拍板為準；拍板已有，剩 verifier 判定。
- 合併之後才做：#3027、#3028、#3029 正文補做法（#3028 拆兩個 PR 寫進正文）；#3029 照第 7 節拆子卡；開新內核卡 N1–N9（`needs-triage`、掛 #3024）；PM 在新內核卡開好之後以 completed 關 #2596、#2597、#2598。
- 第 13.2 節沒量到的數字，由 #3383 切換前後用同一套量具補（第 13.6 節）。

## 3. 盤點：插件今天用到的 Cordis 能力（第 1 題）

方法：`ctx.*` 與 Cordis 公開匯出的非測試、非 vendor 用法，排除註解與字串裡的誤中後逐筆判讀（走圖紀錄在 PR 內文）。**事實：插件本身直接碰 `ctx` 的很少。** 22 顆插件裡 18 顆有 `manifest`，形狀是具名匯出 `name`、`inject`、`Config`、`manifest`、`apply(ctx, config)`（例：`harness/packages/nexus-plugin-echo/src/index.ts` 的 `apply`，一行 `service(ctx, toolsToken).register(...)`）。真正大量碰 Cordis 的是「提供者模組」（`nexus-*/src/provider.ts`，`Service` 的子類別，用 `ctx.fiber`、`ctx.effect`、`ctx.provide`）、SDK（`nexus-sdk` 的 `contract.ts`、`conformance.ts`、`lint.ts`、`token.ts`、`fixtures/`）、`nexus-core` 的相容層（`registry.ts`、`load.ts`、`entries.ts`）、樹本身（`plugin-tree.ts`、`cordis-root.ts`、`startup-audit.ts`）與 `server-log.ts`。

非測試檔對 `@nexus/cordis*` 的 import：48 個檔，值 import 19 行、型別 import 49 行（`docs/ownership/README.md` 第三節；逐筆在 `docs/ownership/cordis-imports.json`）。值 import 的 19 行落在：`plugin-tree.ts`（`Context`、Loader、Include）、`server-log.ts`（logger-console）、`tool-catalog.ts`、`nexus-plugin-mcp/src/load-with-adapter.ts`、`nexus-sdk` 的 `conformance.ts`、`contract.ts`、`fixtures/boot.ts`，以及 `measure/cordis-1386/` 的量具。

下表「命中」是非測試、非 vendor、非 `measure/` 的 `ctx.<名>` 字面命中數（`rg`／`grep` 取，含註解；用來看分布，不是呼叫次數）。

| # | Cordis 能力 | 命中 | 誰在用（例） | 新契約的對應 | 列 |
| --- | --- | --- | --- | --- | --- |
| I1 | `apply(ctx, config)` 簽名、`Context` 型別 | 48 檔有 `@nexus/cordis*` 的 import（值 19 行、型別 49 行） | 每顆插件的 `index.ts` | 單一 `apply(handles, config, signal)`，`handles` 是 manifest 宣告的型別化能力 handle（K1） | C10、B9、B5 |
| I2 | 具名匯出 `name`、`inject`、`Config` | 18 顆 | 每顆有 manifest 的插件 | 不再由程式碼宣告：全部由 manifest 產生，重複宣告由 #3382 的驗證函式拒收（K1） | C10、B9 |
| I3 | `ctx.effect(…)`（登記收尾） | 38 | `nexus-tools/provider.ts`、`nexus-core/registry.ts`、`system-prompt` | effect 帶 disposer，登記在葉子；`nexus-core` 的 undo 堆疊併進來（K3） | A2、A10 |
| I4 | `ctx.fiber`（讀自己的 fiber：名字、狀態） | 39 | 每顆插件的提供者、`plugin-tree.ts` | 名字來自 manifest `id`；狀態與歸屬由內核的事件紀錄讀（K6、第 5.9 節） | A1、B19 |
| I5 | `ctx.plugin(…)`（子插件、Service 子類別） | 11 | `nexus-tools/provider.ts`、`goal`、`feedback`（多處註解寫「用 `new` 不用 `ctx.plugin`」） | 子插件是父的 effect，帶 `Mount` 來源標記（K4） | A4 |
| I6 | `ctx.provide(name, value)`、Service 建構時 provide | 4 | `nexus-core/registry.ts`、`host-services.ts` | 服務鍵＝介面 id 加版本；提供者在 manifest 宣告（K7） | B1、B10 |
| I7 | `ctx.get(name)`（選配服務）、屬性讀 `ctx.<服務>` | 15＋服務屬性（`ctx.sessions` 8、`ctx.mcpReq` 9、`ctx.fs` 5⋯） | `nexus-sdk/token.ts` 的 `service()`／`optionalService()` | 型別化 handle；選配是 `Option` handle；呼叫回四類錯誤（K2） | B5、B11 |
| I8 | `inject` 宣告與 `injectOf(need(token, range))` | 18 顆插件（19 個 manifest 檔）加 SDK 與夾具 | 每顆插件、`nexus-sdk` | manifest 的 `consumes`，閘門只看存在、ACTIVE、版本範圍（K7） | B2、B9 |
| I9 | `Service.check`、`ContractService`、`resolveIntercept`（semver 範圍合併） | `nexus-sdk/contract.ts` | 提供者 | 不帶任意檢查回呼，只留宣告式版本範圍，合併規則寫死在內核（K7） | B3、B4 |
| I10 | `ctx.on(event)`、`emit`、`parallel`、`serial`、`bail`、`waterfall` | 5（`ctx.on`）＋事件匯流排自己的 5 種 | `nexus-core/events.ts`、`session-*.ts`、`invariants.ts` | 事件型別在 manifest，先做 emit、serial、waterfall；訂閱是綁定圖的邊（K9、K10） | C1、C2、C3、C4、A8 |
| I11 | `ctx.logger` | 19（集中在 `server-log.ts` 與 `registry.ts`） | `server-log.ts`、`registry.ts`、`mcp/supervisor.ts` | #3028 的 nexus 自己的 logger；插件拿到的是 `log` handle（預設授權），內核事件另進事件紀錄（K2、第 5.9 節） | B19 |
| I12 | `ctx.root`、`ctx.registry`、`internal/*` | 只在 `nexus-sdk/lint.ts` 的禁用規則文字與 `events.ts` 的註解 | 規則文字 | 結構上不存在：沒有全域查找，沒有可攔截的 `internal/*` | B5、C5 |
| I13 | `ctx.reflect.bind`（`Context.filter`、`ctx.scope` 今天沒有用到） | 1（註解） | `nexus-core/src/events.ts:25` | 不留 Proxy 與 reflect；篩選是訂閱上的資料描述子（K10） | B5、C4 |
| I14 | Loader：`create`、`resolve`、`await`、`builtins`、`resolver` | `plugin-tree.ts`、`cordis-root.ts`、`conformance.ts`、`tool-catalog.ts`、`fixtures/boot.ts` | 樹與一致性套件 | 提交期望樹的單一入口；候選與舊版並存、健康才切換（K5、K6） | A14、C12、C7 |
| I15 | Include：patch 層、journal、CAS 寫回 | `plugin-tree.ts`、`cordis.yml` 的 `--patch` | 組裝 | 只增事件紀錄即儲存，按層 CAS；patch 是 schema 型別化的欄位級操作（第 5.8 節） | C14、C15 |
| I16 | `isolate`、`Loader` 的 isolate realm | 0（今天沒有插件用） | — | 不做；明確接線取代（K7） | B7、B8 |
| I17 | `extend`、`intercept`、mixin | 0 | — | 不做；委派 handle 只能縮小（K18） | B4、B6 |
| I18 | `ctx.accept`／`update`／`reload`（HMR 三段式） | 0（插件沒用，樹自己做換版） | `plugin-live-versions.ts` | 不做就地熱換；換版後新對話用新版（K11） | A9、C16 |
| I19 | 計時器（`setInterval`、`setTimeout` 裸用，不經 `ctx`） | 8 檔裸用 | `mcp`（6 檔）、`telemetry-otel`、`workspace-changes/src/git.ts` | 計時器是 effect：葉子 SDK 補同語意計時器（K3） | A6 |
| I20 | `FIBER_STATE`（`conformance.ts:36-46` 抄自上游的六態值表） | 1 處 | 一致性套件 | 內核自己的 `State` 定義（`kernel/mod.rs:73-80` 已有），TS 這一側由 codegen 產生，不再抄 | A1 |
| I21 | `declare module '@nexus/cordis'` 的型別擴充 | 4 處（`cordis-root.ts`、`measure/cordis-1386/` 三檔） | 樹與量具 | manifest codegen 產生 handle 型別，不靠 declaration merging | B9 |
| I22 | `ctx.config`、設定的 zod strictObject | 每顆 | 每顆插件 | schema 只在 manifest 宣告一次，codegen 產 Rust 嚴格解析型別、TS 型別與表單（第 12 節） | C6、C8 |
| I23 | 跨行程服務（宿主取服務、`expose`、過橋） | `plugin-tree.ts:194` 的 `readHostService` | 宿主 | 宿主是政策表上的主體，走同一套綁定與授權；可過橋標在 manifest 介面（#3382） | B11、B12 |
| I24 | `logger-console`、log 輸出 | `server-log.ts` | 序列化 | #3028 | — |

**沒有空白**：24 項每一項都有新對應。I16、I17、I18 在今天的程式碼裡沒有插件用，新契約把它們寫成「不做」，理由在表的拍板欄。

## 4. 現在怎麼做、dsh 怎麼做、別的做法、選哪個（第 2 題）

標準照 contributing〈技術實現標準〉：先讀懂現況與 dsh，再比至少一種別的做法。引 #3381 的列號，不重抄列上的出處。

**現在（TS Cordis 樹）**：每條對話在 Node 行程裡一棵 Cordis 樹；插件拿 `ctx`，靠 `ctx.effect` 收尾、`inject` 宣告依賴、`ctx.provide` 提供服務；Loader 與 Include 組清單。生命週期的狀態機、重載、卸載順序都在 TS（表 A1–A7、B1、B2、C12–C15 的「Cordis」那一欄）。

**dsh**：同樣用 Cordis（`@deepseek-ai/cordis` 快照），插件寫法與 nexus 今天相同；dsh 沒有 Rust 內核、沒有跨行程信任邊界、沒有宣告式授權（表 A10、B3、C17 的「另一邊差異」）。所以「照 dsh」只能答到「Cordis 的語意要保留」，答不到「容器在哪個行程、插件拿到什麼」。這一題是 contributing 的第二種偏離理由（產品需求超出 dsh 的射程：企業內部、多人共用主機、所有權政策、稽核）。

**別的做法**（同一組標準：正確性、失敗與恢復、效能、維護成本、產品需求、現有基座做不做得到）：

| | (1) 維持 TS Cordis（Q21 照舊） | (2) 葉子裡自寫 TS 容器 | (3) 容器進 Rust 組合行程，葉子只留執行器（採用，#3024） |
| --- | --- | --- | --- |
| 所有權政策 | 不通過：出貨物帶 Cordis 與 `cosmokit`（`docs/ownership/README.md` 第四節） | 通過，但等於自己重寫一份 Cordis（翻寫界線內） | 通過 |
| 失敗與恢復 | 葉子死掉，容器狀態跟著死；重建靠重新組裝 | 同左 | 容器狀態在 Rust，葉子死了由期望樹重建（A10、A12、C20、C21） |
| 信任邊界 | 插件與容器同行程，插件能碰整棵樹 | 同左 | 葉子邊界就是信任邊界，能力 handle 由 Rust 發（C17、C19、B3） |
| 兩種語言要維護的容器 | 1（TS） | 1（TS）加 Rust 內核 → **兩份**，違反「葉子裡不另寫一份 TS 容器」 | 1（Rust）加薄層 |
| 成本 | 零 | 中 | 高：22 顆插件改寫、新內核卡 8 張 |
| 現有基座 | 現在就在跑 | 可行 | 內核已合併（`kernel/`，寫這份文件時 2,535 行，三個入口回 `NotImplemented`；現在都已取代，沒有這種入口了），組合行程只有骨架 |

選 (3)：它是唯一同時過所有權政策、只維護一份容器、並讓葉子死掉不帶走容器狀態的做法。ADR 0008 記這個選擇與推翻 Q21。ADR 0006（不為熱插拔重寫容器）的回答仍成立：新做法不靠 Rust 帶來熱插拔，A9 的「不就地換、換版後新對話用新版」就是同一個結論。

下面每一個子題的比較（例如收斂迴圈對 fiber 各自的 driver、版本化綁定對名字通知）都在表的對應列，這份文件不重抄，條文後面標列號。

## 5. 新契約（第 3 題）

每一條前面的 K 號是條文編號，括號是它指回的表列號。條文用「必須」「不得」寫行為；怎麼實作在 #3027–#3029 與第 10 節的新內核卡。

### 5.1 插件的形狀與拿到的東西

- **K1 單一形狀**（C10、B9）。插件 = manifest ＋ 一個型別由 manifest 推出來的 `apply(handles, config, signal)`。程式碼不得再宣告 `name`、`inject`、`Config`；manifest 是唯一來源。**現況（#3028）**：TS 這一側的 handle 型別與設定型別由 manifest 的型別推導算出（`@nexus/sdk/v2` 的 `defineManifestV2`、`defineHandle`、`HandlesOf`，`consumes` 寫成 `const` 字面型別），不另跑 codegen，也就沒有產物會過期；Rust 內核拿到的 manifest 只有 `name`、`inject`（`harness/apps/harness/src/kernel-tree.ts` 的 `kernelManifestOf` 從 `id`、`consumes` 轉出），只把 handle 的名字交給葉子、不呼叫插件的 handle，所以沒有要產生的 Rust 型別；表單是由 manifest 的設定 schema 產生的欄位清單（`@nexus/core` 的 `configFields`），沒有設定畫面。同一件事宣告兩次（程式碼一份、manifest 一份）由 #3382 第 4 題的驗證函式（B18）拒收。函式、類別、帶 `apply` 的物件三種形式只留這一種；相容層隨 D169 退場（K14）。
- **K2 handle**（B5、B11）。`apply` 不拿 `Context`，不存在 Proxy、不存在全域查找、不存在 `ctx.root`、`ctx.registry`、`internal/*`（I12）。它拿的是 manifest 宣告過的型別化能力 handle，每個 handle 綁一個提供者實體的 uid 與宣告式參數；綁定的實體消失，handle 的呼叫回 `Expired`。handle 的呼叫回四類型別化錯誤：`Unavailable`（帶重試時間）、`Expired`、`Denied`、`ContractMismatch`。可選依賴是 manifest 標成可選的 `Option` handle，不再有 `get`／`require`。宿主是政策表上的主體，有自己的授權，不另留一條框架直接讀的路；所有存取都進診斷（K17）。manifest 與實際用到的 handle 不一致：用了沒宣告是編譯錯，宣告了沒用由 lint 抓。
- **K3 effect**（A2、A6、A10）。登記收尾的單位是 effect：`apply` 裡登記的每一個資源都帶 disposer，由葉子 SDK 保管（過不了橋的 JS 值留在葉子，A10「effect 層留在葉子」）。`nexus-core` 今天的 undo 堆疊併進 effect。計時器是 effect：Rust 內核有計時器 effect，葉子 SDK 補同語意的計時器（I19）。effect 的登記記下 TS 呼叫位置（A7，第 6 節）。
- **K4 子插件**（A4）。子插件是父插件的 effect，Rust 內核與葉子同一條規則，帶 `Mount` 來源標記供診斷；父卸載時，子是它 effect 堆疊裡的一格，隨堆疊逆序收。
- **K18 授權與委派**（B3、B4、B6、C19）。誰能注入哪個服務寫在 manifest 與政策表，Rust 內核在綁定時檢查，宿主讀服務走同一套，被拒進稽核與診斷。授權帶宣告式綁定參數（路徑範圍、配額等），存在綁定上，提供者依消費者與參數決定行為並進稽核（取代 intercept）；版本範圍合併規則寫死在內核。子插件只拿自己被授予的能力；父可以明確委派 handle，但只能縮小不能放大，委派進稽核，父的綁定消失時委派出去的一併失效（取代 extend 與隱含繼承）。能力不在握手時協商：宿主照授權在 apply 時發 handle（C19）。

### 5.2 期望樹與收斂（A10、A14、A1、C7）

- **K5 單一入口「提交期望樹 → 接受或拒絕」**（A14、C7）。`restart`、`update`、`dispose`、`shutdown` 都是提交一棵新的期望樹：restart＝該列的重起序號加一，update＝換設定，dispose＝從樹上移除，shutdown＝清空並封住。不給 `set_config`。update 與 restart 試跑用候選：新舊並存，候選健康才切換，切換前任何一步失敗，舊的都不動（取代 #2597 的否決）。能不能提交、能改哪些列，照所有權政策（`docs/ownership/` 與政策表）。提交先過設定檢查與驗證函式（C6、B18）。
- **K6 收斂迴圈與葉子執行器**（A10、A1）。整棵樹只有一台收斂迴圈，在 Rust；Rust 擁有所有 fiber 的生命週期，包含 TS 插件的。葉子是帶版號的執行器：收指令（apply、dispose，指令帶世代號與序號），回報（Applied、Disposed、Failed，回報帶同樣的號）；**過時的回報（世代號或序號對不上當前期望）直接丟棄**，不改任何狀態。fiber 保留六個狀態與 epoch，另加每個 fiber 的裝載次數（A1）；狀態機只在 Rust 收斂迴圈裡推進。對話的期望樹是宣告式的：期望的是「哪些列、什麼設定、什麼接線」，不是「做這些步驟」。A10 已定案（demian 2026-11-30），原型的結果在第 16 節。

### 5.3 服務與綁定（B1、B2、B14、B10、B7、B15、B16）

- **K7 版本化綁定**（B1、B2、B10）。服務鍵只有一種：介面 id 加版本，由 manifest 定義、codegen 產生；介面 schema 雜湊跟著鍵走，同版號不同雜湊在綁定時拒絕。字串只在跨行程的訊息格式裡出現。提供者每次提供產生新 uid；名字指向最新實體，**已綁定的消費者用自己綁的 uid**，直到它自己重新裝載；舊實體 drain 到沒有消費者才收（今天內核的「提供者等依賴者卸載完才收」，`kernel/service.rs:45-46`、`kernel/mod.rs:20-21`；對照 `docs/ownership/README.md:254`）。只有同一列的新一代能頂替；不同列提供同名服務，在提供當下報衝突。閘門只看三件事：存在、提供者 ACTIVE、版本範圍符合。消費者的 epoch 由它實際綁定的 uid 組成，只有綁定的實體消失才變、才重載；新實體出現不重載；epoch 相等的合併。這些只在 Rust 收斂迴圈裡算。
- **K8 服務是方法集合**（B14）。服務契約是一組方法，沒有共用可變值，也不給 `service_mut`。提供者的狀態藏在方法後面。要觀察變化，就在 manifest 的介面上宣告訂閱，推送帶版號的變更（走 K9 的事件）。
- **K7b 明確接線與擁有者**（B7、B15、B16）。不做 isolate。服務的身分是提供者那一列；`inject` 欄位宣告介面與版本範圍，由期望樹或政策表明確接線：只有一個提供者就自動接，多個就報錯、要求明確接線。「一人一份」是從範本生出的多列提供者，每列帶擁有者；每筆綁定帶擁有者，內核強制消費者與提供者的擁有者相同，標成共享的才能跨人，跨人綁定回 `Denied` 並進稽核。擁有者是有層級的主體路徑（機關／單位／使用者），提供者宣告共享給哪個前綴，內核在綁定時查前綴。

### 5.4 事件（C1、C2、A8、C3、C4）

- **K9 事件型別與派發**（C1、C2、A8）。事件型別寫在 manifest，帶 schema 雜湊與固定的派發模式；先做 emit、serial、waterfall 三種，順序寫成語意（第 8 節）。發與聽都是政策表上的能力；會改變流程的模式（waterfall）要另外授權並進稽核。監聽者各自隔離：一個失敗記 `ListenerFailed`，其他照跑；葉子裡的 emit 也逐個隔離並回報。**結構保證不卡死**：同步事件型別只能有本地監聽者（由 B18 的驗證函式強制）；跨行程一律非同步、帶時限與版號；葉子死掉時等待方收到 `Unavailable`。不留跨行程同步的路，所以不需要等待圖。
- **K10 訂閱**（C3、C4）。訂閱寫在 manifest，是綁定圖上的邊：內核載入時接上、卸載時撤除；派發順序由期望樹決定，插件重起不換位置。動態 `on()` 只能訂閱宣告過的事件，且記成 effect。不給 `prepend`；`once` 是訂閱上的宣告選項；篩選是訂閱上的資料描述子，由 Rust 在送出前評估；擁有者前綴篩選由內核強制，範圍外的事件不會送進葉子。葉子裡的監聽者在 Rust 有代理。

### 5.5 熱換（A9、C16）

- **K11 不就地換**（A9、C16）。需求（demian 自訂）：不重啟整個服務就能換新工具；換的當下還在用舊版的讓它跑完再過期，換之後的使用者一律用新版。所以：不做執行中插件的就地熱換；粒度是對話——一條對話跑完才過期，換版之後新開的對話用新版；舊版配存活上限。宿主不監看檔。開發工具建內容雜湊版本，經 K5 的入口送進 dev 層，與正式換版同一條路；dev 層要 capability，共用主機預設不授予、不出貨。（跟 ADR 0006 的結論同向：新舊並存已驗證可行。）

### 5.6 封住與撤銷（B17）

- **K12**。封住是期望樹的正式屬性：對話結束即封住。登出或停用帳號＝撤銷主體前綴：封住它擁有的列，它的 handle 立刻回 `Expired`，拒新授權，晚到的回報照版號丟棄。「重起中」與「已封住」是兩個明確的狀態。

### 5.7 葉子邊界、相容葉與重試預算

- **K13 葉子**（C17）。只出貨 TS 葉；葉子 SDK 只給 handle、事件與設定，不給攔截。葉子邊界就是信任邊界：不同擁有者或發行者不共用一個葉子；分組寫在期望樹，由 B18 的驗證函式檢查。協定由 manifest codegen，語言中立，附一致性測試（A15）。
- **K14 相容葉**（C18）。把 Cordis 插件掛進新容器的「內嵌 Cordis 的 Node 葉」只是有期限的鷹架：工具從舊匯出產生 manifest 與 `apply` 草稿，逐顆遷移並跑一致性測試；相容葉是獨立的信任域，能力限於草稿 manifest，禁止加新插件；**只走測試路徑，不進出貨**（demian 2026-11-30，也是第 9 節的前提）；最後一顆遷完，刪相容葉與 vendored Cordis，併入 #2336 與 D169 的完成條件。
- **K15 重試預算**（A16）。一個共用的重試預算元件，數字照 rutis 的退避與預算做法（表 A16 列了出處），涵蓋葉子重起、組合行程重起、MCP 重連與 A13 的暫時性重試；**預算按對話算**。用完時照崩潰歸因隔離出錯的那一列，對話繼續；歸因不明或核心列才停整條對話。看隔離與重設預算照所有權政策。
- **K16 失敗與指紋**（A13）。失敗記下輸入指紋（設定、依賴提供者身分、程式版本），指紋變了才自動重試；錯誤分「確定性」與「暫時性」，暫時性的照 K15 退避且有次數上限；只寫在 Rust 收斂迴圈。 **偏離（2026-12-21 加註）：實作的指紋不含程式版本（`kernel/retry.rs` 的模組說明），決策跟著實作；「指紋變了自動重試」還沒做，版本欄用不到。**

### 5.8 清單的組裝語意（C14、C15、C12、C13、C11）

第 1 題的「Loader 與 Include 的組裝語意」新對應（C14、C15 是這題的拍板，C12、C13、C11 是相鄰列）：

- **變更紀錄只增，附加即提交**（C14）。K17 的只增事件紀錄就是儲存；寫入按層做 CAS：欄位不重疊自動接上，重疊就拒絕並交還給送出者，不盲目重放。I/O 只在宿主，內核保持純粹，利於 A15 的確定性模擬。檔案只當匯入與匯出，不監看、不寫回。
- **patch 是 schema 型別化的欄位級操作**（C15）。不整份換設定；套用順序依主體路徑由上到下；可覆寫的範圍由 schema 與封存決定，違反由驗證函式（B18）拒絕；每個有效值記下出處，供診斷、框架圖、稽核使用。性質測試（A15）鎖住這套語意。
- **整棵依提供者那一列的身分比對**（C12）：只動變了的列與反向邊上的消費者；先掛後卸，候選健康才切，舊的跑完才卸，沒有空窗；失敗不必回滾。#2596（執行期 diff）併進 K5。意圖只由主體經 K5 改自己那一層；插件不寫（C13，落在 #3382）。
- **設定與祕密**（C11）：維持拒絕 `__jsExpr`、不留 Expressions 介面；環境差異用主體前綴疊加覆寫；祕密是需要能力授權的型別化參照，`apply` 時以 handle 傳，明文不落地；條件啟停交給期望樹。

> **組合模式的清單現況**（[#3027](https://github.com/DemianLi/nexus-agent/issues/3027)）：組合模式的清單變更只換了出口（經內核 `commit`，列依 `contract` 欄分流），清單語意仍在 TS（`plugin-config.ts`、`plugin-journal.ts`、`thread-plugin-list.ts`、`plugin-snapshot.ts`）。**C14、C15 沒有採用**（只增事件紀錄的 CAS、schema 型別化的 patch）；C12 只用到內核 `commit` 的先掛後卸、候選健康才切，列照名字對上，不是依提供者那一列的身分比對。

### 5.9 診斷（B19、B13）

- **K17 綁定圖事件紀錄**（B19、B13）。一條只增不改的綁定圖事件紀錄（綁定、解除、狀態、被拒、隔離、封住），每條對話一條、主機樹一條。診斷快照、稽核、重放與使用者看的框架圖都從它推出；依賴狀態用 K2 的四類錯誤分類，加「等太久」事件；可見範圍照主體前綴過濾。綁定圖是唯一的正式結構：反向邊從提供者實體找到綁著它的消費者；重載範圍、卸載順序、提交期望樹前的變更預覽，都讀這張圖，不再按名字通知。

### 5.10 #2572 第 8 點與 #2573 交來的呼叫形狀

- **閘門用規則登記**（#2572 第 8 點第 3 條；B3、B4、C1）。規則的授權與綁定參數是 B3、B4，`gate(listener)` 退路要另外授權是 C1。三位閘門（mcp、submit-record、embed-profile）登記的是宣告式規則（manifest 的規則表，條件是工具名、擁有者前綴與綁定參數，結果是 allow、ask、deny）；規則的求值在 Rust。`gate(listener)` 留作退路（K9 的 waterfall 能力，要另外授權），寫明葉子被攻破時它的答案不算數。
- **追加訊息與提示詞段的函式一次呼叫回完**（#2572 第 8 點第 4 條；C2、B14）。服務是方法集合（B14），跨行程一律非同步、帶時限與版號（C2），所以這類登記沒有來回多段的形狀。這類插件登記的是 `(輸入) → 結果` 的單次呼叫，不是來回的多段呼叫；Rust 組合行程按名字呼叫它，不傳函式引用過橋。提示詞段只有依呼叫而變的段是單次函式，固定段是資料（#2573 決定 9）。
- **模型串流是一次請求、多個回應框**（#2573 決定 2）。模型供應端留在葉子，Rust 的模型呼叫步經橋叫它：一則請求，回應是一串 `chunk` 框加一個 `result`，中途可送 `cancel`。它不是上一條的單次呼叫；method 與欄位見 [`agent-loop-in-rust.md`](agent-loop-in-rust.md) 第 5 節。
- #2572 第 8 點的第 1、2 條（C21、C20、A12、A16）（撐得過葉子重起的狀態要在日誌裡；葉子不在時 fail-closed）在第 11.4 節。

### 5.11 跟 #2583 與 #3030 的邊界

- 對 #2583 的橋的新需求列成條目交 #2583：（1）指令與回報帶世代號與序號兩欄，過時回報由 Rust 丟棄（A10）；（2）一次性憑證與世代號在握手帶（C19、C20）；（3）撤除舊世代是一次原子的圖操作，要求橋在補新葉之前把舊連線關乾淨（C21；`pair.rs:20` 的分散清理改成這一個操作）。TS 呼叫位置（A7）與卡住診斷（A11）不交 #2583：位置隨 `tree` 的列（`site`）與葉子回報（`sites`）送來，卡住的樹由組合行程自己輸出，橋上沒有另一組診斷的請求與回覆（第 6 節）。
- #3030：出貨閉包裡 grep 不到 `cordis`（C18：相容葉與 vendored Cordis 一併刪除）。新契約的識別字不叫 Cordis，`FIBER_STATE` 那一份抄來的值表（I20）由 codegen 取代（B9）。

## 6. 時限與 #1981（第 4 題）

#1981 今天落在 Cordis 樹上（apply 與 dispose 沒有時限）。**併進這張**（demian 2026-11-30 拍板，第 2 節）：新容器的時限就是下面三條，切換前出貨走的 TS 樹不另補時限。風險是切換前這段時間 TS 樹仍沒有時限；demian 若要補，在切換前另開一張只動 TS 樹的卡。

- **A5**：葉子 SDK 每次 apply 給一個專屬的 `AbortSignal`。被取代（期望樹換了）不算失敗，這條規則從 apply 擴到 dispose 與 restart；宿主保留 cancel。**逾時不理會就殺葉子**，所以 JS 這一側的 effect 不可能無限期卡住整棵樹。
- **A7**：葉子 SDK 登記 effect 與 plugin 時記下 TS 呼叫位置（`<套件名>/<套件內相對路徑>:<行>`），進葉子回報與卡住診斷；Rust 這一側維持標籤。plugin 的位置是 `defineManifestV2` 被呼叫的那一行，隨 `tree` 的列送；effect 的位置是 `defer` 的呼叫者，隨那一列的回報送；組合行程按列在內核裡的名字留最近一則回報帶的位置。
- **A11**：每筆 effect 一個時限，加整棵樹一個時限；逾時時輸出卡住的樹（fiber、effect 標籤、登記位置），收不完就殺葉子。crash-only 資源規則：插件的外部資源只開在葉子行程群組裡，組合行程的 effect 限記憶體內且有上限；所以殺葉子等於收掉外部資源，不必靠 effect 一個個收乾淨。
- 時限的數字：Rust 內核已有（`kernel/deadline.rs` 的 `Limits`）；葉子那一側沿用，不另開一組數字。整棵樹的時限是 `Limits::tree`：從組合行程第一次填樹或內核接受一則 `tree`（含補上的葉子啟動時送的那一則）起算到收斂，被新的 `tree` 取代就重新起算；逾時送一筆 `KernelEvent::TreeStuck`、寫到組合行程的 stderr，再殺葉子（出廠值與日誌格式見 [`operations.md`](../operations.md)〈插件樹的時限：整棵樹一個上限〉）。

## 7. 改寫量與 #3029 的拆法（第 5 題）

**量法**：每顆插件看三件事——(a) 它自己的 Cordis 接觸面（`import type { Context }`、`apply(ctx, …)`、`service(ctx, token)`），(b) manifest 與 `apply` 的 handle 對應，(c) 它的測試與一致性呼叫。下表是對 `1f89fed19` 的非測試原始碼行數與接觸點，不是工時估計。

| 顆 | 行數 | manifest | Cordis import 行 | 備註 |
| --- | --- | --- | --- | --- |
| echo | 105 | 有 | 1 | 最小，當範本 |
| memory | 106 | 無 | 0 | 補一份 manifest |
| ask-user | 310 | 有 | 1 | |
| agent-instructions | 688 | 有 | 1 | 讀 `fs` 選配服務 |
| system-prompt | 304 | 有 | 1 | `ctx.effect` 3 處；提示詞段（5.10） |
| time-context | 552 | 有 | 1 | 追加訊息（5.10） |
| feedback | 414 | 有 | 1 | 提供服務 |
| submit-record | 391 | 有 | 1 | 閘門（5.10） |
| todo | 474 | 有 | 1 | |
| present | 585 | 有 | 1 | 事件、`effect` |
| skills | 404 | 有（兩份） | 2 | `index.ts`、`invocation.ts` 各一份 |
| permission-presets | 825 | 有 | 1 | 提供服務 |
| plan-mode | 1,110 | 有 | 1 | 命令、不變量 |
| sandbox-policy | 1,339 | 有 | 1 | 政策事件（#2572） |
| token-meter | 918 | 有 | 1 | |
| trajectory | 1,574 | 有 | 1 | |
| goal | 2,507 | 有 | 1 | 命令、服務 |
| commands | 572 | 無 | 0 | 不補 manifest，命令執行併進底座（[#3382](base-scope-and-row-destinations.md) T6、T11） |
| telemetry-otel | 364 | 無 | 0 | 補 manifest |
| workspace-changes | 2,266 | 無 | 0 | 補 manifest，事件三處 |
| mcp | 5,538 | 有 | 2 | 最大；閘門、服務、重連（A16） |

**B5 的改寫量計入這裡**：改成型別化 handle 之後，一顆插件要改的是 (a) `apply` 簽名與每個 `service(ctx, token)`、`optionalService`；(b) 把 `registry.*` 的登記改成 manifest 上的宣告加 handle 呼叫；(c) 測試改成跑新一致性套件。大多數顆的 (a)(b) 可以機械做（C18：工具從舊匯出產生 manifest 與 `apply` 草稿），人工的部分在有提供服務、有閘門、有命令的幾顆。

**拆法**：按插件分批，每批一張；被別人依賴的先。

| 批 | 內容 | 為什麼這個順序 |
| --- | --- | --- |
| 1 | echo、memory、ask-user、agent-instructions、time-context | 沒有或只有選配依賴；驗證新契約與 codegen 的最小路徑 |
| 2 | todo、present | 只取宿主服務（`tools`、`sessionLookup`、`fs`），自己不提供服務，也沒有閘門或命令；組合模式的葉子上這幾個服務都有 handle。system-prompt 提供的 `systemPrompt` 是 Cordis 形狀的登記處、唯一的使用者是宿主，去處交 #3415 認定 |
| 3 | feedback、permission-presets、telemetry-otel | 取 #3462 補上的宿主服務，並提供服務給宿主（telemetry-otel 只提供、不取，同時補 manifest）。submit-record 有閘門，不在這批：由 #3465 遷，閘門先用 `gate(listener)` 登記（只能更嚴，規則表還沒做）；`commands` 已併進底座，不在這批，見 [#3382](base-scope-and-row-destinations.md) T11 |
| 3b | skills、token-meter、trajectory | 只取宿主服務（`skillSources`、`projections`），不提供服務、沒有閘門或命令；跟批 3 並行 |
| 4a | plan-mode | 政策與狀態事件（#2572 相鄰）；較大。前置是 #3466（葉子的 `tools.threadSource`）；不變量配套入口已隨 ADR 0002 第二刀拿掉 |
| 4b | sandbox-policy | 政策與狀態事件（#2572 相鄰）；較大。前置同 4a（#3466）；與 4a 並行，不碰同一個插件目錄 |
| 5 | goal、workspace-changes | 大；有命令與事件；workspace-changes 補 manifest |
| 6 | mcp | 最大；重連與預算（A16）；跟 #2570 相鄰，只擋跟 MCP 有關的部分 |
| 7 | 出貨清單上不是函式插件的 48 列、`measure/cordis-1386/`、測試與量具的 import | 照 #3382 第 3 題的去處 |

每批的驗收：該批插件在 `contract` 欄標 `v2`、新一致性套件全綠（第 14.2 節的判斷表）。批與批之間有兩條依賴：批 1 要等 #3028 的型別與一致性套件合進去；批 4a、4b 要等 #3466。

## 8. 內核語意文件（第 6 題）

寫在 [`docs/kernel-semantics.md`](../kernel-semantics.md)：用自己的話描述已合併內核的行為，附一張跟 Cordis、rutis 的對照與偏離表，每列指回表的列號；涵蓋 `docs/ownership/README.md:246-256` 的 5 處、服務通知的時機與 update、K17 的只增事件紀錄、「訂閱是綁定圖上的邊」。跟出處清單 `docs/ownership/provenance.json`（#3393 已合）互指：語意文件的對照表下方列出清單裡跟內核對得上的條目，清單那一側不改。驗法照 A15（第 16 節）：主力是確定性模擬測試。

## 9. 先後（第 7 題，已拍板：選項 B）

要回答三件事。前提（已定，不當選項）：相容葉只走測試路徑、不進出貨（K14）；22 顆都改完才切（出貨切換的形狀）；D354 凍結只解設計，實作由 demian 說解。

### 9.1 對話級容器跟 #2571、#2572、#2573 誰先

| | 選項 A：容器（新內核卡＋#3027）先，再 #2571 → #2572 → #2573 | 選項 B：#2571 先（跟容器並行），#2572 等容器的閘門登記形狀，#2573 最後 |
| --- | --- | --- |
| 依賴 | #2571 的前置只有 #2569、#2583、P2（組合行程是日誌寫入者）；它不讀插件契約。#2572 要用 K10／5.10 的規則登記，所以依容器。#2573 依 #2336 與 #2571、#2572 | 同左 |
| 風險 | 日誌搬家晚；等容器時組合行程空轉 | 兩條線同時改組合行程，要錯開檔案（PM 規則：兩張卡寫同一檔就依序） |
| 好處 | 一次一個變動；日誌搬家時組合行程已有容器可驗 | 日誌搬家不用等 22 顆插件改寫，更早取得「寫入者在 Rust」的好處 |

**選 B（demian 2026-11-30）。** 理由：#2571 的做法（切在 `StoredSession`，組合行程握租約與 `fsync`）跟插件契約沒有交集，它的驗收也不需要容器；不必讓它等 22 顆插件。#2572 的規則登記是新契約條文（5.10），要等 K1、K2、K10 的型別定下來；#2573 最後（它還依 #2336）。**先後**：新內核卡 N1–N5 → #3028（型別與一致性套件）→ #3027（組裝）；#2571 與它們並行，錯開 `composition/` 與 `kernel/` 的檔；#2572 在 #3028 之後；#2573 最後。

### 9.2 #3027、#3028、#3029 三張之間誰先

- #3028 先：它定義新契約的型別（用型別推導，不另跑 codegen）與新一致性套件，#3029 每一批都依它。
- #3028 的驗收有兩格（`unload`、`missing`）要走真的容器（Rust 內核加葉子薄層），新內核卡 N1–N5 與葉子薄層（#3444）已合，所以 #3028 一個 PR 做完：型別與一致性套件，`unload` 與 `missing` 兩格走真容器。
- #3027（組裝器）依新內核卡與 #3028；它跟 #3029 的批可以並行，因為批只改插件、#3027 只改樹與組裝。
- #3029 的批依第 7 節的批序。

### 9.3 #3028 與 #3029 先合的那張合併時，契約檢查對哪一種契約的插件跑

遷移期每顆插件在 manifest 帶一個暫時的欄位 `contract`：`v1-cordis`（今天的）或 `v2`（新契約），最後一顆遷完刪這一欄。**契約檢查依這一欄分流**：

- `v1-cordis` 的插件：跑**舊**一致性套件（今天的 `checkConformance`，經相容葉在測試路徑上跑），結果與改前一致——這就是 #3028「對所有插件照舊能跑且結果與改前一致」的驗收，只對這一組成立。
- `v2` 的插件：跑**新**一致性套件，結果由遷它的那一批驗。
- 兩張誰先合都不影響另一張：#3028 先合時沒有任何 `v2` 的插件，檢查全走舊的；#3029 的批先合時，那批的 `v2` 插件走新的，其餘仍走舊的。

這個欄位不進出貨清單的格式，只在 manifest 與 gate（第 14.2 節的判斷表）。

**現況（#3028）**：欄位在 `harness/packages/nexus-sdk/src/manifest.ts`（`Manifest.contract`、`contractOf`，缺欄當 `v1-cordis`）。分流有兩半：舊 `checkConformance` 遇到通過驗證而標 `contract: 'v2'` 的 manifest，在 `manifest` 那一格就停；新套件 `harness/apps/harness/src/kernel-conformance.ts` 的 `checkKernelConformance` 遇到通過驗證而不是 `v2` 的，回 `ran: false` 加 `contract` 那一格，不是綠。

## 10. #2596、#2597、#2598 與新內核卡（第 8 題）

三項都不照原樣做：#2596（diff 編輯）併進 K5（C12）；#2597（update 否決）由 K5 的候選與舊版並存取代（A14、C7、C8）；#2598（isolate）由 K7b 的明確接線取代，一人一份由範本生出的帶擁有者的提供者列與主體路徑前綴做（B7、B15、B16）。

K5 的單一入口拆成下面幾張新內核卡（寫這份文件時 `apply_diff`、`isolate`、`on_update_veto` 三個入口回 `NotImplemented`；現在 `apply_diff` 與 `on_update_veto` 由 #3400 的 `Kernel::commit` 取代，`isolate` 由 #3402 的綁定圖取代，內核裡沒有 `NotImplemented` 入口了）。卡開好之後，PM 以 completed 關三張舊卡，各留一句指向（B7 → #2598、A14 → #2596／#2597）。每張卡要寫對 Cordis 與 rutis 參考了哪裡、哪裡不同；開卡時照 #3024〈規則〉的品質要求補現況、完成的樣子與怎樣算 FAIL。

| 卡 | 做什麼 | 主要列 |
| --- | --- | --- |
| N1 | 期望樹與單一提交入口：`commit(tree) → 接受｜拒絕`；候選與舊版並存、健康才切；取代 `apply_diff`、`on_update_veto` | A14、C7、C12、A10 |
| N2 | 服務鍵與 `Spec` 改成執行期擁有（見 11.3）：介面 id＋版本＋schema 雜湊；manifest 載入產生 `Spec` | B10、B9 |
| N3 | 綁定圖與版本化綁定：uid 綁定、epoch 由綁定組成、等值合併、反向邊、drain；擁有者與主體前綴檢查；取代 `isolate` | B1、B2、B7、B13、B15、B16 |
| N4 | 綁定圖事件紀錄（只增）與診斷快照；訂閱是圖上的邊 | B19、C3 |
| N5 | 葉子執行器協定：世代號、序號、過時丟棄、撤除舊世代的原子圖操作、一次性憑證；跟 #2583 的橋需求（5.11）接起來 | A10、C20、C21、C19 |
| N6 | 事件型別與派發模式（emit、serial、waterfall）、逐個隔離、前綴篩選、一次性訂閱 | C1、C2、C4、A8 |
| N7 | 共用重試預算元件與指紋記錄 | A16、A13 |
| N8 | 能力授權（政策表與綁定參數）、委派只縮小、封住與撤銷主體前綴 | B3、B4、B6、B17、C9 |
| N9（第 11 題選 (a)，要開） | 組合行程在非 Linux 上可編譯與執行（今天 `nexus-host` 相依的 `landlock` 只在 Linux 編得起來，見 13.2） | — |

## 11. 時間與空間可組合性、葉子死掉重起（第 9 題）

定義照卡的描述（論文 arXiv 2608.25512 的摘要；**論文沒有讀（沒有下載核可），定義是照卡的說法**）：時間可組合性＝插件依序載入再卸載之後，狀態回到沒載過；空間可組合性＝多個插件同時存在而彼此不需知道對方，依賴由宣告解析。

### 11.1 時間可組合性：誰保證什麼

| 保證 | Rust 內核 | 葉子薄層 | 列 |
| --- | --- | --- | --- |
| 卸載順序：依賴者先於提供者；子先於父 | ✔ 由收斂迴圈決定，指令按序發 | ✘ 不排序、不檢查（原型 `kernel-no-order`：內核不排依賴順序就違規；正確的內核在葉子沒有任何排序檢查時零違規，見第 16 節結論 2） | A3、A4、B13 |
| 單一插件內的 effect 嚴格逆序逐一清理 | 內核 effect 照登記反序（`kernel/mod.rs:20-23`） | ✔ 葉子 SDK 對自己的 JS effect 堆疊逆序、串行；**每一步受 dispose 時限** | A3 |
| 逾時不理會就殺 | ✔ 判逾時、殺葉子 | 收 `AbortSignal` | A5、A11 |
| 子插件是父的 effect | ✔ | ✔ | A4 |
| 計時器是 effect | ✔ Rust 計時器 | ✔ 葉子計時器（同語意） | A6 |
| 回報不改狀態除非是當前的 | ✔ 過時丟棄 | 回報帶世代與序號 | A10 |

**A3 的「葉子 SDK 也照做」改寫**（原型的結果，第 16 節）：原拍板寫「Rust 核心與 leaf SDK 都嚴格逆序逐一清理，每步受 `Limits.dispose` 限制」。A10 定案後，跨 fiber 的順序只由 Rust 決定，葉子 SDK 不需要第二份跨 fiber 排序；葉子保證的只有「一個 fiber 自己的 effect 堆疊逆序、串行、每步受時限」。這是縮小，不是放寬：嚴格逆序逐一清理這件事兩邊都做，只是葉子那一邊的範圍是單一 fiber。**A5、A8 的「葉子也照做」**同理：葉子保留的是它進程內才做得到的那一半（`AbortSignal` 的產生與傳遞、單一 emit 的逐個監聽者隔離），不保留跨 fiber 的規則。

### 11.2 空間可組合性：誰保證什麼

| 保證 | Rust 內核 | 葉子薄層 | 列 |
| --- | --- | --- | --- |
| 依賴宣告在 manifest，程式碼不另宣告 | ✔ 讀 manifest 建綁定圖 | 型別由 codegen 產生 | B9 |
| 名字指向最新實體，已綁定的用自己的 uid；只有綁定的實體消失才重載 | ✔ 綁定圖與 epoch | handle 內持有綁定 token；token 被撤，呼叫回 `Expired` | B1、B2 |
| 同一個葉子裡的 TS 插件互叫：依賴解析完之後在行程內直接呼叫 | 解析並發 handle；handle 失效的指令要在提供者 dispose 前到葉子 | ✔ handle 是同行程的直接呼叫加一個撤銷檢查 | B5 |
| 反向邊決定重載範圍與卸載順序 | ✔ 綁定圖是唯一結構 | ✘ | B13 |
| 失敗記輸入指紋，指紋變了才自動重試 | ✔ 只在 Rust 收斂迴圈 | ✘ | A13 |
| 擁有者不同不能綁定 | ✔ 綁定時查前綴 | ✘ | B15、B16 |

### 11.3 內核 API 的具體改法（讓執行期才知道名字與依賴的 TS 插件收得進來）

今天內核只收編進執行檔的插件：`Spec` 的 `name` 與 `inject` 是 `&'static`（`kernel/mod.rs:184-191`），服務以 `Service::NAME` 這個編譯期常數登記（`kernel/service.rs:13-15`），`Inject` 的名字與範圍也是 `&'static`（`:19-23`）。要收執行期才從 manifest 得知的 TS 插件，改法是：

1. **鍵改成執行期的值**：`ServiceKey { 介面 id, 版本, schema 雜湊 }`，擁有自己的字串，不是 `&'static str`。`Service::NAME` 保留成 Rust 型別服務的便利層，由它產生 `ServiceKey`，兩種服務進同一張表。
2. **`Spec` 與 `Inject` 擁有資料**：`name`、`inject`、提供的服務清單都是擁有的 `String` 與 `Vec`，由 manifest 載入時建；編進執行檔的插件也走同一個建構路徑（常數 manifest）。
3. **葉子插件是一種 fiber**：它的 apply 與 dispose 不是 Rust 閉包，而是對葉子的指令加等待回報（逾時走 `deadline.rs` 的 `Limits`）；它提供的服務是遠端服務（`remote.rs` 的 `Remote` 今天已經有「宿主照名字把它當成過橋的服務叫」的形狀），型別是 manifest 產生的方法表，不是 Rust 的 `TypeId`。
4. **綁定而不是名字查找**：消費者拿到的是帶 uid 的綁定（K7），內核的服務取用函式回的是綁定 handle，不是值。
5. **入口**：`Kernel::commit(tree)`（N1）。`mount`、`update`、`dispose` 變成它的特例。

### 11.4 葉子死掉重起之後，容器的狀態跟新葉子怎麼對回去

照四列（C21、C20、A12、A16）寫成步驟，並回答 #2572 第 8 點的第 1、2 條。原型（第 16 節）跑的就是步驟 2–5 的模擬。

1. **偵測**：監督行程回報葉子死了，或橋斷了。記下死因與當下進行中的 fiber 與 effect（A7 的呼叫位置）。
2. **撤除舊世代，一次原子的圖操作**（C21）：把該世代的葉子擁有的所有節點與邊一次移除——它提供的服務、它的訂閱邊、它發出的未完成呼叫（回帶世代號的 `Unavailable`）；這件事在補新葉之前完成，`pair.rs:20` 今天分散的清理收成這一個操作。進行中的回合標成中斷，告知使用者；只有反向邊上的消費者要重新綁定。
3. **歸因與預算**（A12、A16）：把崩潰記到當時進行中的 fiber 或插件上；不做 `catch_unwind`，維持 abort（組合行程自己 panic 就交給監督行程重起）。同一個 fiber 連續崩潰且是確定性的錯，直接隔離那一列、不重起；暫時性的，照 K15 的預算退避；預算按對話算，用完時隔離出錯的那一列，對話繼續，歸因不明或核心列才停整條對話。
4. **補回葉子**（C20）：不設獨立的重啟策略；reconciler 看到期望樹有葉子的列而沒有葉子，就補一個，給新世代號與一次性憑證。握手只核對套件雜湊、schema 雜湊、世代號、憑證；不符回 `ContractMismatch` 進 K17。
5. **重建**（A12）：Rust 依期望樹對新葉逐列發 apply（依賴序）；對話狀態由期望樹與會話日誌重建（#2571）。
6. **記錄**：以上每一步進 K17 的事件紀錄；唯讀訂閱取代框架通知。
7. **#2572 第 8 點第 1 條**：撐得過葉子重起的狀態必須在日誌裡（或在期望樹裡）；只存在葉子記憶體的狀態不算數，新葉不會有它。manifest 的每個服務介面要標 `durable: log｜tree｜volatile`，`volatile` 的狀態在葉子重起後視為遺失，handle 的呼叫回 `Unavailable` 直到重新建立。
8. **#2572 第 8 點第 2 條（fail-closed）**：葉子不在時，需要葉子回答的決定一律「不通過」：閘門在 Rust 以規則求值（5.10），規則不需要葉子；`gate(listener)` 的退路在葉子不在時回 `deny`；handle 呼叫回 `Unavailable`。沒有任何「葉子不在就放行」的路徑。

## 12. 輸入輸出格式由什麼擋（第 10 題）

每一項至少要有型別、執行期驗證或 CI 之一，只寫在文件的不算。

| 項目 | 型別 | 執行期驗證 | CI | 列 |
| --- | --- | --- | --- | --- |
| 貢獻進對話的步驟與 hook | `HOOKS`（zod，`harness/packages/nexus-sdk/src/hooks.ts`）是 hook 輸入輸出 schema 的唯一來源；閘門規則的四個型別與 `thread:tools/execute` 的不透明值型別由它推導，不跑 codegen，其餘手寫的決定型別（`ToolGateDecision`、`PreToolDecision`）還沒接上（#4184）；Rust 不讀 hook 的值，不產生 Rust 型別 | Rust 在橋口以嚴格解析驗證，不合回 `ContractMismatch` 進 K17 | codegen 產物與 manifest 的 diff；一致性套件對每顆插件的 hook 輸出做驗證 | B9、C10 |
| 服務 | 鍵＝介面 id＋版本，由 manifest 定義、codegen 產生；介面 schema 雜湊跟著鍵走 | 綁定時比版本與雜湊，同版號不同雜湊拒絕；不帶任意檢查回呼，只留宣告式版本範圍 | 驗證函式（#3382 的 B18）查接不上的 inject | B10、B3 |
| 行程內事件 | 事件型別寫在 manifest，帶 schema 雜湊與固定派發模式 | 動態 `on()` 只能訂閱宣告過的事件；Rust 送出前評估篩選 | `event-table.test.ts` 改成讀 manifest：每個事件有型別、模式、派發者 | C1、C3 |
| manifest `capabilities` | 保留，改成宣告式能力授權；今天的 `readonly string[]`（`manifest.ts:77`，zod `:146`）換成有結構的授權項 | Rust 綁定時檢查；被拒進稽核；授權帶宣告式綁定參數；父只能委派縮小的 handle；能力不在握手協商 | 驗證函式查缺授權與放大委派 | B3、B4、B6、C19 |
| 設定 | schema 只在 manifest 宣告一次（JSON Schema 子集，含預設值）；codegen 產 Rust 嚴格解析型別、TS 型別與表單 | 提交時嚴格解析，錯誤帶路徑 | 驗證函式在 CI 與提交時跑同一份 | C6 |
| 設定的熱度 | `ROW_RULES` 多 `liveFields`（15.3） | live 欄位走設定訂閱，其他走 K5 候選切換；混改走切換 | `plugin-row-rules` 的測試對照 manifest 欄位 | C8、C9 |
| 祕密 | 型別化參照，要能力授權 | `apply` 時以 handle 傳，明文不落地 | 驗證函式查缺授權 | C11 |

**具體的封閉型別**（第 10 題要設計的題目）：#3321–#3324、#3336、#3337 六張都還開著，沒有結果可抄。這裡給方向，細節留給實作卡：每種 hook 的輸出是一個封閉聯集（例如 `Continue`｜`Replace(值)`｜`Abort(原因)`），輸入是該 hook 的事件型別；三者的 schema 都由 manifest 的 `hooks` 欄位產生。#3336、#3337 把 channel 的 `data` 與上行命令結果收成一份宣告，新契約只需要把那份宣告的出處從 zod 改成 manifest 的 codegen 產物——產出的 TS 型別與今天的 zod 推出的型別等價即可，其他讀者不用改。

## 13. 出貨切換時 single 與 CLI 的去留（第 11 題，已拍板：選項 (a)）

demian 2026-11-30 先定「由設計量完容量與記憶體之後再選」，看過 13.2 的量測與 13.5 的比較後選 (a)。下面保留比較與量測，作為這個選擇的依據與 #3383 對照的基準。

### 13.1 選項

- **(a) 切換時改成 per-thread，single 退場。** 每條對話一個 Rust 組合行程加一個 Node 葉子；葉子一條對話一個，自然不同擁有者不共葉（C17）。
- **(b) single 也跑同一個 Rust 容器。** 例如一個組合行程收全部對話。要守 C17：今天的 single 是一個行程放所有使用者的 thread，不符，所以葉子要按擁有者分開（K13）。

兩個選項都不能沿用今天 single 的「一個 Node 行程、Cordis 樹」，因為切換之後出貨物裡沒有 Cordis（#3030）。選了 (a)，#2576 Q7 因此要改，見 13.4。

### 13.2 量到的數字

環境與限制先寫清楚。**量得到的**：Linux 上 Rust 組合行程閒置時的記憶體（在 `--pull=never`、`--network=none` 的容器裡跑，二進位用同一個容器映像編的）；Linux 上裸 Node 行程的 RSS；macOS 上載入出貨清單（出貨清單（`cordis.yml` 的 61 列疊上 `cordis.serve.yml` 的 5 列）共 66 列）的 Node 行程。**量不到的**：Linux 上載入完整插件清單的 Node 行程（映像沒有建好的 harness，下載不在核可裡）、per-thread 的監督行程本身（只在 Linux 起得來，沒有可用的映像環境）、同時 N 條對話的真實負載下的容量。

| 量 | 值 | 怎麼量 |
| --- | --- | --- |
| Rust 組合行程，閒置，1 個 | RSS 1.81 MiB（1,852 KiB），PSS 約 1.0 MiB（999 kB） | Linux 容器內啟動 `nexus-composition`（release），stdin 接管線不斷，等 3 秒讀 `/proc/<pid>/status` 的 `VmRSS` 與 `smaps_rollup` 的 `Pss` |
| 同上，50 個同時 | 每個平均 RSS 1.68 MiB，合計 RSS 84.0 MiB；第一個行程的 PSS 約 0.18 MiB（186 kB） | 同上，50 個 |
| 同上，200 個同時 | 每個平均 RSS 1.53 MiB，合計 RSS 306.8 MiB；第一個行程的 PSS 約 0.17 MiB（179 kB） | 同上，200 個 |
| Linux 裸 Node 22.23 行程，閒置 | RSS 41.2 MiB（兩次都是 41.2） | `node -e` 等 1.5 秒讀 `process.memoryUsage().rss` |
| macOS Node 25.9，裸（含 tsx 載入器） | RSS 約 73.7 MiB（5 次：83.8、73.8、73.7、73.6、73.7） | `harness/apps/harness/src/measure/process-footprint-3026.ts` 的 `bare` |
| macOS Node 25.9，載入出貨清單 66 列（tsx 原始碼模式） | RSS 約 367 MiB（366.8–369.2，5 次），heap 已用約 97 MiB，載入 121–139 ms（5 次） | 同一支腳本的 `plugins`（`shippedServePlugins()`） |

**怎麼讀這些數字**：

1. Rust 組合行程便宜到可以忽略：200 條對話合計約 0.3 GiB RSS（按第一個行程的 PSS 推，合計約 35 MiB，因為二進位頁是共用的；PSS 只取了一個行程，沒有逐個加總）。per-thread 的代價幾乎全在 Node 葉子。
2. Node 葉子今天的成本不能直接當切換後的成本：macOS 的 367 MiB 是 tsx 原始碼模式、載入整份出貨清單的樣子，不是出貨建置、不是 Linux；切換後 #2571–#2573 把日誌、政策與 agent loop 搬進 Rust，葉子只裝工具與 TS 插件（含模型供應端，#2573 決定 2），應該比今天小，但**小多少現在沒法量**。
3. 所以選項的容量差異可以先用公式比：(a) 的總記憶體 ≈ 同時活著的對話數 × (Rust 約 2 MiB＋一個葉子)；(b) 的總記憶體 ≈ 活躍的擁有者數 × 一個葉子＋一個組合行程。一位使用者同時有 k 條對話時，(b) 的葉子數是 (a) 的 1/k。

**量法**（供 #3383 切換前後用同一套量具對照）：上表的數字是 `harness/apps/harness/src/measure/process-footprint-3026.ts`（單一行程的基線與載入後 RSS）與 Linux 容器裡起 N 個組合行程、讀 `/proc/<pid>/status` 與 `smaps_rollup` 量的。13.6 那幾項的量具是 `harness/apps/harness/src/measure/switch-footprint-3980-driver.ts`，見 13.6。

### 13.3 CLI 與 single 換掉 Cordis 之後怎麼組裝插件、不帶 Cordis

#2571 第 8 點、#2572 第 7 點各寫 `single` 與 CLI 照舊走 Node 與 TS（#2573 決定 10 推翻 CLI 這一半，兩張的正文由 #2573 的 S10 對齊）；#3030 要求出貨閉包裡 grep 不到 `cordis`。這兩條只管「日誌由誰寫」「政策的判斷函式」，不管容器。容器沒有 TS 的替身（「葉子裡不另寫一份 TS 容器」），所以 CLI 與 single 要組裝插件，唯一的路是起組合行程加葉子：

- **CLI**：一條對話、一個行程；CLI 起一對（組合行程加葉子），CLI 的 Node 行程自己就是那個葉子，或由 CLI 起它。#2573 之後 loop、日誌、政策都在組合行程，CLI 是窄把手的一個呼叫者（今天 loop 仍在葉子，見 [`agent-loop-in-rust.md`](agent-loop-in-rust.md) 開頭）；不帶 `--composition` 的 CLI 路徑退場（#2573 決定 10、11，[`agent-loop-in-rust.md`](agent-loop-in-rust.md) 第 2 節）。
- **single**：退場（選 (a)）。

**macOS 的限制**：今天組合行程只在 Linux 編得起來（`cargo build` 在 macOS 上死在 `landlock` 這個 Linux 專用相依；在 macOS 上用 `cargo check --offline` 與 `cargo build --offline` 都重現過）。開發機是 macOS，CLI 要在開發機上跑，N9 要先讓組合行程（或至少內核與橋）在非 Linux 上可編譯與執行。這不在 #3026 的決定範圍，但它擋住 CLI 在開發機的路徑，所以列成 N9。

### 13.4 跟 #2576 Q7 的關係

#2576 Q7 原寫：`--process-model` 預設 `single`、`single` 至少保留一個版本。選 (a) 之後這兩部分都要改（demian 2026-11-30）：

- single 在切換那一刻退場，「至少保留一個版本」不再成立；切換之後出貨物裡沒有 Cordis，single 沒有可保留的實作。
- `--process-model` 預設改成 `per-thread`。
- 這是出貨行為的變動，列入升級指南（14.3 第 6 點）。

### 13.5 比較與結論

| 標準 | (a) per-thread，single 退場 | (b) single 跑同一個 Rust 容器 |
| --- | --- | --- |
| 正確性（C17） | 一條對話一個葉子，擁有者不共葉，天然成立 | 要把葉子按擁有者分，分組寫在期望樹並由 B18 驗；多一層分組邏輯 |
| 失敗與恢復 | 一條對話崩潰只影響它自己（監督行程重起那一對） | 一個組合行程死掉，所有對話一起重起；葉子按擁有者分，葉子崩潰只影響那個擁有者 |
| 效能與容量 | 葉子數＝同時活著的對話數；Rust 側每條約 2 MiB；Node 葉子是大頭 | 葉子數＝活躍擁有者數，通常少於對話數；組合行程只有一個 |
| 維護成本 | 少一種模式；一條路徑 | 保留兩種模式；`single` 的組合行程要處理多對話多葉子 |
| 產品需求（內網、多人共用主機） | 符合；每條對話一個行程，行程邊界天然（#2698 對話行程起動時上核心級的檔案限制） | 符合，但組合行程是共用的信任核心，不能有擁有者混淆的 bug |
| 現有基座做不做得到 | 監督行程與 `--composition` 已有，serve 還沒接（#3383） | 組合行程今天一對一（`composition/mod.rs` 一個 `--leaf-socket`、一個 thread），收多對話要改 N5 的協定；工作量比 (a) 大 |
| 對 Q7 | 要改 Q7（預設與保留） | Q7 照舊 |

**結論：選 (a)（demian 2026-11-30）。** 理由：(b) 工作量更大，而且它的好處（葉子數少）要靠「一位使用者同時多條對話」才有，這一點沒有量到；(a) 用已經存在的監督行程與一對一的組合行程，失敗隔離也最乾淨。代價是 #2576 Q7 要改（13.4），且切換之前不能比較兩者在真負載下的容量，所以 13.6 沒量到的數字由 #3383 切換前後補。選 (b) 才需要的兩件事（葉子按擁有者分的規則、多對話組合行程的協定）不做。

### 13.6 切換前後對照的量具

13.2 量不到的幾項，量具是 `harness/apps/harness/src/measure/switch-footprint-3980-driver.ts`（純函式與輸出格式在同目錄的 `switch-footprint-3980.ts`）。它在 Linux 容器裡跑（`--pull=never`、`--network=none`，假模型起在容器內 loopback，不打真端點），`single` 與 `per-thread` 兩臂只差 `--process-model`，輸出同一個形狀，某一臂沒有的角色填 `null`：

1. **葉子**：每回合單獨起一次 Node 行程載入完整出貨清單（`process-footprint-3026.ts plugins`，tsx 原始碼模式，同 13.2 那一列），記 spawn 到印出結果的毫秒、載入毫秒與 RSS；這件事不分臂，每回合一次。另在每一臂裡按角色量葉子（`single` 是 serve 本身，`per-thread` 是綁了 thread 的對話行程）在第一句收尾後的 RSS 與 PSS；開第一條時才補起、還沒綁的預熱行程照 pid 另列，不平均進去。
2. **監督行程與起對話的延遲**：監督行程本身的 RSS 與 PSS（`single` 是 `null`）。開對話量的是從開下行到 `run.start` 受理的毫秒，分兩組，條件由驅動先定好：
   - **池裡有現成的**：每條開之前等 `WARM_SETTLE_MS`，依序開 K 條。
   - **要等一條起好**：等過之後連開兩條、中間隔 `PAIR_GAP_MS`，開 K 對。監督行程每把預熱池的一個指派出去就馬上補一個（`harness/native/sandbox-spawner/src/supervisor/mod.rs:1495-1497`），而且指派時連還在起動中的也拿（同檔 1537-1538）；serve 不傳 `--warm`，池子是 1 個。所以第一條拿到現成的，第二條拿到第一條開的時候才補起的那一個，它的受理毫秒就是起一條對話行程到能受理的時間。少算的是第二條送出之前那個行程已經起了的那一段，最多 `PAIR_GAP_MS`。成對那一組同時活著的對話行程有 2K＋1 個，要不超過名額。輸出記第二條比第一條慢的對數，不等於對數就表示這個前提沒成立。
   - `single` 照同樣兩組開，兩組應該差不多，當對照。
3. **N 條對話**（預設 N＝10、50、100）：N 條同時送一句，量每條的首句毫秒與收場；`MemAvailable` 在 serve 起之前、起好之後、那一輪期間的最低值與收場後各讀一次。容器裡讀到的是整台 Linux VM 的數字。

跑法、組態與要多久寫在 #3980。基準在切換 PR 合併前、`develop` 還是 `single` 時量，切換之後用同一支再量一次（#3383 第 3 項）。

**名額的限制**：`per-thread` 的監督行程照記憶體算名額（`harness/native/sandbox-spawner/src/supervisor/memory.rs` 的 `capacity_for`：記憶體 M MiB 時是 ⌊（M／2 − 169）÷ 209⌋），`thread-capacity` 那一列沒寫 `maxProcesses` 時 serve 不傳 `--capacity`（寫了就照它，[#4286](https://github.com/DemianLi/nexus-agent/issues/4286)）。7.6 GiB 的主機是 17 條，N＝50、100 會有一部分被拒（`thread_at_capacity`），量具記被拒的條數與出現過的錯誤碼，每個 N 另記每回合真的跑起來的條數 `admitted` 與 `full`（每回合都 N 條全跑起來）。`full` 是 `false` 的那一列是少於 N 條的數字，不能跟另一臂的同一個 N 直接比；要兩臂對照，NS 裡放一個不超過名額的 N。要量到 N 條全部跑起來，主機記憶體要約 2 ×（N × 209 + 169）MiB 以上。

## 14. 出貨切換的形狀（給 #3383 的三樣東西）

切換由 #3383 做。這張的設計給它三樣：測試路徑怎麼起、一致性套件與 gate 的判斷表、切換那一刻改哪幾處。

### 14.1 切換前的測試路徑怎麼起

- serve 起監督行程時（`process-launcher.ts` 的 `supervisorLaunch`，今天只帶 `--conversation`）能帶 `--composition`，預設仍走舊路徑；這一步放進 #3383 的第 1 點。
- 組合行程進打包：今天打包照檔名只收 `nexus-supervisor` 與 `nexus-host`（`harness/native/sandbox-spawner/README.md:241`），加上 `nexus-composition`，`release:verify-packed-install` 驗它在。
- 測試路徑的內容：相容葉（K14）只在測試路徑；新契約的一致性套件跑在組合行程加葉子上（`per-thread.integration.test.ts` 已有起一對的做法）。

### 14.2 新契約的一致性套件與切換 gate 的判斷表

新一致性套件要檢查的項目（在舊的 `checkConformance` 之上改寫，並取代 `migrated-plugin-gate.ts`，不並存兩份）：

1. manifest 合格、與 `apply` 用的 handle 一致（B9）。
2. `unload`：卸載後活資源回到掛載前（時間可組合性，走真容器）。
3. `missing`：缺提供者時停在等待而不是拋（空間可組合性，走真容器）。
4. 事件與 hook 的輸入輸出符合 schema（第 12 節）。
5. 設定 schema 與表單一致（C6）。
6. 能力授權：只拿到宣告過的 handle（B3）。
7. 過時回報被丟棄、重起後沒有東西指向舊世代（A10、C21；沿用第 16 節的不變量）。

**第 4 項的現況**：manifest 的 `hooks` 欄位宣告這一列用到的 hook 與事件的輸入輸出 schema（定義只在 `harness/packages/nexus-sdk/src/hooks.ts`，manifest 引用同一個物件）。套件的 `hooks-schema` 格攔 `agentLoop.preStep`、`events.on`、`tools` 的 `onResult`／`gate`／`gateRules`／`threadSource` 與 `ToolThread` 的 `on`／`section`／`admit`／`gate`／`gateRules`，拿 target 給的樣本叫插件登記的回呼，驗樣本合輸入、交出的值合輸出；登記時就交的值（閘門規則、字串的提示詞段）直接驗輸出。工具本體、命令結果、投影、會話參與者、服務呼叫、channel 的 `data`、日誌事件的 `data` 不歸這一格；codegen 與橋口嚴格解析（第 12 節）還沒做。

**gate 判斷表**（一顆插件處在哪些狀態算過、哪些算不過；這張就是 #3383 的判斷表來源）：

| 這顆插件的狀態 | 算過？ |
| --- | --- |
| `contract: v2`，新一致性套件全綠，清單上它那一列受 `ROW_RULES` 管 | 過 |
| `contract: v2`，套件有任一格紅或沒有斷言 | 不過，指名那一顆那一格 |
| `contract: v2`，沒有 manifest | 不過 |
| `contract: v1-cordis`（還用 `Context` 或 `ctx.*`） | 測試路徑可以；**切換時不過** |
| 沒有 `contract` 欄 | 不過 |
| 缺 manifest 的三顆（memory、telemetry-otel、workspace-changes）還沒補 | 不過，直到補了並標 `v2` |
| 清單上有一列不是函式插件（48 列）而 #3382 沒定去處 | 不過 |
| 清單上有一列不受 `ROW_RULES` 管 | 不過 |
| 相容葉還在出貨清單裡 | 不過（K14：不進出貨） |

**現況（#3383 第 1 項）**：gate 在 `harness/apps/harness/src/switch-gate.ts`，`migrated-plugin-gate.ts` 已拿掉。比上表多定了三件：#3382 去處是「變成插件」或「拿掉」而還沒做的非函式列也算不過；相容葉今天沒有實體，以列 id 或 specifier 含 `compat` 認；切換的判定點是 `process-model` 不是 `single`。上面七項新套件都有格；設定有表單帶不出來的限制的插件列在 `CONFIG_FORM_GAPS`，套件放行、gate 仍當違規列出；這張表現在是空的。JSON Schema 講不出來、又不能放寬的 `refine`，插件在那個節點上用 `.meta(declareSubmitChecks(…))`（`@nexus/sdk/v2`）宣告「提交時由伺服器查」，`configToJsonSchema` 的結果仍是 `partial`、宣告列在 `submitChecks`，套件的設定表單格認得宣告、判過（#3614）。

### 14.3 切換那一刻改哪幾處

在同一個 PR 裡一次改完：

1. `harness/apps/harness/cordis.serve.yml` 的 `process-model` 列（`:59-62` 的 `mode: single`）：`mode` 改成 `per-thread`，single 退場（第 13 節選 (a)）。
2. serve 起監督行程的參數（`supervisorLaunch`）：預設帶 `--composition`。
3. 打包清單：加 `nexus-composition`。
4. 出貨清單上每一列的 `contract` 欄全為 `v2`，gate 綠。
5. `docs/operations.md` 講行程模型的段落（`## 行程模型：single 與 per-thread`）與停機順序段落。
6. 升級指南（行為有變的地方，照 `docs/release.md`）。
7. 之後 #3030 才刪 vendor 的 Cordis 與 `cosmokit`，拆相容層，CI 擋回流。

## 15. 設計時一併收的結構問題

### 15.1 貢獻的形狀

今天的 12 格宣告在 `harness/apps/harness/src/plugin-contributions.ts:22` 的 `RowContributions`：`tools`、`toolOptions`、`gates`、`resultListeners`、`preSteps`、`participants`、`projections`、`skillSources`、`commands`、`services`、`systemPrompt`、`threadSources`；內建列的 8 個 id 與順序在 `builtin-rows.ts:5` 的 `BUILTIN_ROW_IDS`。

新契約從這一份出發：**manifest 的 `contributes` 一節用同樣的 12 個鍵宣告一列提供什麼**，是兩種語言共同的唯一來源（B9）。Rust 的列舉與結構、TS 的 `RowContributions` 型別、葉子薄層的形狀，都由它 codegen，不是第二份。加一格 = 改 manifest 的 schema 一處，兩邊的處理點都會編不過（Rust 用窮盡的 `match`，TS 用 `satisfies Record<…>`）。一列之內的折疊順序照今天：`tools`（帶 `toolOptions`）→ `gates` → `resultListeners` → `preSteps` → `systemPrompt` → `projections` → `participants` → `skillSources` → `commands` → `services`，之後才跑 `threadSources`；這個順序今天是程式碼（`plugin-config.ts:836-927` 的 `FOLD_STEPS` 與 `THREAD_SOURCES_STEP`，`ConsumedKeys` 檢查每一格都被消費），文件只寫各格走哪個通道；新契約把順序寫進語意文件，由確定性測試釘住。

### 15.2 分配規則：只有一份，逐格取哪一邊

新容器只有一份分配規則：容器沒有「沒有樹的路徑」。今天走 `mountDetached` 的（`tool-catalog.ts`、量具、不帶樹的測試）在新容器裡是**只有幾列的期望樹**，走同一份規則。下表抄自 #3346 正文〈兩份分配程式的差異〉，最後一欄是取哪一邊。

| 格 | 樹（`#verdictOf`、`#assign*`，`plugin-tree.ts:748-754`） | 沒有樹（`mountDetached`，`:1137`） | 新規則取 |
| --- | --- | --- | --- |
| `tools`、`toolOptions`、`gates`、`resultListeners`、`preSteps`、`participants` | 來源是這一列的 | 同 | 同（兩邊一樣） |
| `threadSources` | 來源是這一列的；讀服務的授權表可由建樹的人換（`threadServiceGrants`） | 來源是這一列的；授權表一律是出廠那一份 | **樹**：授權是政策表上的項目（B3），沒有「出廠那份」特例 |
| `projections` | 同一個 key 多列登記時，只交給登記順序上第一個活著的列 | 來源含這一列就給，沒有「只交給一列」 | **樹**：登記順序＝期望樹順序；落選的列不拿到單元，並記一筆 K17 事件（不靜默） |
| `skillSources`、`commands` | 登記的列要活著 | 來源是這一列的 | **樹**：沒活著的列不貢獻 |
| `services` | 契約版本不合，把那一列判掉 | 拋錯 | **樹**：綁定時 `ContractMismatch`，那一列 `Failed`，帶原因；不拋 |
| `systemPrompt` | 取不到、歸屬不符、範圍不合、組不出來，都把那一列判掉 | 取不到、歸屬不符、範圍不合拋新的錯；組不出來，原本的錯原樣往外 | **樹**：判掉那一列，錯誤進事件紀錄 |
| 列沒起來 | 判成停用或掉列，帶原因 | 拋錯 | **樹**：容器不拋；呼叫端（例如 `tool-catalog` 要求一列都不掉）自己讀結果決定要不要拋 |
| 列的範圍（`include`、`session-durability`） | 樹有 | 沒有 | 都是期望樹上的普通列，有沒有由期望樹決定 |

**#3385 的結局**：今天沒有樹時兩列共用同一個 projection key，第二列折進 thread 的註冊表時被拒，整次組裝失敗。新規則下兩列走同一份分配，第二列落選、不拿單元，組裝照常完成，K17 記一筆落選；#3385 在新容器下**消失**，不需要另修；是否要在切換前先修 TS 樹由 demian 決定（影響只有不帶樹的測試路徑，出廠清單與測試裡沒有兩列共用同一個 key 的情況）。

### 15.3 `ROW_RULES` 的 `live` 欄

一列受什麼規則管今天在 `plugin-row-rules.ts:28` 的 `ROW_RULES`（66 列，以列 id 為鍵）。容器怎麼讀它是 #3382 第 4 題。這張只管 C8 的「逐欄位 live」要在表上多什麼：

- 加一欄 `liveFields: readonly string[]`：這一列的設定欄位裡，哪些 live（走設定訂閱、不重啟）；沒列的欄位走 K5 的候選切換。預設空陣列。
- `reload` 那一欄（`startup-read`、`next-thread` 兩個值）仍管「整列」的重載類別；`mount-restart` 今天沒有任何一列用，已刪（[#3382](base-scope-and-row-destinations.md) T12）；`liveFields` 是欄位級的例外。混改（同時改 live 與非 live 欄位）走候選切換。
- 欄位名要能對上 manifest 的設定 schema（第 12 節的 CI 檢查）。
- B8 要求表的 reload 欄標明「改接線的影響」，那是 #3382 的事，這裡不加。

## 16. A10 原型（做了什麼、量到什麼、定案或改方向）

位置：原型不在版控裡，最後一版在 `52785d5bf` 的 `docs/design/a10-prototype/`，用 `git show 52785d5bf:docs/design/a10-prototype/src/lib.rs` 取回。它是獨立 crate（自己的 `[workspace]`，不相依任何套件，不進出貨）；是設計證據，不是實作。下面的結果表是當時 `cargo run --release` 的輸出，現在不能在 repo 裡重跑。

**做了什麼**：一個確定性模擬（單一種子決定整個執行，通道抽成佇列，故障由種子注入）。模型裡有一台 Rust 收斂迴圈、8 列有依賴的插件、一個帶世代號的葉子。迴圈下指令（apply、dispose，帶世代號與序號），葉子回報（Applied、Disposed）；隨機事件包含期望樹被改、葉子被殺、葉子被重起、指令與回報被延遲重排、回報被重複送。重起時做一次原子撤除（所有指向舊世代的綁定一起移除）並給新世代號；同一個 fiber 在進行中崩潰累計 3 次就被隔離。

**不變量**（每一步檢查）：(I1) 沒有 Active 的 fiber 指向舊世代；(I2) 葉子活著時，每個 Active 的 fiber 都在葉子上；(I3) 葉子 apply 時依賴已在；(I4) 葉子 dispose 時沒有依賴者還在；(I5) 靜止之後（沒有新故障、期望樹不再變）狀態收斂到期望（扣掉被隔離的列）。

**量到什麼**（`cargo run --release`，20,000 個種子、每個 400 步、共 800 萬步；故障率很高：平均每 20 步重起一次葉子，所以隔離數很多，不是真實的崩潰頻率）：

| 組 | 違規的種子 | 沒收斂的種子 | 重起次數 | 丟掉的過時回報 | 被隔離 |
| --- | --- | --- | --- | --- | --- |
| 正確的內核 | **0** | **0** | 404,918 | 74,847 | 48,595 |
| 突變：不丟過時回報 | 14,424 | 222 | 404,923 | 0 | 58,433 |
| 突變：不做原子撤除（舊指令不清、列不重設） | 10,107 | 1,268 | 404,975 | 17,345 | 65,815 |
| 突變：內核不排依賴順序 | 740 | 0 | 404,919 | 74,785 | 48,758 |

`cargo test --release` 的兩個測試：正確的內核零違規且全部收斂；三個突變各自讓違規的種子大於 0（證明這組不變量真的會紅）。

**結論**：

1. **A10 的方向在模擬層級成立**：整棵樹一台收斂迴圈、葉子是帶版號的執行器、過時回報丟棄、重起時原子撤除，這四件事組合起來，在 800 萬步的故障注入下沒有任何不變量被違反，而且每一件拿掉都會紅。
2. **對 A3、A5、A8 的改寫有直接證據**：「內核不排依賴順序」的突變在葉子沒有第二份排序的情況下就違規；反過來，內核排對了，葉子不需要自己檢查跨 fiber 的順序。所以跨 fiber 的規則只放 Rust，葉子只保證單一 fiber 內的 effect（11.1）。
3. **定案（demian 2026-11-30）**：A10 的「Rust 擁有生命週期、葉子是帶版號的執行器、期望樹宣告式」定案。**原型沒涵蓋**的、不能算已證明的：真橋的延遲與亂序（模擬用佇列代替）、真 JS 的 effect 與 `AbortSignal`、候選與舊版並存（A14 的切換）、時限與殺葉子（時鐘沒有進模型）、主機級的負載。這些列為 N5、N1 與 #2583 的驗收，由實作卡用同一套種子加故障注入的測試方式補上（A15）。
4. **A15 的驗法**：確定性模擬加性質檢查，TLA+ 只留給版號、殺葉子、重起那一小段當設計規格；這個原型就是第一個示範，不變量 I1–I5 就是那一小段規格的候選。

## 17. #3381 列 → 落點

56 個列號每一個都在。「落點」寫這份設計的章節或條文；落在 #3382 的五列寫「#3382」。表上標「題」的是〈#3381 拍板落在哪一題〉的歸類；七列依 PM 歸類的在最後一欄寫設計時的確認。

| 列 | 落點 | 題 | 七列確認 |
| --- | --- | --- | --- |
| A1 | 5.2 K6；內核語意文件 | 6 | PM 歸 6（建議欄原寫 6），確認：6 |
| A2 | 5.1 K3 | 3 | PM 歸 3，確認：3 |
| A3 | 11.1（含葉子那半的改寫） | 9 | |
| A4 | 5.1 K4 | 3 | |
| A5 | 6 | 4 | |
| A6 | 5.1 K3；11.1 | 9 | |
| A7 | 6 | 4 | |
| A8 | 5.4 K9 | 3 | |
| A9 | 5.5 K11 | 3 | PM 歸 3，確認：3 |
| A10 | 5.2 K6；16 | 3 | |
| A11 | 6 | 4 | |
| A12 | 11.4 | 9 | PM 歸 9，確認：9 |
| A13 | 5.7 K16；11.2 | 9 | |
| A14 | 5.2 K5 | 3 | |
| A15 | 8；16 | 6 | |
| A16 | 5.7 K15 | 3 | |
| B1 | 5.3 K7 | 3 | |
| B2 | 5.3 K7 | 3 | |
| B3 | 5.1 K18；12 | 10 | |
| B4 | 5.1 K18；12 | 10 | |
| B5 | 5.1 K2；7 | 3 | PM 歸 3，確認：3（「改寫量計入 #3026／#3029」落在第 7 節） |
| B6 | 5.1 K18；12 | 10 | |
| B7 | 5.3 K7b；10（N3） | 8 | |
| B8 | #3382 | — | |
| B9 | 5.1 K1 | 3 | |
| B10 | 5.3 K7；12 | 10 | |
| B11 | 5.1 K2 | 3 | |
| B12 | #3382 | — | |
| B13 | 5.9 K17；11.2 | 9 | |
| B14 | 5.3 K8 | 3 | |
| B15 | 5.3 K7b；10（N3） | 8 | |
| B16 | 5.3 K7b；10（N3） | 8 | |
| B17 | 5.6 K12 | 3 | |
| B18 | #3382 | — | |
| B19 | 5.9 K17；8 | 6 | |
| C1 | 5.4 K9；12 | 3 | |
| C2 | 5.4 K9 | 3 | |
| C3 | 5.4 K10；8 | 6 | |
| C4 | 5.4 K10 | 3 | |
| C5 | #3382 | — | |
| C6 | 12 | 10 | |
| C7 | 5.2 K5 | 3 | |
| C8 | 12；15.3 | 10 | |
| C9 | 12；10（N8） | 8、10 | |
| C10 | 5.1 K1 | 3 | |
| C11 | 5.8；12 | 10 | PM 歸 10，確認：10 |
| C12 | 5.8；10（N1） | 8 | |
| C13 | #3382 | — | |
| C14 | 5.8 | 1 | |
| C15 | 5.8 | 1 | |
| C16 | 5.5 K11 | 3 | PM 歸 3（跟 A9 同一條換版路），確認：3 |
| C17 | 5.7 K13 | 3 | |
| C18 | 5.7 K14 | 3 | |
| C19 | 5.1 K18；12 | 10 | |
| C20 | 11.4 | 9 | |
| C21 | 11.4；5.2 K6 | 3 | |

## 18. 沒做的、有限制的

- **審**：不等 dev-rs（demian 2026-11-30），以 verifier 判定加 demian 拍板為準；第 7、11 題與 A10 已由 demian 拍板（第 2 節），verifier 判定還沒有。
- **容量與記憶體**：只量到 13.2 列的那幾個；負載量測與 Linux 上的完整葉子沒量。
- **A10 原型**：模擬層級；真橋、真 JS、時限、候選切換沒涵蓋（第 16 節 3）。
- **論文**：arXiv 2608.25512 沒有讀（沒有下載核可），時間與空間可組合性的定義照卡的說法。
- **卡正文與子卡**：〈已拍板〉已寫進卡正文；#3027–#3029 正文補做法、#3029 子卡、第 8 題的新內核卡、關 #2596–#2598，在這份設計合併之後做。
- **不改 `docs/ownership/` 底下的檔**；跟 `provenance.json` 的互指只在語意文件這一側。
