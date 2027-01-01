# nexus 內核的語意

描述已合併的插件樹內核（`harness/native/sandbox-spawner/host/src/kernel/`，#2569）今天的行為，以及設計（[`design/plugin-contract-and-kernel.md`](../design/plugin-contract-and-kernel.md)，#3026）要它長成的樣子。對照的 develop 是 `1f89fed19`；Cordis 是 `references/cordis` 的 `01b39624`（`v4.0.0-rc.12`），rutis 是 `references/rutis` 的 `921892d9`。兩份參考都只用來對齊語意與演算法，這份文件用自己的話寫，沒有引用它們的程式碼；列號指 [#3381 對照表](../design/cordis-rutis-comparison.md) 的列。

「已合併」指 `develop` 上現在的行為；「設計」指 #3026 拍板後要做的、今天還沒有的行為，每一段開頭標明。帶標記的段落底下（表格列在格子裡）有看不見的錨點，指向對應的程式符號，由 `.github/scripts/check_doc_anchors.py` 查；改標記要一起改錨點。Cordis 語意對齊的 5 處已登記在 [`docs/ownership/provenance.json`](../ownership/provenance.json)（#3393），第 11 節的表下面列出對得上的條目；清單那一側不改。

## 1. 內核怎麼推進（已合併）
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/mod.rs#run -->

內核單執行緒、不用 async runtime。所有狀態轉換都發生在 `Kernel::run` 裡：`mount`、`dispose`、`commit` 與插件經 `Cx` 做的登記，都只把 fiber 排進待做，不當場轉換。唯一的例外是事件派發（`emit`、`serial`、`waterfall`），它當場同步呼叫 listener，但 listener 也不能觸發狀態轉換。所以插件的回呼裡不會重入狀態機。宿主的事件迴圈每次醒來呼叫一次 `run`，睡多久看 `next_deadline`，醒來後用 `drain_events` 取走內核的事件寫 log 與稽核。（對照 Cordis 的 inertia 與每個 fiber 一個 driver：表 A10。nexus 設計要整棵樹一台收斂迴圈，今天的單執行緒推進已經是那個形狀。）

## 2. fiber 的六個狀態（已合併；列 A1）
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/mod.rs#State -->

| 狀態 | 意義 |
| --- | --- |
| Pending | 還沒 apply，或依賴不在 |
| Loading | apply 回了「還沒好」，在等 |
| Active | 已 apply |
| Failed | apply 失敗、逾時，或自己回「停用」；照設定列掛上的，之後只有提交一棵再要這一列的樹（`commit`）救得回來；不是照設定列掛上的不歸提交管，要換只能收掉再重掛 |
| Unloading | 在收尾 |
| Disposed | 收完了；它的編號之後查不到，也不會被別的 fiber 重用 |

- 每次轉換送一筆狀態事件。
- 依賴的服務都在、提供者都 Active、版本符合宣告的範圍，fiber 才會 apply；缺一個就停在 Pending。
- **內核不解析範圍的字串。** 葉子把插件寫的 npm 範圍化成區間（`@nexus/sdk` 的 `versionIntervals`），`inject` 帶 `intervals`（每段 `[[主,次,修], [主,次,修] 或 null]`，大於等於前者、小於後者，`null` 是沒有上限）給內核比大小，`range` 是原字串，只寫進訊息。兩個都沒給是不限版本；`intervals` 是空陣列就什麼版本都不收；只給一個就拒收，不當成不限版本。有寫範圍（`*` 也算）而提供者沒有版本，算不符。
- apply 失敗或逾時：這個 fiber 已經登記的 effect 全部收掉（回滾），停在 Failed，送一筆 `ApplyFailed`；自我停用同樣回滾並停在 Failed，送 `SelfDisabled`。這個 fiber 不會自己重來，照設定列掛上的，要救只能提交一棵再要這一列的樹，換一個候選頂替它（第 6 節）；不是照設定列掛上的不歸提交管，要換只能收掉再重掛。
- 從沒啟用過的與 Failed 的 fiber 被收掉時，照樣經過 Unloading，收掉它們在啟用之前登記的 effect，再到 Disposed。
- **設計（A1）**：保留這六態與 epoch，另加每個 fiber 的「裝載次數」，供診斷與重試預算用。TS 這一側的六態值表由 codegen 產生，取代 `harness/packages/nexus-sdk/src/fiber.ts#FIBER_STATE` 那份抄來的表。
  <!-- 錨點 設計 還在 harness/packages/nexus-sdk/src/fiber.ts#FIBER_STATE -->

## 3. epoch 與依賴換手（已合併；列 B2）
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/fiber.rs#compute_target -->

`epoch` 是消費者實際綁定的 uid 清單（綁定見第 4 節）。已 Active 的 fiber 只在綁定的實體失效時才重新解析：提供者離開 Active 或被收掉、接線改指別處（授權與版本範圍是實體與消費者的固定屬性，綁定當時過了就不會變，不重查）。重新解析出的 epoch 跟原來不同，就先卸載再用新 epoch 重新 apply，相同就不動（等值合併）。同名的新實體出現時，已綁定的消費者不重載，等自己重新裝載才接新的。閘門只看三件事：存在（在消費者現在綁得上的提供者裡）、提供者 Active、版本範圍；提交中的候選另有一條等待（第 6 節），等的時候當成不存在。設定不會在 fiber 身上改：換設定是提交（第 6 節）建一個新的候選 fiber。

## 4. 服務與 uid（已合併；列 B1）
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/service.rs#Store -->

- 服務以名稱登記、以型別取用；同名、同主體同時只能有一個提供者（別的主體各有一份，見下面〈綁定圖與擁有者〉）。每個實體帶一把服務鍵 `ServiceKey`（介面 id、版本、schema 雜湊；Rust 型別的服務由 `Service::NAME`、`VERSION`、`SCHEMA_HASH` 產生，後兩者沒寫就是 `0.0.0` 與空字串）。取用時先核鍵再核型別：介面 id 相同而版本或雜湊不同回 `ContractMismatch`（附雙方的鍵），鍵相同而型別不對回 `TypeMismatch`。
- `Spec` 由內核複製後自己擁有，不要求 `'static`：編進執行檔的用 `Spec::fixed`（可放進 `static`），manifest 在執行期載入的用 `Spec::from_manifest`（缺 `name`、`inject` 缺 `service`、`range` 與 `intervals` 沒有一起給、區間格式不對、`events` 項不合法、`provides` 項不合法（名字空、重複、超過服務名上限、版本寫法不合法、多欄位）、不認得的欄位都拒絕）。codegen（#3028）不在這裡。
- 每次 provide 產生一個新的 `uid`；消費者綁的是 uid，依賴它的 fiber 用 uid 判斷自己綁的實體還在不在。
- 服務記錄目前 committed 了它的 fiber（`dependents`）；只要不是空的，提供者就不能收掉自己的 effect。
- 讀 `inject` 沒宣告的服務回 `Undeclared`；宣告了但這個 fiber 現在沒有 committed 的實體回 `Inactive`。
- **選配依賴**（`inject` 項帶 `optional: true`）：綁不到（沒有提供者、版本不符、接線被拒或多個候選）不擋 apply，事件照送，不列在快照的卡住邊裡；`Cx::unbound` 列出這次缺的名字，組合模式下葉子拿不到它的 handle。之後出現綁得上的提供者，epoch 變了就重載接上；綁到的提供者離開，也重載成缺著。繞成一圈的不接，見下一條。
- **選配依賴繞成一圈**（程式在 `kernel/cuts.rs`）：綁定綁的是提供者的那一個實體，提供者一重載，綁著它的也要重載，所以圈上的依賴不可能同時都接上，一定有一條選配的不接。`Booting::load` 與 `commit` 先從整棵樹的宣告算出要切哪幾條，內核跑的圖就沒有這種圈。
  - **切哪一條**：必要依賴的邊先全部放進圖，選配的照列的順序（group 依序攤開）、同一列照 `inject` 的順序一條一條放，放進去會繞成圈的就切掉。同一棵樹永遠切同一條，不看當下誰掛著、誰先起來。所以圈上有一列因為別的原因起不來時，照樣切。圈上全是必要依賴的切不了：新對話整份退回，熱換時跟著重建的列停在等待。
  - **哪些算邊**：同一個主體、版本在範圍裡、列沒停用。標了 `provider: host` 而由樹上的列提供的（沒掛落盤時的 `sessionDurability`）也算；自己選配自己提供的不算。沒宣告就提供的服務、`provide_shared` 的共享、明確接線、政策表與插件自己掛的子 fiber 看不出來，它們接成的圈仍靠整棵樹的時限收。
  - **切掉的那一項**等同提供者不在：不等它、它出現了也不重載去接，名字在 `Cx::unbound`。會攔工具的列也一樣照掛，所以少了就不安全的依賴要宣告成必要的。
  - **看得到**：`Kernel::cut_edges` 列出每一條是哪一列、哪個服務、圈上有哪幾列；組合行程放進 `tree` 的回覆（第 12 節），由 `serve` 印出來。
  - **換另一列犧牲**：圈上有兩條以上選配的才換得了：調列的順序，排在後面的那一條被切。只有一條時，不管怎麼調都是它。

**通知的時機**：provide 與 fiber 進出 Active 都只把相關 fiber 排進待做（`kernel/mod.rs#provide_impl`、`kernel/fiber.rs#set_state`，都經 `kernel/fiber.rs#notify_name`），由同一次 `run` 的 settle 接著推進（`kernel/fiber.rs#settle`、`kernel/mod.rs#run`）；沒有「提供者一換，消費者當場在 provide 的呼叫裡被呼叫」的路。插件的回呼不會重入狀態機（只有 `settle` 呼叫 `kernel/fiber.rs#step`），所以回呼裡看不到半個狀態。

**綁定圖與擁有者（已合併；列 B1、B2、B7、B13、B15、B16；程式在 `kernel/binding.rs`）**：
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/binding.rs#may_bind -->

- **綁定**是消費者的一項 `inject` 綁到一個提供者實體的 uid；消費者的綁定記在 fiber 上，提供者實體記綁著它的消費者（反向邊）。`Kernel::bindings` 列出整張圖，`Kernel::dependents_of` 由提供者那一列找到綁著它的消費者。提供者收掉前等綁著它的消費者先離開（drain），同第 5 節。
- **主體**是有層級的路徑（機關／單位／使用者），空路徑是主機層。fiber 的主體預設承自父 fiber；`Row::Group` 的 `owner` 換掉底下整棵子樹的主體。`Row::per_owner` 由同一份範本對每個擁有者生出一個 group，就是「一人一份帶擁有者的提供者列」。提供者實體的主體是提供它的 fiber 的主體。
- **擁有者檢查**：消費者只綁得到同主體的提供者；提供者用 `Cx::provide_shared` 宣告共享給某個前綴（逐段比），主體在那個前綴底下的消費者也綁得到。看不到的提供者對自動解析不存在，所以兩個擁有者要同名服務各有一份、互不可見；同一個主體同名只能有一個（`AlreadyProvided`）。擁有者檢查只在一個函式（`binding::may_bind`）；裝了政策表時，之後再過下面那一節的授權。
- **明確接線**：自動解析在現在綁得上的提供者裡剛好一個就綁（候選只算不是自己提供的、提供者 ACTIVE、過得了 `may_bind` 的；提交中的候選在等替代時一個都不算，見第 6 節）；沒有就等；多個送一筆 `Ambiguous`、停在 PENDING，要用 `Kernel::wire(消費者, 服務名, 提供者那一列)` 指定。接線到看不到的提供者回 `Denied`、送一筆 `BindingDenied`（稽核用），不記；提供者還沒提供時先記，提供了才查，查不過一樣送 `BindingDenied`、消費者等。這取代 isolate：內核沒有隔離邊界，也沒有尚未實作的入口。
- **只增事件紀錄與診斷快照**（#3403；列 B19、C3；程式在 `kernel/graph.rs`）：綁定（`Bound`／`Unbound`）、明確接線（`Wired`／`Unwired`）與訂閱（`Subscribed`／`Unsubscribed`）每次變動在變動當下追加一筆，編號從 1 連號；`Kernel::graph_log` 只回唯讀切片，舊的筆改不到也刪不掉。`graph::replay(紀錄)` 重建的圖等於當下的 `Kernel::graph()`。`Kernel::snapshot` 是當下的圖加卡住的邊：停在 PENDING 的消費者解析不到的依賴，原因是沒有現在綁得上的提供者、多個候選、接線被拒或版本不符。這份紀錄只記圖的邊；狀態轉換、被拒、委派、封住與隔離仍是 `KernelEvent`。
- **訂閱是圖上的邊**：listener 登記時是一條 `Subscription`（登記者 fiber 到事件名），登記者卸載或 apply 回滾時邊被刪，各記一筆；派發仍走同一張 listener 表。一次性訂閱（第 7 節）在第一次呼叫之前刪邊。manifest 宣告訂閱還沒做（第 10 節）。
  <!-- 錨點 設計 無符號 manifest 的訂閱欄位還沒有名字可查 -->
- `wire` 與提交沒有呼叫者的身分檢查：能呼叫它們的只有宿主。

**能力授權（已合併；列 B3、B4、B6、B17；程式在 `kernel/grant.rs`）**：授權以字串為鍵（服務名、方法名），身分是呼叫它的 fiber，不發可以傳來傳去的 handle 值。
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/grant.rs#authorize -->

- **政策表**（`Kernel::set_policy`）：誰（插件名加主體前綴，或宿主）能對哪個服務（可再限定提供者那一列）做什麼。沒裝時綁定與讀服務只看擁有者；裝了之後沒列到的一律拒絕，同一組有多列時取最前面那一列。只能在掛任何插件之前裝。綁定時、宿主讀服務時與每次 `authorize` 都查。宿主用 `Kernel::service` 讀服務，與 `Kernel::authorize`，由 [`kernel_policy_table.rs`](../../harness/native/sandbox-spawner/host/tests/kernel_policy_table.rs) 的 `every_small_policy_table_answers_like_the_model` 守著：只比准不准。插件名、服務名、提供者名、主體前綴與兩種樹形都是固定的一組，方法範圍也固定（第一列只准 `a`，第二列只准 `b`），在這裡面窮舉兩列以內的表；其他的名字、前綴、樹形、`Scope` 與三列以上的表沒有窮舉。宿主照名字取的 `Kernel::remote` 與 `Kernel::for_each_remote` 不在這條測試裡（#4713）。綁定時那一處由 [`kernel_grant.rs`](../../harness/native/sandbox-spawner/host/tests/kernel_grant.rs) 守著。
- **綁定參數**：範圍 `Scope` 是方法、路徑前綴與具名配額，取代 `intercept`。`authorize(消費者, 服務名, 方法)` 通過時把這次呼叫的範圍交回呼叫它的人；把範圍送到提供者手上還沒接。方法在範圍外回 `Denied`、送一筆 `AccessDenied`。
- **比到哪裡**：只有走 `authorize` 的呼叫比到方法。`Cx::service` 與宿主的 `Kernel::service_for` 拿到的是型別值，授權單位是整個服務；葉子取宿主服務時，組合行程的內核以方法 `take` 查一次 `authorize`；宿主的 `Remote` 呼叫分派還沒接。
- **子插件**：政策表只認宿主組出來的列（往上每一層都是根或 group）。插件掛的子插件（包括它 `load` 的列）只有父用 `Cx::delegate` 明確給它的授權；它自己宣告的 `inject` 在裝了政策表時綁不到；`authorize` 對它不論有沒有裝政策表都只看委派。
- **委派**：只給直接的子 fiber，範圍必須整個落在委派者的範圍裡，超出就整個拒絕、不取交集，回 `Denied` 並送 `AccessDenied`；成功送 `Delegated`。子的主體也要過擁有者檢查。每次使用沿委派鏈往上查：父的綁定沒了回 `Expired`。換掉給某個子 fiber 的委派時，它往下委派出去的一併失效，不會復活。「只縮小」由 [`kernel_permission_sim.rs`](../../harness/native/sandbox-spawner/host/tests/kernel_permission_sim.rs) 的隨機模擬守著（第 14 節的 I6）。
- **重新掛上之後**：只重起子 fiber（`Kernel::revoke`），父給它的委派還在，它往下給的沒了。父重起或換設定、提供者重起或換掉（隔一層的也是），底下的子都是新的 fiber，沒有任何授權，要重新委派。提交同一份設定不動，委派都還在。
- **封住與撤銷**（`Kernel::seal(主體前綴)`；空路徑是整棵樹）：立即生效、不能解開，不等 `run`，也不走提交（提交可能回 `Busy`；設計 K12 說封住是期望樹的屬性，這裡先收成內核的狀態）。前綴底下持有的與指向它們的授權回 `Expired`；登記、接線、委派回 `Expired`；fiber 在之後的 `run` 卸載、不再 apply，進行中的 apply 取消。狀態分得開：重起中是 `Loading`／`Unloading`，已封住是 `Health::Sealed`。子插件與 group 的列是父的 effect，隨父收掉，所以留在樹上的是封住範圍裡最上層的列。晚到的葉子回報照版號丟棄（第 12 節）。只封住委派者時，主體在前綴外的子也當下失效，由 [`kernel_policy_table.rs`](../../harness/native/sandbox-spawner/host/tests/kernel_policy_table.rs) 的 `sealing_only_the_delegator_expires_the_childs_grant_before_the_next_run` 守著。
- 稽核走 `KernelEvent`（`AccessDenied`、`Delegated`、`Sealed`），不在只增紀錄裡。
- 葉子的工具閘門有函式的 `gate(listener)`（#3465）與寫成資料的 `gateRules(set)`（組合模式的 native loop 由 Rust 求值，`host/src/approval.rs`）：授權名單在 TS 宿主，不在這張政策表，答案只能讓判定更嚴。C9 的易變欄位還沒做，改欄位的能力可以用同一套 `authorize` 表達。
  <!-- 錨點 設計 無符號 易變欄位的做法還沒有名字可查 -->


**服務鍵（已合併；列 B10）**：就是本節第一條的 `ServiceKey`，介面 id、版本與 schema 雜湊三欄。
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/service.rs#ServiceKey -->

**設計（B14）**：服務是方法集合，沒有共用可變值；今天 `service_mut` 還拿得到服務值的可變參照。
<!-- 錨點 設計 還在 harness/native/sandbox-spawner/host/src/kernel/mod.rs#service_mut -->

## 5. 卸載順序（已合併；列 A3、A4）
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/fiber.rs#advance_unload -->

- 先等依賴自己服務的 fiber 都卸載完（這段期間自己的 listener 與計時器照常被呼叫），再收自己的 effect。依賴者是自己的祖先、而且已經開始收 effect 的，不等（它在等這個 fiber 收完，否則互等）。
- effect 照登記的反序開始收：同步的當場收完，回「還沒好」的交錯推進。
- 子 fiber 是父 fiber 的 effect，輪到時只被要求收掉，實際卸載在之後的步驟；父等全部子 fiber 收完才結束卸載。
- 一個 effect 收尾回錯，只寫一筆事件，不擋其他 effect。

## 6. 提交期望樹（已合併；列 A14、C7、C12）
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/commit.rs#commit -->

執行期改樹只有一個入口 `Kernel::commit(tree)`：換設定、加列、拿掉列、換掉失敗的列，都是提交一棵新的樹。`mount` 只掛一個不歸提交管的 fiber，`load` 只在啟動時第一次填樹，`dispose` 收掉一個 fiber，三者都不改樹的期望狀態。

- **接受或拒絕**：`commit` 當場檢查整棵樹，沒停用的列設定都解析得過、現在樹上必掛的列新樹裡都還在且沒停用。有一項不過就整棵拒絕：回 `CommitError`、送一筆 `CommitRejected`，樹上什麼都沒動，連 fiber 都沒建。同一時間只有一次提交在跑，之前那次還沒結束再提交回 `Busy`。
- **對上舊的列**：同一層用列的名字加「第幾個同名的」對上。插件與設定都沒變的列不動（下一條的除外）；group 逐層比，改到哪一列就只動那一列。
- **跟著提供者重建**：提供者這次換掉時，現在綁著它的列（選配依賴也算），與再綁著那些列的，設定沒變也在同一次提交建候選，用新的提供者試掛，全部健康才一起切。範圍照現在實際的綁定往外推；沒綁著的（停在等待的、選配而沒拿到的）不動。換掉是指這次新掛的列在同一個主體宣告提供同名服務（改設定、換列名、放進新的 group 都算），或提供它的那一列沒宣告過、而那一列有替代（含那一列自己掛的子 fiber 提供的；那一列在換掉的 group 裡時，看的是整個 group 有沒有替代，不看裡面還有沒有那一列）。明確接線跟著候選走：接線指的列有同名的替代就接過去，換了列名或拿掉就不接、回到自動解析。所以把提供者改壞時，掛失敗的依賴者會讓整份退回，訊息指名的是掛失敗的那一列、不是被改壞的提供者；舊的樹整棵照跑。不是照設定列掛上的 fiber（插件自己掛的子 fiber）不建候選，切換後才重載。
- **會停在等待的列不重建**：必要依賴只是被拿掉、沒有列頂替，或替代宣告的版本不在它要的範圍，這一列切換後就停在等待，原地不動、不試掛，提交照切（必掛的也是）。它提供的服務對下游也算拿掉，這次新掛的列自己缺必要依賴、只會等的，它宣告的也不算數；一層一層推到不再變，才決定重建誰。所以拿掉一個提供者、同一次把另一個改壞，兩個都依賴（含隔一層）的列是停在等待，不會去試那個壞的而整份退回。別的主體還有一個共享的可以改綁時也不重建，切換後才重掛。選配依賴被拿掉的不算停在等待，切換後才重掛；選配依賴的版本不合，照樣重建、只是不帶它。
- **要切的選配依賴變了的列也重建**：加列、拿掉列、調順序都可能讓一列要切的依賴（第 4 節）換了一條。宣告與設定沒變的，照「跟著提供者重建」的規則：等得到必要依賴就試掛，等不到就停在等待、不擋提交；綁著它的列跟著重建，其他列不動。
- **候選與舊版並存**：變了的列與新的列建成候選 fiber，各自照平常的規則 apply；候選提供的服務先暫存，名字表仍指著舊提供者，所以跟被取代或被拿掉的舊提供者同名不衝突；同一次提交裡新加的提供者與消費者看得到彼此。例外：候選綁得到的舊提供者裡，有一個這次要收掉、而且有另一個與它同主體的候選宣告提供同名服務時，這個候選對這個名字一個提供者都看不到，等替代 ACTIVE 才解析；等的時候當成還沒有（兩個主體各有一份時，替代起來之前不會改綁沒在換的那一個）。等待只認已經掛上的候選：替代在這次新加的 group 裡、而 group 還沒 apply 時解析的候選看不到它，當成沒有提供者，等 group 裡的替代起來才綁上（組合模式的清單是平的，走不到）。選配依賴也等：這次有別的候選宣告提供它（頂替舊的，或新加的），候選就等它起來才 apply，下游的候選才不會綁到過渡的樣子。繞成一圈而切掉的不等。內核裡沒有別的事會再發生、它還是沒來（停在等待、起來了卻沒提供），才不帶它 apply；一次放行一個，先放它等的那一串裡沒有別人可放的，放行之後到切換前不再改綁。沒宣告就提供的等不到。沒有替代的，候選也不綁：必要依賴停在等待，選配依賴不帶它 apply；不在這次提交裡的 fiber 照舊綁到切換。舊 fiber 在切換之前一個狀態都不動。
- **健康才切**：每次 `run` 結束時判一次。候選有失敗或自我停用就立刻失敗；候選都穩定之後，每個候選的健康狀態都是 `Active` 才切換，否則失敗（唯一的例外見下一條）。切換才把候選的服務發佈到名字表、才開始收被取代與被拿掉的 fiber（預計會停在等待的列先卸載；它們與本來就在等待的列，等這一輪卸載都傳開才看依賴，所以不會綁上馬上要走的實體而掛失敗；依賴舊服務的 fiber 先卸載完、再收舊提供者，所以舊服務讀得到最後）、送 `Committed`。失敗則收掉候選、舊 fiber 與它們的服務都沒動、送 `CommitFailed`。
- **提供者被拿掉時停在等待**：只是缺服務的候選不擋切換：切換之後停在 Pending，內核日誌記一行、寫明缺哪個服務（`serve` 的日誌怎麼講見 [`plugin-contract.md`](plugin-contract.md)〈少掉的列講在哪裡〉），之後有列提供就自己掛上。只看提交之後的樹，不看提供者是不是這一次才拿掉，所以同一份列從空樹提交與從舊樹換過去，放行的一樣。「只是缺服務」是它切換後缺的每一個必要服務都符合下面一種：
  - 沒有別的列提供它。同一個主體宣告了 `provides`，或登記著共享給它的實體，都算提供；不看版本與政策。明確接線只認它指的那一列。
  - 提供它的每一列也都只是缺服務。從沒有人提供的服務開始一層一層往外推，推到不再變，所以必要依賴繞成一圈的推不到。

  這次沒動、停在等待的列不擋提交，也用同一條推，不因為它在等就算數；它缺的這次補上了、切換後才掛得上的，靠它的候選跟著它等。候選現在起著、但靠一列切換後會停下來的，也照這條判。
- **仍整份退回的**：必掛的列、版本不合、分不出要綁哪一個、提供者宣告了卻沒有真的提供、必要依賴繞成一圈；提供者掛失敗是候選失敗，同樣整份退回。退回的訊息不列被放行的。例外是跟著提供者重建的列：設定沒變，只要沒有掛失敗，停在等待不管原因都放行、必掛的也是，結果跟不重建一樣。
- **葉子斷線**（組合模式）：掛著的提交當場失敗（收掉候選、期望樹維持提交前的、送 `CommitFailed`），等回覆的葉子已經不在；葉子上的列照第 12 節卸掉，同一個 fiber 在新世代重新 apply（要不到重試預算時停在 FAILED，見第 13 節），新葉子的 `tree` 是一次新的提交。
- **失敗的列**：同一份設定再提交一次是重試，建一個候選頂替失敗或自我停用的那一個。重試花不花重試預算見第 13 節。
- 候選在切換之前登記的 listener 與計時器照常運作，並存期間兩邊都會被叫到。

**設計（A14、C7、C12）**：`restart`、`dispose`、`shutdown` 還沒各自成為入口，現在要重起就是再提交一次、要收掉就是提交一棵沒有那一列的樹；提交權照所有權政策、先過驗證函式，都等後面的內核卡。
<!-- 錨點 設計 無符號 同名的方法已經有，但 Kernel::dispose 收的是一個 fiber，不是期望樹的入口 -->

## 7. 事件（已合併；列 A8、C1、C2、C4；程式在 `kernel/event.rs`）
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/event.rs#Event -->

- **事件型別**是名稱、schema 雜湊與固定的派發模式（emit、serial、waterfall）。Rust 型別由 `Event` 的常數給（沒寫就是 emit 與空雜湊）；插件的 manifest 用 `events` 宣告同一把鍵。宣告了某個名稱的插件，用鍵不同的型別登記或送出回 `EventMismatch`；沒宣告的名稱不查。用錯模式回 `WrongMode`。
- listener 收到的是同一個 Rust 型別的事件，名稱一樣、型別不同的不會互相收到。
- 派發時先取一份 listener 的固定快照；派發途中新登記或收掉的不影響這一次。
- **順序**照期望樹：父在子前面，同層照列在樹上的先後；不是照列掛的（`mount`、`Cx::plugin`）排在列後面、照掛上的先後；同一個 fiber 的照登記先後。重新 apply、被提交換掉的列位置不變；提交插列或換順序，切換時才套上，切換之前候選排在同層所有現行的 fiber 後面。
- **emit 與 serial**：一個回完才呼叫下一個。每個 listener 各自接錯：一個回錯，內核記一筆 `ListenerFailed`，其他照跑，送的一方不會收到這個錯。本地 listener 全是同步呼叫，所以兩種跑起來一樣；差別要到跨行程的 listener 才看得出來（設計：emit 不等回覆、serial 逐個等，#3626）。
- **waterfall**：listener 收前一個的結果、回下一個。停在第一個沒做完的（回錯或被重入），後面的不呼叫；呼叫方拿到 `Flow::Stopped`，帶停下前的值（最後一個做完的結果；一個都沒做完就是送進去的值），內核在 `ListenerFailed` 之後記一筆 `WaterfallStopped`，帶做完幾個與那個值的文字（`WaterfallEvent::record`）。
- listener 派發途中又觸發自己（重入）時，那一次不呼叫它，記成 `ListenerFailed`。
- **訂閱選項**：`from` 是主體前綴，內核在呼叫之前比送出方的主體（發事件那個 fiber 的主體，宿主送的是空主體），不符的當作沒訂。`once` 在第一次呼叫之前註銷，回錯也算；被篩掉的不消耗。
- `internal/` 開頭的名稱只給內核用：插件不能登記、也不能送。內核自己的事件走 `drain_events`，不經事件匯流排。
- **設計（C1–C3，K9、K10）**，內核這一層還沒做（TS 匯流排那一側的葉子訂閱見第 12 節）：訂閱寫在 manifest；動態訂閱只能訂已宣告的事件；沒設 `from` 的訂閱也由內核按擁有者擋；發與聽是政策表上的能力、waterfall 另外授權並進稽核；葉子的跨行程派發（#3626）。
  <!-- 錨點 設計 無符號 manifest 訂閱與跨行程派發還沒有名字可查 -->

## 8. 時限與計時器（已合併；列 A5、A6、A11）
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/deadline.rs#Timer -->

時限只對「回還沒好」的工作有效：一次同步呼叫本身不會被打斷，插件不能在 apply、poll、listener 裡阻塞。到了時限先呼叫 `cancel`，算成逾時。計時器掛在 fiber 上，是那個 fiber 的 effect；fiber 進 Unloading 之後、開始收 effect 之前計時器照樣會響，輪到收時跟著取消。

**葉子的時限（已合併；列 A5；程式在 `kernel/leaf.rs`）**：葉子上一列的 apply 逾時（[`Limits::apply`](../../harness/native/sandbox-spawner/host/src/kernel/deadline.rs)）或收尾逾時（`Limits::dispose`），內核照上面的規則處理（apply 逾時算失敗、回滾；收尾逾時記 `DisposeFailed`，照樣卸完），另外向擁有橋的一方請求殺葉子（`LeafLink::take_kill`）；殺了之後換世代（第 12 節）。被取代（期望樹換了）不算逾時，也沒有另外的取消指令：在途的 apply 等它的回報，再發 dispose；這段等待算在收尾的時限裡，葉子一直不回報照樣請求殺葉子。數字沿用同一份 `Limits`，不另開一組。
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/leaf.rs#take_kill -->

**葉子的取消訊號與整棵樹的時限（已合併；列 A5、A7、A11）**：葉子 SDK 每次 apply 給專屬 `AbortSignal`，收掉那一列時先中止它、再跑收尾。每筆 effect 的收尾各有一個時限（`Limits::dispose`）；組合行程換樹之後，整棵樹另有一個（`Limits::tree`）：連續這麼久沒有一列往前走、還沒收斂，就輸出卡住的樹並請求殺葉子。
<!-- 錨點 已合併 harness/apps/harness/src/kernel-leaf.ts#RowScope.signal -->
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/deadline.rs#Limits.tree -->

## 9. 錯誤與 panic（已合併；列 A12）
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/fiber.rs#call_plugin -->

插件的 apply、poll、listener、計時器、收尾一律回結果，內核接住後轉成事件，不往外丟。release 建置是 `panic = "abort"`：插件 panic 等於宿主死掉，交給監督行程重起。**設計（A12）**：維持 abort，不做 `catch_unwind`；重起後由期望樹與對話紀錄重建，進行中那一輪標成中斷，記下引起崩潰的 fiber 或插件。
<!-- 錨點 設計 無符號 記下引起崩潰的 fiber，做法還沒有名字可查 -->

## 10. 設計裡新增的語意（各條標明已合併或尚未）

- **綁定圖與只增事件紀錄**（B13、B19）：綁定、接線、訂閱的變動已記進只增不改的紀錄（第 4 節）；診斷、稽核、重放、使用者看的框架圖都從它推出。還沒做的：狀態、被拒、委派、隔離、封住也進紀錄。
  <!-- 錨點 設計 無符號 這幾種紀錄還沒有名字可查 -->
- **訂閱是綁定圖上的邊**（C3）：邊與紀錄已有（第 4 節），順序與前綴篩選見第 7 節；還沒做的是 manifest 宣告訂閱、動態訂閱只能訂已宣告的事件。
  <!-- 錨點 設計 無符號 manifest 的訂閱欄位還沒有名字可查 -->
- **世代與過時回報**（A10、C19–C21；已合併，程式在 `kernel/leaf.rs`，細節在第 12 節）：葉子的回報帶世代號與序號，對不上當前期望就丟棄；葉子重起時撤除舊世代是一次原子的圖操作，之後沒有東西指向舊世代；新世代的葉子握手帶一次性憑證。還沒做的：進行中的呼叫回帶世代號的 `Unavailable`、葉子一死就由組合行程當場標中斷（[#2571](https://github.com/DemianLi/nexus-agent/issues/2571) 的 P4；今天由下一次續接的葉子補上，見 [`interrupted-turn.ts`](../../harness/packages/nexus-core/src/interrupted-turn.ts)）、依崩潰歸因隔離（A12、A16）。
  <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/leaf.rs#Report -->
  <!-- 錨點 設計 無符號 進行中的呼叫、當場標中斷與歸因隔離都還沒有名字可查 -->
- **重試預算與失敗指紋**（A13、A16；元件與內核重載已合併，程式在 `kernel/retry.rs`，細節在第 13 節）。
  <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/retry.rs#RetryBudget -->

## 11. 對照與偏離表

欄位只放出處與一句話，不貼原始碼；細節在 #3381 對應列。

| nexus（已合併或設計） | Cordis | rutis | 偏離與理由 | 列 |
| --- | --- | --- | --- | --- |
| 六個狀態，加裝載次數 | 同樣六態（`references/cordis/packages/core/src/fiber.ts:90-97`），沒有對外可見的裝載次數 | 六態，每次裝載 generation 加一 | 保留六態與 epoch，採 rutis 的裝載次數；理由是診斷與重試預算要能分「第幾次」 | A1 |
| epoch 由綁定的 uid 組成，只有綁定實體消失才重載（已合併，#3402） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/fiber.rs#compute_target --> | epoch ＝修訂號加依賴 uid，換手即重載（`references/cordis/packages/core/src/fiber.ts:395-424`） | 比對上次依賴的集合，相同就合併、不重載 | 偏離 Cordis：新實體出現不重載；採 rutis 的等值合併 | B2、B13 |
| 每次 provide 一個 uid；提供者等依賴者卸載完才收（已合併，#3402） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/service.rs#Impl.dependents --> | 同（`references/cordis/packages/core/src/reflect.ts:202-238`、`references/cordis/packages/core/src/fiber.ts:457-491`） | 提供者收掉時綁定先標成移除中，等消費者離開 | 保留；已綁定的消費者留在自己的 uid 上、舊實體 drain；同名在同主體內衝突、別的主體各有一份。反向邊用實體上的 `dependents`，名字到消費者的索引還沒做，`notify_name` 仍掃全部 fiber <!-- 錨點 設計 還在 harness/native/sandbox-spawner/host/src/kernel/fiber.rs#notify_name --> | B1、B13 |
| 不做 isolate：擁有者是列的屬性，綁定檢查主體前綴，多個提供者明確接線（已合併，#3402） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/binding.rs#may_bind --> | `isolate` 換一張服務表，靠 Proxy 查找（`references/cordis/packages/core/src/context.ts:65-69`） | 以（鍵、作用域）二元定址，isolate 回子 Ctx（`references/rutis/crates/rutis/src/ctx.rs:254-267`），實例鍵與 scope 標記 | 偏離兩邊：不切表也不標作用域；擁有者是有層級的主體路徑，提供者宣告共享的前綴，消費者與提供者擁有者相同或在前綴底下才綁；多個提供者要明確接線，跨人接線回 `Denied` 並送 `BindingDenied` | B7、B15、B16 |
| 授權是政策表加宣告式綁定參數，不帶任意檢查回呼、不做 intercept（已合併，#3407） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/grant.rs#Policy --> | `Service.check` 以消費者身分跑回呼（`references/cordis/packages/core/src/service.ts:6-37`）；`intercept` 沿父 ctx 鏈合併設定（`references/cordis/packages/core/src/context.ts:71-77`） | check 閘門與 interceptor 在 0.19.0 都移除 | 偏離 Cordis：誰能取用由宿主的政策表決定，範圍隨呼叫交給提供者 | B3、B4 |
| 子插件不繼承父的能力，委派只能縮小（已合併，#3407） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/grant.rs#check_delegation --> | `extend` 以原型派生 ctx（`references/cordis/packages/core/src/context.ts:55-63`） | 沒有原型派生 | 偏離 Cordis：子只拿父明確給的，父的綁定沒了一併失效 | B6 |
| 封住主體前綴：授權立刻過期、拒新登記、不能解開（已合併，#3407） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/grant.rs#seal --> | 只有 dispose，收掉後同一個 ctx 仍可再掛插件 | 永久關閉子樹（`references/rutis/crates/rutis/src/fiber.rs:1718-1724`） | 採 rutis，改成按主體前綴：登出或停用帳號一次撤掉那個人的列與授權 | B17 |
| `inject` 宣告改在 manifest，鍵是介面 id＋版本 | 插件帶 inject、provide 欄位，依賴是執行期字串 | 單一 trait，依賴在編譯期由型別推出 | 偏離：用 manifest codegen 讓兩種語言共用一份來源，取 rutis 的編譯期檢查，不取它的 trait | B9、B10 |
| 單一入口提交期望樹 | restart、update（可否決）、dispose | restart、update、set_config、shutdown | 偏離：收成一個入口，候選與舊版並存、健康才切換；不給 set_config | A14 |
| 葉子執行器：指令與回報帶世代號與序號，過時的丟棄（已合併） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/leaf.rs#accept --> | 沒有跨行程的執行器：fiber 與插件同在一個行程，轉換靠每個 fiber 的 promise 串接（`references/cordis/packages/core/src/fiber.ts:408-491`） | 每個 fiber 一個 driver 任務與意圖佇列，同行程（`references/rutis/crates/rutis/src/fiber.rs:250-262`、`references/rutis/crates/rutis/src/fiber.rs:1198`） | 偏離兩邊：整棵樹只有一台收斂迴圈在 Rust，葉子是另一個行程、只執行；回報走會重排、重送的橋，所以要帶號才擋得住過時的 | A10 |
| 換世代是一次原子的撤除，之後沒有東西指向舊世代（已合併） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/leaf.rs#revoke --> | 單行程，fiber 卸載即撤（無對應物） | 行程離開就撤它投影的每個槽，事件樞紐撤該工作階段的監聽者（`references/rutis/crates/rutis-bridge/src/runtime/projection.rs:300-367`、`references/rutis/crates/rutis-bridge/src/events/hub.rs:295-320`） | 採 rutis 的方向，改成一個原子操作：內核先清各列的期望與排著的指令，再把葉子擁有的 fiber 一次卸掉；同一個 fiber（編號與明確接線）在新世代重新 apply；在補新葉之前完成 | C21 |
| 新葉子的世代號與一次性憑證，握手時核對（已合併） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/leaf.rs#handshake --> | 沒有 | 協定版本與工作階段握手（`references/rutis/crates/rutis-bridge/src/session/rpc.rs:2268-2311`）；對照表沒有一次性憑證的做法 | 偏離：憑證每個世代一把、用過一次就作廢；放在橋上的 `begin` 呼叫，不放進 `hello` 框，所以不動橋的協定版本與向量檔 | C19、C20 |
| 逾時不理會就殺葉子（已合併） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/leaf.rs#take_kill --> | 沒有 token，await 之後比對 epoch，變了就丟結果、不記失敗（`references/cordis/packages/core/src/fiber.ts:433-445`） | 每次裝載新建取消 token，協作式（`references/rutis/crates/rutis/src/fiber.rs:642-646`、`references/rutis/crates/rutis/src/fiber.rs:964-970`） | 偏離：被取代不發取消指令，等回報；逾時請求殺葉子，是同行程的兩邊做不到的硬取消 | A5 |
| 子 fiber 是父的 effect | 同（`references/cordis/packages/core/src/fiber.ts:176-205`） | 帶 `Mount` 來源標記 | 採 rutis 的來源標記 | A4 |
| 計時器是 effect | 獨立 timer 套件 | 沒有 | 保留，葉子補同語意 | A6 |
| 逐個 listener 隔離，失敗記 `ListenerFailed` | emit 不接錯：一個丟錯傳回發的一方、後面的不跑 | 失敗送 error sink，不回給 emit | 採 rutis；這也是今天內核已有的行為 | A8 |
| 事件派發模式先做 emit、serial、waterfall，固定在事件型別上（已合併） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/event.rs#Mode --> | 五種，呼叫的人挑 | 可序列化的五模式 | 偏離：不留跨行程同步；事件值是行程內的 Rust 型別 | C1、C2 |
| listener 照期望樹排；`once` 與主體前綴是訂閱上的資料，不給 `prepend`（已合併） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/event.rs#SubscribeOptions --> | 照登記先後，可 `prepend`；篩選是行程內函式 | 範圍描述子 | 偏離 Cordis：順序不跟插件起來的先後走，篩選過得了行程界 | C4 |
| 訂閱寫在 manifest，是綁定圖的邊 | 監聽者是 effect | 以內部 effect 登記，附描述 | 偏離：訂閱在 manifest 是為了讓內核能在載入時接線、前綴篩選由內核強制 | C3 |
| 只增的綁定圖事件紀錄 | 只靠 logger 與事件 | 結構化診斷，依賴狀態分類，等太久發事件 | 採 rutis 並加「只增、即儲存」 | B19、C14 |
| 熱換：不就地換，換版後新對話用新版 | 三段式 HMR | dylib 從不卸載，dev 輪詢重載 | 偏離：兩邊都是就地換；nexus 要跑完才過期 | A9 |
| 每個內核一份重試預算（組合行程裡就是每條對話一份），內核重載用它，插件可經 `Cx::retry_budget` 取同一份（已合併；還沒有插件接上） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/retry.rs#RetryBudget --> | 沒有預算 | 行程監督以指數退避重起，時間窗內有次數上限（`references/rutis/crates/rutis-host/src/restart.rs:20-34`）；各處自己數 | 採 rutis 的數字（1 秒<!-- 無常數 rutis 的數字；nexus 這邊是 `RetryLimits` 預設值裡的字面值 initial_delay -->起加倍到 30 秒<!-- 無常數 rutis 的數字；nexus 這邊是 `RetryLimits` 預設值裡的字面值 delay_cap -->、5 分鐘<!-- 無常數 rutis 的數字；nexus 這邊是 `RetryLimits` 預設值裡的字面值 window --> 5 次、穩定 60 秒<!-- 無常數 rutis 的數字；nexus 這邊是 `RetryLimits` 預設值裡的字面值 healthy_after -->歸零），內核這邊集中成一份，監督行程的退避還沒改用；內核只數次數，不照退避時間延後 apply | A16 |
| 失敗記輸入指紋並計次（已合併） <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/retry.rs#record_failure --> | 失敗停到 update（`references/cordis/packages/core/src/fiber.ts:408-424`） | 依賴集合變了就自動重試（`references/rutis/crates/rutis/src/fiber.rs:822-864`） | 指紋是插件宣告、設定加依賴的提供者列與它的設定，用來辨認同一個失敗；指紋變了才自動重試還沒做，失敗的列仍不自己重來 <!-- 錨點 設計 無符號 自動重試的觸發還沒有名字可查 --> | A13 |
| 崩潰：abort 加監督行程重起，重建 | JS 例外變成 Failed | 接住 panic，fiber 進 Failed | 偏離 rutis：不做 `catch_unwind` | A12 |
| 驗證：確定性模擬為主，TLA+ 只留一小段 | 單執行緒、無形式驗證 | 多執行緒，shuttle 與 TLA+ | 偏離：nexus 內核單執行緒，模擬就夠 | A15 |

**跟出處清單對得上的條目**（`docs/ownership/provenance.json` 的 `semantic-correspondence`，清單用 nexus 側的檔與行區分，這裡寫對應的符號）：`kernel/mod.rs#State`（六態，A1）；`kernel/fiber.rs#compute_target`（epoch，B2）；`kernel/service.rs#Store.next_uid`（uid，B1）；`kernel/service.rs#Inject`（`inject`，B9）；`kernel/service.rs#Impl.dependents` 與 `kernel/fiber.rs#advance_unload`（依賴者與卸載順序，B1）。

## 12. 葉子執行器協定（已合併；列 A10、A5、C19–C21；程式在 `kernel/leaf.rs` 與 `composition/leaf_exec.rs`）
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/composition/leaf_exec.rs#LeafPort -->

葉子是帶版號的執行器：內核（Rust）擁有每一列的生命週期，對葉子下指令，葉子回報。

- **兩個號**：世代號 `era` 是葉子每重起一次加一，序號 `seq` 是內核每發一道指令配一個，所有列共用一個計數，單調遞增、不重用，換世代也不歸零。世代號跟 `FiberId` 的槽位編號是兩回事。指令是 `Apply`、`Dispose`，回報是 `Applied`、`Disposed`、`Failed`，回報帶它回應的那道指令的兩個號。
- **內核對每一列只記一個期望**：沒事、等 `seq` 的 apply 回報、已 apply（記世代）、等 `seq` 的 dispose 回報、失敗（帶葉子的訊息）。回報的世代不是現在的、序號不是這一列最後發的、種類跟期望不符、或沒有這一列，就是過時：丟棄，不改任何狀態、不寫圖紀錄、不送事件，只計 `stale_dropped`。
- **葉子上的一列是內核裡一個普通的 fiber**（`LeafRow`）：apply 發 `Apply` 並回 `Pending`，回報 `Applied` 才到 ACTIVE；它登記的收尾 effect 在卸載時發 `Dispose`，等回報才算收完。apply 還在途時被收掉（期望樹換了），先等那道 apply 的回報、再發 dispose：葉子對同一列的兩道指令不會亂序到。依賴順序（apply 要等依賴 ACTIVE、dispose 要等依賴者先走）完全由內核既有的規則排，葉子不看跨列的順序。
- **換世代是 `LeafLink::revoke`，一個操作**：世代加一、作廢排著還沒取走的指令、清掉各列的期望、發新的一次性憑證，再呼叫 `Kernel::revoke` 把葉子擁有的 fiber 一次卸掉。卸載時它們的 effect 看到的是「沒事可收」，不會對死掉的葉子發指令；它們提供的實體隨之移除，綁著它們的消費者各記一筆 `Unbound` 並重新解析，圖紀錄照常、重放得到的圖仍等於當下的圖。卸完之後同一個 fiber（編號與明確接線都留著）照原來的設定在新世代重新 apply。新葉子握手之前，新世代的指令排著、不送。
- **一次性憑證**：每個世代一把，向作業系統要隨機位元組。葉子握手時要原樣帶回世代號與憑證；世代不是現在的、憑證不對、或已經用過，都不收（`WrongEra`、`BadCredential`）。
- **在橋上**（`composition/leaf_exec.rs`）：`begin{era, credential}`（組合行程呼叫，葉子原樣回）、`apply`／`dispose{row, era, seq}`（組合行程呼叫，結果 `null` 只代表收到，回錯算這道指令失敗）、`report{row, era, seq, outcome, message?}`（葉子呼叫）。世代與憑證放在 `begin`，不放進 `hello` 框，所以不升橋的協定版本、不動 `pair-vectors.json`。橋斷線是 `LeafLost`，擁有者接著呼叫 `revoke`。
- **葉子列提供的服務**（已合併；#3463）：列在 manifest 宣告 `provides: [{name, version}]`（`Spec.provides`）。葉子回報 `applied` 的那一刻內核才替這一列提供（`Cx::provide_leaf`），之後照第 4 節的規則：同名、同主體重複提供當場拒（`AlreadyProvided`），提供者等消費者卸載完才收。服務表裡的值只記提供者是葉子的哪一列，物件留在葉子。消費者綁到葉子列提供的服務時，那一列的 `apply` 另帶 `bindings: {服務名: 提供者那一列}`，取自內核 committed 的綁定，葉子照它取物件、不自己挑。
  <!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/leaf.rs#provide_leaf -->
- **葉子那一側**（`apps/harness/src/kernel-leaf.ts`）：`apply` 的回傳要剛好是 `provides` 宣告的那幾個物件，少了、多了、不是物件，那一列報 `failed`。別列拿到的 handle 直接呼叫提供者的物件，每次讀屬性與呼叫之前先看提供者那一列收掉沒有，收掉了拋含 `Expired` 的錯。只做到同一個葉子裡；跨葉子、跨行程的服務呼叫還沒有。撤銷只包一層：讀到的非函式屬性值與方法回傳的物件都不再包。葉子把每個提供的服務都交進樹（`LeafTree.adoptKernelService`），時間在報 `applied` 之前，也就是內核接受這筆提供之前，所以會被內核以 `AlreadyProvided` 拒掉的那一列，卸載之前也在樹上。宿主取的服務名照 `assignServices` 讀，同名取先交進來的那一筆；`systemPrompt` 只交快照；其他名字折進每條 thread 的 `registry.services`。列卸載就撤掉；已經組好的 thread 手上的物件不收回。
- **葉子列的事件訂閱**（已合併；#3467）：v2 manifest 宣告 `subscribes: [事件名]` 的列多拿一個 `events` handle（不寫進 `consumes`，內核看不到這個欄位），`events.on` 只收宣告過的名字，其他拋含 `Denied` 的錯。監聽者掛進對話行程每條 thread 的 TS 事件匯流排（`packages/nexus-core/src/events.ts`），派發方式照那個事件的宣告；不經內核的事件匯流排，跨行程的派發還沒有。撤不撤看清單，兩種模式同一套（`apps/harness/src/row-subscriptions.ts`）：
  <!-- 錨點 已合併 harness/apps/harness/src/row-subscriptions.ts#RowSubscriptions -->
  - 那一列還啟用、只是換了設定（含新設定驗不過）、依賴換了而重掛，或寫了 `id` 的列模組這一次載不進來：開著的與組裝到一半的 thread 沿用舊列的監聽，直到那條 thread 收掉；之後組的 thread 用新列的。
  - 清單停用、拿掉那一列，或同一個列 id 換了模組：**已經組好的 thread 上也撤掉**，換設定留下的舊監聽一起撤（跟上一條提供的服務不同）。再啟用只有之後組的 thread 有。
  - 插件自己叫 `events.on` 回傳的函式退訂：每條 thread 上的那一筆都撤。`signal` 中止之後才叫的算列卸載，不撤開著的。
  - 組合模式下，留下的舊監聽可能拿到過期的 handle：它叫的服務那一列換設定、停用、拿掉或載不進來，或它叫的方法回傳函式而自己這一列已經收掉。這時它拋的錯不影響那條 thread：只從那條 thread 撤掉這一筆、記一行日誌，事件照沒有它的樣子走完，工具照常。帶 `next()` 的事件不重跑 `next()`。錯是從 `next()` 裡面出來的（例如舊工具自己拿到 `Expired`）照樣拋出、監聽留著；監聽拋別的錯也照舊（`apps/harness/src/expired-handle.ts`）。交回串流的事件（`llm/stream`）只管交回串流之前：串流交出去之後才過期，錯照原樣拋出；出廠的授權名單上沒有插件訂它。`single` 的服務不會過期。
  - single 模式的 v2 列由轉接層（`v2-adapter.ts`）照 `subscribes` 給 `events`。
- **攔截事件另外授權**（#3554）：派發方式是 waterfall 的事件（監聽者帶 `next()`，可以擋下或改寫），除了 `subscribes` 宣告之外，那一列的模組要在 `apps/harness/src/event-intercept-grants.ts` 的名單上；不在名單上的，single 與組合模式都在 `events.on` 拋含 `Denied` 的錯、那一列掛不起來。出廠名單只有 `@nexus/plugin-workspace-changes`。稽核還沒有（#2572）。
- **逾時**：見第 8 節。apply 逾時、收尾逾時都是請求殺葉子，不是請求換世代；殺了、橋斷了，才由擁有者換世代。

**驗證**：沿用 A10 原型（已移除，最後一版在 `52785d5bf` 的 `docs/design/a10-prototype/`）的亂數產生器與那幾種故障注入（隨機的期望變動、殺葉子、重起、指令與回報延遲重排、回報重送），換成真的內核與兩種傳輸（記憶體佇列、真的橋）；I1、I2 每一步查，I3、I4 在葉子處理指令時查，I5 在靜止之後查：I1 沒有 Active 的列指向舊世代；I2 葉子活著時每個 Active 的列都在葉子上；I3 葉子 apply 時依賴已在；I4 葉子 dispose 時沒有依賴者還在；I5 靜止之後收斂到期望（失敗的列扣掉）。三個突變（不丟過時回報、撤除不原子、依賴順序不由內核排）各自讓其中一條紅。測試在 `tests/kernel_leaf.rs` 與 `tests/leaf_bridge.rs`。

**還沒做**：進行中的呼叫回帶世代號的 `Unavailable`；葉子一死就由組合行程當場標中斷（[#2571](https://github.com/DemianLi/nexus-agent/issues/2571) 的 P4；今天由下一次續接的葉子補上，見 [`interrupted-turn.ts`](../../harness/packages/nexus-core/src/interrupted-turn.ts)）；同一個 fiber 連續崩潰的歸因與隔離（A12、A16）。
<!-- 錨點 設計 無符號 進行中的呼叫、當場標中斷與歸因隔離都還沒有名字可查 -->

## 13. 重試預算與失敗指紋（已合併；列 A13、A16；程式在 `kernel/retry.rs`）
<!-- 錨點 已合併 harness/native/sandbox-spawner/host/src/kernel/retry.rs#pay_or_give_up -->

- **每個內核一份**：預算是 `Kernel` 的欄位。組合行程一條對話一個內核（帶 `--tree` 才有），那一份就是按對話算；宿主的內核全機共用，它那一份不分對話。`Kernel::retry_budget` 與 `Cx::retry_budget` 拿到的是同一份，`Kernel::set_retry_budget` 換掉它。
- **數字**（`RetryLimits`）：任一 5 分鐘<!-- 無常數 `RetryLimits` 預設值裡的字面值 window -->內最多給 5 次；回傳的等待從 1 秒<!-- 無常數 `RetryLimits` 預設值裡的字面值 initial_delay -->起每次加倍、最多 30 秒<!-- 無常數 `RetryLimits` 預設值裡的字面值 delay_cap -->，要重試的東西上次跑滿 60 秒<!-- 無常數 `RetryLimits` 預設值裡的字面值 healthy_after -->就從頭算。
- **內核花預算的地方**：葉子重起（`Kernel::revoke`）這次呼叫裡有列要重新 apply 就花一次，不看列數（封住的列不會重新 apply，不算在內）；apply 一份欠帳的輸入（這個指紋失敗過，或葉子重起要不到預算時被停下，之後還沒成功過）每個 fiber 花一次，它之後因葉子重起或依賴換手再 apply 同一份不再為這件事花。輸入沒欠帳的 apply 不花。
- **用完時**：那一列不 apply，停在 FAILED，送一筆 `RetryExhausted`；提交裡有這樣的候選就整次失敗。葉子重起要不到預算時，這批列卸掉之後都停在 FAILED。時間窗裡最舊的那次過期之後，下一次提交或重掛才重試得了。
- **內核不延後 apply**：`RetryBudget::request` 回的等待由真正重起東西的一方照著等；內核不看它。
- **指紋**：插件的宣告（名稱、`inject`、必掛、`events`、`provides`）、設定，加上每個綁到的依賴的服務名、提供者是哪一列與那一列的設定（不是實體 uid，所以同一份設定重起之後指紋不變；換了設定就是另一個指紋，所以這一列自己或直接提供者每換一份沒試過的壞設定都不被預算擋；隔一層的提供者換設定不影響指紋，所以隔一層的改壞過、而且那一次整份退回時，改回原本那一份不花預算；換成另一份好的，或改壞的那一次切換了（例如先拿掉再加回壞的）再改回，每個掛失敗過的列各花一次，超過時間窗的上限就整份退回；缺著的選配依賴不在裡面）。比的是 fiber 上的設定 JSON 值整份相等；指紋裡的設定不進日誌，事件只帶指紋的編號。程式版本不在裡面，`Spec` 沒有版本欄，它的 `build` 也不比。每次 apply 失敗送一筆 `FailureRecorded`，帶指紋的編號與這一列用這個指紋累計失敗幾次。列的身分是主體加上從根到它的列名，同一層同名又同主體的列共用紀錄。紀錄只在記憶體，組合行程重起就清空。
- **還沒做**：依崩潰歸因只隔離出錯的那一列（今天葉子重起要不到預算就停掉整批）；確定性與暫時性錯誤的分類；指紋變了自動重試；MCP 重連接上預算（#3029；MCP 連線在宿主，要按對話算得另外開，不能直接拿宿主內核那一份）；組合行程與葉子行程的重起退避仍在監督行程，沒有改用這一份；看隔離與手動重設預算的權限。
  <!-- 錨點 設計 無符號 列的幾件事都還沒有名字可查 -->

測試在 `tests/kernel_retry.rs`；指紋帶提供者設定的在 `tests/kernel_commit_replacement.rs`。

## 14. 不變量

確定性模擬用同一套編號，測試的失敗訊息也帶它。測試都在 `harness/native/sandbox-spawner/host/tests/`，每次 `cargo test -p nexus-host --features test-hooks` 都跑。I1 到 I5 是葉子協定（第 12 節），I6、I7 是授權（第 4 節）。I1 到 I5 就是設計文件 [`plugin-contract-and-kernel.md`](../design/plugin-contract-and-kernel.md)第 16 節〈不變量〉的五條；同一份文件裡 Cordis 能力那張表的 I 編號是另一回事。

| 編號 | 不變量 | 測試 | 證明會紅的突變 |
| --- | --- | --- | --- |
| I1 | 沒有 Active 的列指向舊世代 | `kernel_leaf.rs` 的 `the_kernel_orders_dependencies_and_the_run_converges`，真的橋上是 `leaf_bridge.rs` 的 `the_bridge_carries_the_protocol_and_the_invariants_hold` | 不丟過時回報、撤除不原子 |
| I2 | 葉子活著時，每個 Active 的列都在葉子上 | 同上 | 沒有單獨的 |
| I3 | 葉子 apply 時，依賴已在葉子上 | 同上 | 依賴順序不由內核排 |
| I4 | 葉子 dispose 時，沒有依賴者還在葉子上 | 同上 | 同 I3 |
| I5 | 靜止之後收斂到期望，失敗的列扣掉 | 同上 | 沒有單獨的 |
| I6 | 委派只縮小：子的方法、路徑、配額不超過上一層當下的，上一層沒有授權子就沒有，失效的委派不會自己復活 | `kernel_permission_sim.rs` 的 `delegations_never_widen_while_the_tree_changes` | 委派不比範圍 |
| I7 | 封住後不放寬：前綴底下的列與指向它們的授權不再可用，沒封到的不受影響 | `kernel_permission_sim.rs` 的 `nothing_under_a_sealed_prefix_becomes_usable_again` | 沒有單獨的 |
