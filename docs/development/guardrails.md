# Rust 核心底座的護欄

範圍：`harness/native/sandbox-spawner/host/src/` 的 `kernel/`、`composition/`、`session_log/`。
模型與檢查：[`tools/standard-check/`](../../tools/standard-check/README.md)。模型是 `model/nexus-core.toml`，本文的失效模式、護欄與要求都對應到它。
由來：[PR #4335](https://github.com/DemianLi/nexus-agent/pull/4335) 裡的審視紀錄。

本文件和 [`standards.md`](standards.md) 互補：

- **本文件管「需要哪些護欄」。**
- **`standards.md` 管「護欄怎麼寫才可信」。**

兩份互相稽核：本文件的每一條護欄，實作時必須通過 `standards.md` 的要求；`standards.md` 的每一條規則，在模型的 `[[clause]]` 都有去向：對到護欄、對到第四節的要求、撤回，或不在範圍內。

## 一、目的

這份規範要防的是兩種失誤造成**不可撤銷**的後果：

1. 沒搞清楚就做出錯誤的設計；
2. 護欄本身的實作有問題。

三條公理：

1. **承諾成立**：寫下來的行為，在所有允許的輸入與執行順序下都成立。
2. **失效看得到**：出錯時明確報出，不假裝成功。
3. **不可撤銷的後果在發生之前被擋下。**

排序時依序看三件事：

1. 防止的失誤能不能撤銷；
2. 歷史上發生的頻率；
3. 成本。

## 二、怎麼分類

每一條護欄標明兩件事：它擋的失誤從哪裡來，以及後果能不能撤銷。

| 失誤從哪裡來 | 意思 |
| --- | --- |
| 設計 | 理解錯了，或少考慮了某種情況 |
| 實作 | 設計正確，但程式碼沒做到 |
| 護欄 | 檢查本身有缺陷，放過了錯誤，或沒有執行 |
| 環境 | 依賴、平台、工具鏈改變，讓原本成立的東西不再成立 |

**後果不可撤銷的失效模式**，額外要求兩件事：

1. 至少兩條**視角不同**的**已建**護欄。一條護欄的盲點，由另一個視角補上。
2. 每一條這樣的護欄都有**每次在 CI 中重跑**的壞樣本。只在加入時證明一次會紅，擋不住護欄後來被改壞。

**後果可以撤銷的失效模式**：一條護欄就夠，在 PR 中證明會紅一次即可。

## 三、失效模式與護欄

「已建」的護欄在倉庫中而且會在 CI 中執行；「計畫」的護欄有 issue 與期限（見第七節），編號與現在的檔案位置寫在模型裡。

### 設計

| 失效模式 | 可撤銷 | 護欄 | 狀態 |
| --- | --- | --- | --- |
| FM-D1 文件描述與程式碼不符，agent 照錯誤的描述做設計 | 是 | 文件的位置決定種類：現況、設計、決策與紀錄分開放，由 `check_docs_layout.py` 檢查 | 已建 |
| | | 內核語意文件的「已合併」「設計」標記指向程式符號，由 `check_doc_anchors.py` 檢查 | 已建 |
| | | 內核語意文件與 `sandbox-spawner` 的 README 指到自己的程式寫符號、不寫行號，帶單位的數字標出處並跟常數比，由 `check_doc_facts.py` 檢查 | 已建 |
| FM-D2 引用的參考實作錯誤或過時 | 是 | 引用 Cordis、rutis 的檔案與行號要在固定的版本裡存在，索引與文件寫的版本要一致，由 `check_reference_citations.py` 檢查；那幾行撐不撐得起說法，仍靠審查 | 已建 |
| FM-D3 實作偏離決策，卻沒有登記 | 是 | 沒有自動檢查，靠審查：第四節的 `REQ-deviation-inline` | 沒有護欄 |

FM-D3 不做檢查：工具只看得到已經寫下來的偏離，看不到漏寫的，而漏寫正是要防的。重要的決策要守住，就替那一條寫測試，像內核的不變量 I1 到 I7（[`kernel-semantics.md`](../internals/kernel-semantics.md) 第 14 節）。

### 實作

| 失效模式 | 可撤銷 | 護欄 | 狀態 |
| --- | --- | --- | --- |
| FM-I1 leaf 在副作用中途被殺，續接後重做不可冪等的副作用 | 否 | TS 續接時補「結果不明」，要模型先確認外部狀態 | 已建 |
| | | 葉子在寫檔途中被殺：續接後日誌標結果不明與中斷、不重做，由事前驗屍測試守 | 已建 |
| | | 工具宣告可否重播；不可重播的在結果不明時由 Rust 擋下重試、改問使用者 | 計畫 |
| FM-I2 兩個寫入者同時寫同一份 session log | 否 | `session.lock` 上的寫租約與測試 | 已建 |
| | | Rust 與 TS 寫入者的互斥測試，兩個方向都有 | 已建 |
| FM-I3 session log 格式改變，舊日誌讀不回來 | 否 | `session-log-vectors.json`：Rust 與 TS 判定逐位元組相同 | 已建 |
| | | 格式升版的程式檢查（缺邊就拋、`readerBranch` 規則、升版紀錄、Rust 規格檔同步） | 已建 |
| FM-I4 兩套核准判斷不一致 | 否 | `approval-vectors.json`：Rust 與 TS 讀同一份 | 已建 |
| | | 出貨的 `serve` 沒有 `single` 模式，原始碼目錄先編原生執行檔再起。只解決 `serve` 這一側：命令列工具與測試仍用另一套核准實作 | 已建 |
| FM-I5 權限邊界放錯 | 否 | `kernel_grant.rs` 等內核測試 | 已建 |
| | | 窮舉小範圍的政策表，內核的答案跟測試自己寫的判斷比 | 已建 |
| | | 確定性模擬加上不變量 I6（委派只縮小）、I7（封住後不放寬） | 已建 |
| FM-I6 內核狀態機、卸載順序或葉子協定錯 | 是 | 確定性模擬與不變量 I1–I5 | 已建 |
| | | `pair-vectors.json` | 已建 |
| FM-I7 `unsafe` 的安全前提被後來的改動破壞 | 否 | `nexus-host` 的 `src/` 裡，`sys` 以外的模組與兩個執行檔寫 `forbid(unsafe_code)`、`lib.rs` 寫 `deny`，系統呼叫用標準函式庫與 `rustix`，換不掉的集中到 `sys` 模組；`test_rust_forbid_unsafe.py` 每次加壞樣本給編譯器擋 | 已建 |
| | | clippy `undocumented_unsafe_blocks`；`test_rust_lints.py` 擋關掉它 | 已建 |
| FM-I8 `tool/call` 還沒落盤，工具就開始執行 | 否 | 工具等 `tool/call` 寫進磁碟才執行，測試在寫盤前殺掉組合行程 | 已建 |
| FM-I9 對話結束後留下行程、檔案描述符或 socket 檔 | 是 | 結束後的殘留檢查 | 已建 |

FM-I8 的第二個視角是「組合行程寫進磁碟後才放行」，讓「沒有紀錄的執行」在結構上不可能。MCP 工具這條路已經有：組合行程確認 `tool/call` 落盤才把呼叫轉給宿主（[落盤才轉送](../internals/mcp-host.md#落盤才轉送)）。內建與外掛工具由 Node 執行，要等 agent loop 搬進 Rust（#2573）才設計執行許可。只蓋到一部分工具，所以不在模型中；`standard-check` 的 `views` 把 FM-I8 列為只有一個視角。

### 護欄

| 失效模式 | 可撤銷 | 護欄 | 狀態 |
| --- | --- | --- | --- |
| FM-G1 護欄沒有在規範說的時機執行 | 是 | 輕模式也檢查改動的套件有沒有測試檔，由 `plan_ci.py light` 檢查 | 已建 |
| | | 每條已建護欄宣稱的時機，跟 `plan_ci.py` 與 `ci.yml` 算出來的一致 | 已建 |
| FM-G2 擋不可撤銷後果的護欄被改壞、拿掉或跳過 | 否 | `standard-check`：已建的護欄檔案要在、壞樣本檢查與 ratchet | 已建 |
| | | Rust 設定檔的必備規則還在，而且每條旁邊有理由，由 `check_rust_config_reasons.py` 與它的測試檢查 | 已建 |
| FM-G3 期望值取自被測物 | 是 | `standard-check` 的 `oracle` 檢查 | 已建 |

每條已建護欄什麼時候跑，手寫在 [`ci-triggers.toml`](../../tools/standard-check/model/ci-triggers.toml)，由 `test_guardrail_triggers.py` 跟 CI 比。跑測試的那幾個步驟另外跟 [`guardrail_steps.yml`](../../.github/scripts/fixtures/guardrail_steps.yml) 逐字比，改 CI 時一起改。功能 PR 不一定跑到兩側：

- **只改 `session-log-vectors.json` 或 `pair-vectors.json` 的功能 PR，只跑 Rust 那一側。** TS 那一側（`session-log-vectors.test.ts`、`pair-protocol.test.ts`）等完整一輪。只改 `session-log-spec.json` 時，核對它的 `session-log-spec.test.ts` 也一樣。
- **只改續接補結的 TS（像 `interrupted-turn.ts`）的功能 PR，不跑葉子被殺的事前驗屍測試。** `per-thread.integration.interrupted-write.test.ts` 在編 Rust 的那個 job 裡，等完整一輪。
- **只改 `approval-vectors.json` 的功能 PR，兩側都跑。** `kernel-leaf.integration.approval.test.ts` 拿每一筆向量比兩邊的判斷；只有 `gate-rules.test.ts` 等完整一輪。
- **`check_crate_age.py` 只在 PR 上跑。** 它查這張 PR 新帶進的版本，完整一輪只跑它自己的測試。

### 環境

| 失效模式 | 可撤銷 | 護欄 | 狀態 |
| --- | --- | --- | --- |
| FM-E1 Rust 依賴引入漏洞或惡意程式碼 | 否 | cargo-deny：授權、來源、禁用的 crate 擋 PR；已知漏洞每天掃、發版打包前掃，不擋 PR | 已建 |
| | | PR 新帶進的 crate 發布未滿 `minimumReleaseAge` 就紅，由 `check_crate_age.py` 檢查 | 已建 |
| | | 依賴沒有用 `=` 精確鎖版本就紅 | 已建 |
| FM-E2 開發與 PR 上測的環境和出貨的不同 | 否 | 出貨的 `serve` 沒有 `single` 模式，原始碼目錄先編原生執行檔再起（測試行程裡仍起單一 server） | 已建 |
| | | PR 上的瀏覽器 e2e 跑 `per-thread` 加組合行程；開始前先看跑起來的行程，不是就紅 | 已建 |
| | | 該跑的瀏覽器 e2e 沒跑、紅了或被取消，`gate` 都不會綠，由 `test_ci_workflow.py` 的真值表檢查 | 已建 |

## 四、對護欄的要求

流程規則不是護欄，它規定護欄必須怎麼寫。每一條護欄都要滿足下表。

| 要求 | 出處 | 由誰執行 |
| --- | --- | --- |
| 期望值不取自被測物 | `standards.md`〈測試〉 | `standard-check` 的 `oracle` 檢查；審查 |
| 護欄要證明會紅；擋不可撤銷後果的，壞樣本每次重跑 | `standards.md`〈測試〉、本文件第二節 | `standard-check` 的 `canary` 檢查；其餘在 PR 中證明 |
| 不可撤銷的失效模式有兩個視角 | 本文件第二節 | `standard-check` 的 `views` 檢查 |
| 不設覆蓋率門檻 | `standards.md`〈測試〉 | 審查 |
| 契約的每個擴充點都有測試 | `standards.md`〈測試〉 | 審查 |
| 修 bug 先寫重現的測試 | `standards.md`〈測試〉 | 審查 |
| 判定表：每個決定、分支各一列，各有擋下與放行的測試 | `standards.md`〈測試〉 | 審查；審查者是沒看過實作的另一個 agent |
| 斷言分得出「擋下」與「沒發生」 | `standards.md`〈測試〉 | 審查 |
| 錯誤路徑斷言錯誤的種類 | `standards.md`〈測試〉 | 審查 |
| 註解只寫 HEAD 的現況 | `standards.md`〈註解〉 | 審查 |
| 測試確定：不用固定的 sleep，用固定種子或可控的時鐘；失敗時印出種子並能重播 | 本文件 | 審查 |
| 不自動重試失敗的測試；時好時壞就是缺陷 | 本文件 | 審查；CI 設定中沒有重試 |
| 技術實現對照 dsh | [`contributing.md`](contributing.md)〈技術實現標準〉 | 審查 |
| 文件照種類寫：現況文件只寫現況，決策寫 ADR | `contributing.md`〈文件放哪裡〉、〈ADR〉 | `check_docs_layout.py` 看位置與格式；內容由審查 |
| `REQ-deviation-inline`：PR 的實作跟 `docs/design/` 的決策不同時，同一張 PR 在那條決策後面寫「**偏離**：差在哪、為什麼」，不改原本的決策文字 | 本文件 | 審查 |

`standards.md` 中不屬於 Rust 核心的條文（祕密與環境變數、home 狀態檔、跨套件型別收緊），在模型中標為範圍外，規則照 `standards.md`。

## 五、事實只寫一處

同一個事實寫在兩個地方，遲早會有一處過時。依序做三件事：

1. **同一事實只寫一處**：「是什麼」寫在程式旁邊（常數、模組註解），文件只寫「為什麼」並連結。
2. **用符號取代行號**：引用程式時寫函式、型別或常數的名稱，不寫行號。
3. **狀態由程式碼決定**：「已合併」「設計」這類標記指向程式符號。`docs/internals/kernel-semantics.md` 由 `check_doc_anchors.py` 檢查，指到的符號不見了就紅。

第 1、2 件在 `docs/internals/kernel-semantics.md` 與 `harness/native/sandbox-spawner/README.md` 由 [`check_doc_facts.py`](../../.github/scripts/check_doc_facts.py) 檢查：用行號指到自己的程式、帶大小或時間單位的數字沒標出處（認得的單位與寫法見檔頭）、標的常數算出來跟文件不同，都會紅。標記怎麼寫也見檔頭。純文字描述的行為寫錯，它看不到，靠審查。

描述「未來狀態」的文件修改，和實作它的程式碼放在同一個 PR，不能提早。

## 六、形式化檢查

`standard-check` 檢查十件事：模型本身、已建護欄的檔案、覆蓋、視角、條文去向、互斥、壞樣本、期望值來源、計畫、無矛盾。它在 `ci.yml` 的 `plan` 裡跑，不另起 job：

- **PR**：改到本文、模型、工具、[action](../../.github/actions/standard-check/action.yml) 或釘住的 Rust 版本時跑。改到、刪掉或改名模型引用的檔時也跑，所以拿掉護欄的那張 PR 自己會紅。
- **全跑**：除了下一項，一律跑，包括排隊合併的完整一輪。
- **目標是 `main` 的 PR**：不跑，已建的護欄也不判。同樣的內容進 `develop` 之前已經檢查過，所以沒有護欄擋得住發版。

紅了 `plan` 就不成功，`gate` 跟著紅。會紅的有：比 ratchet 退步、新建好的護欄沒記進 ratchet、模型寫錯，以及工具自己的格式、clippy 或測試沒過。

- **計數用 ratchet**（`tools/standard-check/ratchet.toml`）：記兩件事，已建護欄的編號只准增加，每項檢查的發現數只准下降。現在已經紅的項目不擋。要讓已建的護欄退回或調高計數，只能手改這個檔，會出現在 diff 裡，由審查把關。
- **矛盾用 SAT 求解器**：文件與程式碼各自斷言的事寫成規則，不能同時成立時，列出最小的衝突組合。
- **它本身也有壞樣本**：`canaries/` 中每一個檔案，都必須讓它對應的那一項檢查變紅；對照組與過期的樣本例外，說明在工具的 README。

## 七、計畫中的護欄與期限

**計畫中的護欄不擋合併，也不擋發版。** 期限只說先做哪些：

- **「發布前」是優先順序。** 擋不可撤銷後果的計畫護欄一律寫這個，意思是比其他的先做。發版流程不檢查它。
- **其餘寫日期。** 過期時 `standard-check` 列出來，並寫進那一輪 CI 的摘要，結束碼不變。
- **每一條計畫護欄都有 issue**，模型中的 `issue` 指向它。

代價是拖著也不會有人被迫處理，要靠看摘要的人去推。

## 八、範圍外

以下屬於 rutis 的範圍，不在本底座內。範圍擴大到這裡時，要回頭看 rutis 的對應條文：

- 多種語言的執行時（rutis Q6.8）；
- 跨機器節點（Q6.13）；
- dylib（Q6.12）；
- 多種發布管道（Q6.15）；
- 跨版本的線協定相遇（Q9.3.2(4)）。

沙箱（`nexus-sandbox-spawner`、Landlock、seccomp）有自己的安全邊界與方法，不在本規範內。

## 九、從 rutis 學到的教訓

rutis 的質量規範是一個專業團隊的作品，它內部也有矛盾。每一個矛盾，都對應本規範採用的一條原則。

| rutis 的問題 | 本規範的原則 |
| --- | --- |
| Q4.4 要求 P0 在合併前覆蓋所有平台，Q12.2 要求與作業系統無關的只在 Linux 跑。兩條都對，但放在一起不能同時成立 | 規則寫成模型，由求解器檢查能不能同時成立 |
| Q13.1 要求發布前等每日驗證，發布流程卻說不必等 | 同一件事只寫一處 |
| Q13.1(3) 引用了 Q9.4.4 已經刪除的條文 | 用符號引用，由檢查程式驗證 |
| 規範規定每條條文都要有狀態列，但約 60 條沒有 | 規範本身寫成模型，進 `gate` |
| 14 個維度中，有 6 個從來沒被用來標記風險 | 用「失誤從哪裡來 × 能否撤銷」分類 |
| 同一條原則（例如「不留殘餘」）寫了 7 次以上 | 互斥檢查：目標相同的護欄必須合併或登記為刻意重疊 |

## 十、與 rutis 14 個維度的交叉檢查

用來確認沒有漏掉的格子。

| rutis 維度 | 本規範 |
| --- | --- |
| Q2.1 正確性 | FM-I5、FM-I6 |
| Q2.2 故障行為 | FM-I1、FM-I8 |
| Q2.3 故障隔離 | FM-I6（內核模擬） |
| Q2.4 資源完整性 | FM-I6、FM-I9 |
| Q2.5 資料完整性 | FM-I2、FM-I3、FM-I8 |
| Q2.6 相容性 | FM-E2；平台矩陣不在範圍內 |
| Q2.7 演進穩定性 | FM-I3、`pair-vectors.json` |
| Q2.8 安全 | FM-I4、FM-I5、FM-I7、FM-E1 |
| Q2.9 效能與規模 | 不在本規範：後果可以撤銷，由效能量測另行處理 |
| Q2.10 可診斷性 | 第四節「錯誤路徑斷言錯誤的種類」 |
| Q2.11 開發者體驗 | FM-E2 |
| Q2.12 可安裝與可部署 | 不在範圍內 |
| Q2.13 文件一致性 | FM-D1、FM-D2、FM-D3 |
| Q2.14 發布完整性 | 不在本規範；打包與 sha256 在 `release.yml` |

## 十一、改這份規範

1. 先改模型 `tools/standard-check/model/nexus-core.toml`，再改本文，兩者在同一個 PR。
2. 在 `tools/standard-check/` 跑 `cargo run --locked -- --ratchet ratchet.toml model/nexus-core.toml`。計數下降或護欄建好時加上 `--write-ratchet`。
3. 新增的檢查要在 `canaries/` 加壞樣本，證明它會紅。
4. 護欄的檔案搬家或改名時，同一個 PR 改模型的 `at` 與 `canary`。
5. 計畫護欄建好之後，把 `status` 改成 `已建`，`at` 與 `canary` 填上實際的檔案，刪掉 `issue` 與 `due`，在 `ci-triggers.toml` 寫它的時機，再用 `--write-ratchet` 記進 ratchet。
