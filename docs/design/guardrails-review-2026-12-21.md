# 護欄審視紀錄：nexus-agent 的 Rust 核心底座

> **snapshot@69e3870e（2026-12-21）**：這份是審視當時的紀錄，內文不跟著程式碼更新。現況以 [guardrails.md](../guardrails.md) 與 `tools/standard-check/model/nexus-core.toml` 為準。

狀態：已定案（第 1–5 輪）。日期：2026-12-20 至 2026-12-21。
依據：DemianLi/nexus-agent `develop` `69e3870e`（第一次盤點在 `904e14b8`；中間 13 個提交沒有改到第 1 輪的 6 項）；arcships/rutis `44112611`；cordiverse/cordis `6d88f16`。
形式化檢查：`tools/standard-check`。下文提到的「基準報告」「套用決定之後的報告」是審視期間的中間輸出，最後合併成一份模型，用 `status` 區分已建與計畫。

所有決定都由人做，本紀錄只記錄證據、選項與結果。

---

## 一、目的與公理

**目的**：從 rutis 學習專業團隊的護欄設計，用在 nexus-agent 的 Rust 核心底座。要防的是兩種失誤造成不可逆的後果：

1. 沒搞清楚就做出錯誤的設計；
2. 護欄本身的實作有問題。

**公理**：承諾成立；失效看得到；不可逆的後果在發生之前被擋下。

**排序（二八定律）**：

1. 先看防止的失誤能不能撤銷；
2. 再看歷史上發生的頻率；
3. 最後看成本。

每個結論都要標明證據強度。

---

## 二、方法論的決定

| 編號 | 決定 |
| --- | --- |
| M1 | 產物是給 nexus-agent 用的精簡版護欄，不是給 rutis 上游的修改建議 |
| M2 | 公理以「承諾」為中心；用失效模式和利害關係人兩種角度交叉檢查 |
| M3 | **重複** = 本應互斥的類別處理同一個目標，處理方式是合併。**矛盾** = 目標相同、手段互相衝突。不遺漏的證明是對解法做形式化驗證 |
| M4 | 價值依據：歷史證據加上風險判斷，再除以成本。結論標明證據強度 |
| M5 | rutis 的審視範圍：Q2、Q5、Q6 加上流程規範（Q7、Q8、Q9、Q11、Q12、Q13）；CI 只當證據 |
| M6 | 允許刪除，但要附上不遺漏的證明。找到的缺口另外列成清單 |
| M7 | 找出矛盾與過時資訊時，用跳脫的思維與懷疑的態度提出解法，再和人討論、決定 |
| M8 | 矛盾的處理方式：回到規則最初的環境，從根本重新推導 |
| M9 | 形式化工具必須是 Rust |
| M10 | 範圍是 nexus-agent 的 Rust 核心底座 |
| M11 | 開發者只有一個人，加上 agent |
| M12 | 要防的是兩種失誤造成的不可逆行為：沒搞清楚就做出錯誤的設計，以及護欄的實作有問題 |
| M13 | 跳脫思維用三種角度：逐條刪除、事前驗屍、對手視角 |
| M14 | 每輪最多 6 項，依不可逆的程度排序。每項依序寫出證據、懷疑、2–3 個解法（至少一個不按常規）、建議，由人決定 |
| M15 | 交付物：本紀錄、精簡版規範、模型與檢查程式。語言用繁體中文，寫法依 STE100 的規則 |
| M16 | 矛盾的五步程序：①追溯來源 ②還原根本目標 ③檢查當初的環境是否還成立 ④從根目標重新推導 ⑤形式化驗證 |
| M17 | 精簡版的骨架有兩個軸：失誤從哪裡來（設計、實作、護欄、環境）× 後果能否撤銷。rutis 的 14 個維度只當交叉檢查清單 |
| M18 | 所有護欄都要證明會紅。擋不可撤銷後果的護欄，壞樣本在 CI 中每次重跑 |
| M19 | 程式碼範圍：`kernel/`、`composition/`、`session_log/` |
| M20 | 精簡版與 `standards.md` 是互補關係，像人與人互相監督一樣 |
| M21 | 所有相關文件都要審查，找出互斥的部分，再增刪、補全 |
| M22 | 互補的結構：一般情況分工加交叉稽核；擋不可逆後果的部分，刻意保留兩個獨立的視角 |
| M23 | 審查 29 份核心文件。持久化變更紀錄與升級指南是歷史，只檢查它們沒有被現行文件當成現況引用 |
| M24 | 全部定案後才開 PR。討論期間只產出建議 |
| M25 | 防止文件過時有四種做法，依序實施：快照文件加標頭、同一事實只寫一處、用符號取代行號、狀態由程式碼決定 |
| M26 | 參考實作（Cordis、rutis）用清單固定 commit SHA，CI 檢查每一處引用都存在 |
| M27 | 工具：`ascent` 檢查覆蓋與互斥，`rustsat` 檢查矛盾；遇到需要算術的矛盾時，再為那一項加入 `z3` |
| M28 | 模型寫成 TOML，檢查程式放在獨立的 workspace `tools/standard-check/`，加進 `gate`，附上每次重跑的壞樣本 |

---

## 三、基準報告摘要

`standard-check` 在現況上的結果（全文見 `standard-check/baseline-report.txt`）：

| 檢查 | 結果 | 內容 |
| --- | --- | --- |
| coverage | 紅，10 項 | 3 個失效模式沒有任何護欄：參考實作的理解錯誤（FM-D2）、偏離決策沒有登記（FM-D3）、開發與出貨的環境不同（FM-E2）。7 個不可撤銷的失效模式只有一個視角的護欄 |
| clauses | 紅，26 項 | 15 條 `standards.md` 的規則與 11 組 rutis 條文還在待決，這是預期的結果 |
| mece | 紅，5 項 | 格式升級程序寫在 3 個地方；「證明會紅」寫在 2 個地方；註解規則寫在 2 個地方 |
| canary | 紅，9 項 | 擋不可撤銷後果的護欄中，有 9 條沒有每次重跑的壞樣本 |
| consistency（nexus） | 紅，7 組 | 見第四節的矛盾 X3、X4、X9、X1、S5（兩組）、S2 |
| consistency（rutis） | 紅，3 組 | Q4.4 與 Q12.2(3)；Q13.1(1) 與發布流程；Q13.1(3) 引用已刪除的條文 |

檢查程式本身已經證明會紅：把互斥的規則改成永遠不成立，`cargo test` 就會失敗；還原後恢復通過。

---

## 四、發現清單

狀態欄：「未討論」或「第 N 輪」。

### 4.1 nexus：過時的陳述

| 編號 | 位置 | 文件說 | 程式碼或其他文件說 | 狀態 |
| --- | --- | --- | --- | --- |
| S1 | `README.md:3` | 全 TypeScript | 出貨 4 支 Rust 執行檔；架構表沒有 `harness/native` | 第 2 輪定案（R2-5） |
| S2 | ADR 0008:3 | 今天出貨的容器仍是 TypeScript | `cordis.serve.yml:62` 已是 `per-thread`、`composition: true`（#4146，12-15） | 第 2 輪定案（R2-5） |
| S3 | ADR 0006:7 | 每條 thread 的容器仍是 TypeScript | 同 S2；只在 `single` 模式成立 | 第 2 輪定案（R2-5） |
| S4 | `cordis-rutis-comparison.md:10` | 內核只有骨架 | 內核已接進組合行程；整欄固定在 `9c1f7018` | 第 2 輪定案（R2-5） |
| S5 | `kernel-semantics.md:57、62、106` | 葉子橋沒接 `authorize`；核准規則在 Rust 求值還沒做；整棵樹的期限還沒做 | `kernel_host.rs:659` 呼叫 `authorize`；`approval.rs` 在 Rust 判斷；`kernel/deadline.rs` 有 30 秒整棵樹期限 | 第 1 輪定案 |
| S6 | 沙箱 README `:235、241、247、298` | 葉子端只有測試啟動；`PairClient` 沒有正式呼叫端；骨架；MCP 沒接 | 都已接上 | 第 2 輪定案（R2-5） |
| S7 | `standards.md:15、29` | 功能 PR 跑套件測試；Phase 1 之後重看 | CI 只在完整模式跑；Phase 1 的定義不明 | 第 1 輪定案（併入 X1） |
| S8 | `base-scope-and-row-destinations.md:3` | #3383 的實作仍凍結 | #3383 已出貨 | 第 2 輪定案（R2-5） |
| S9 | ADR 0004:3 | #1428 還沒動工 | 角色已存在；雜湊鏈沒有找到 | 第 2 輪定案（R2-5） |
| S10 | ADR 0002:16 | 引用 AGENTS.md 的偏離條款 | 倉庫中沒有 AGENTS.md | 第 2 輪定案（R2-5） |
| S11 | `plugin-contract-and-kernel.md` §13.5 | serve 還沒接 | 已接 | 第 2 輪定案（R2-5） |

### 4.2 nexus：重複

| 編號 | 同一件事寫在 | 狀態 |
| --- | --- | --- |
| D1 | 註解規則：`standards.md:33`、`contributing.md:28,44,74-76`、PR 模板 `:7` | 第 2 輪定案（R2-6） |
| D2 | 護欄要證明會紅：`standards.md:20-22`、PR 模板 `:12`、`kernel-semantics.md:169` | 第 2 輪定案（R2-6） |
| D3 | 分支保護：`contributing.md:11`、`rulesets/README.md`（兩者一致） | 未討論 |
| D4 | CI 與 gate 的描述：`standards.md:15`、`README.md:101-111`、`contributing.md:13,58`（彼此不一致，見 X1） | 第 1 輪定案 |
| D5 | 格式升版程序：`standards.md:45`、`session-format.ts:30-40`、`persistence-changes/README.md:58-64`；三處都沒提 Rust 的 `session-log-spec.json` | 第 2 輪定案（R2-1） |
| D6 | 內核狀態與卸載順序：`kernel-semantics.md`、`kernel/mod.rs:1-40`、比較表 | 第 3 輪定案（R3-4） |
| D7 | 組合行程的行為：沙箱 README、`composition/mod.rs:1-40`、`operations.md` | 第 3 輪定案（R3-4） |
| D8 | 葉子協定：`kernel-semantics.md`、`plugin-contract-and-kernel.md` §5.2/§16、比較表 | 第 3 輪定案（R3-4） |
| D9 | 重試預算的數字：三份文件 | 第 3 輪定案（R3-4） |
| D10 | session log 的寫租約：沙箱 README、`operations.md`、`jsonl-session-store.ts` | 第 1 輪定案（併入 X9） |
| D11 | 容器語言的方向：ADR 0001、0006、0008、`plugin-contract-and-kernel.md` | 第 3 輪定案（R3-4） |
| D12 | 六種狀態的對應：`kernel-semantics.md:150`、`provenance.json` | 第 3 輪定案（R3-4） |
| D13 | 經組合行程核准：`operations.md`、沙箱 README、`approval_port.rs` | 第 3 輪定案（R3-4） |

### 4.3 nexus：矛盾

| 編號 | 一邊 | 另一邊 | 狀態 |
| --- | --- | --- | --- |
| X1 | `standards.md:15`：功能 PR 上沒有測試的套件就紅 | `ci.yml:452-462`：套件全套測試只在完整模式跑 | 第 1 輪定案 |
| X2 | `contributing.md:72`：docs/ 只寫現況 | `docs/design/*.md`、`kernel-semantics.md` 混有決策與未實作的設計 | 第 3 輪定案（R3-3） |
| X3 | 設計 §14：切換時 `single` 退場 | 升級指南與 README：`single` 照舊可用，開發要用它 | 第 1 輪定案 |
| X4 | K16 與比較表 A13：指紋包含程式版本 | `retry.rs:14`、`kernel-semantics.md:180`：不包含，沒標成偏離 | 第 1 輪定案 |
| X5 | `kernel-semantics.md:106`：整棵樹期限是設計 | `operations.md:2192-2205`：已實作 | 第 1 輪定案（併入 S5） |
| X6 | 比較表：內核是骨架 | `kernel-semantics.md`：已合併並接上 | 第 2 輪定案（R2-5） |
| X7 | 沙箱 README:298：MCP 沒接 | `host-mcp.md:5`：per-thread 一律經過宿主 | 第 2 輪定案（R2-5） |
| X8 | 沙箱 README:247：連線上還沒有呼叫 | 同一份 :259-260：那條連線送 MCP 呼叫 | 第 2 輪定案（R2-5） |
| X9 | `operations.md:613`：寫租約是 `<base>.lock` | `operations.md:620`、`writer.rs:12`：`session.lock` | 第 1 輪定案 |
| X10 | ADR 0008、0006 | 升級指南 | 未討論（同 S2、S3） |
| X11 | `kernel-semantics.md:62`：規則表與 Rust 求值屬未來 | `approval.rs`、`approval_port.rs`：已在 Rust 判斷 | 第 1 輪定案（併入 S5） |
| X12 | `standards.md:63`：三個條件 | 第 65–70 行列了四點 | 第 2 輪定案（R2-6） |

### 4.4 nexus：缺口

| 編號 | 缺口 | 狀態 |
| --- | --- | --- |
| G1 | `standards.md` 與 `contributing.md` 沒有任何 Rust 的規則；Rust 的護欄只存在於 CI 設定、`clippy.toml`、`Cargo.toml` | 第 3 輪定案（R3-5） |
| G2 | `references/` 被 `.gitignore` 排除，所有對照 Cordis 與 rutis 的引用都無法驗證（見 M26） | 未討論 |
| G3 | leaf 在工具副作用中途被殺時，Rust 端還沒有「回合標中斷」（`kernel-semantics.md:116、171` 自己標了「還沒做」） | 第 1 輪定案 |
| G4 | 流程文件只把 dsh 當參考實作，內核實際上參考 Cordis 與 rutis | 第 3 輪定案（R3-6） |
| G5 | Rust 沒有 cargo-deny 或 cargo-audit，也沒有 proptest、fuzz、Miri；135 處 `unsafe` 沒有集中說明 | 第 2 輪定案（R2-2） |
| G6 | 7 個不可撤銷的失效模式只有一個視角的護欄（基準報告 coverage） | 第 2 輪後全部有兩個視角；新發現的 FM-I7 仍是單一視角，見第 3 輪 |
| G7 | 擋不可撤銷後果的護欄沒有每次重跑的壞樣本（基準報告 canary，更正後 8 條） | 第 2 輪後剩 5 條，見 第 3 輪定案（R3-2） |

### 4.5 rutis 規範內部

| 編號 | 發現 | 狀態 |
| --- | --- | --- |
| R1 | 14 個維度的合格標準多半只是指向 Q5、Q6、Q10；`quality-status` 沒有 Q2 的狀態列 | 未討論 |
| R2 | 同一原則重複出現：殘餘與不增長 7 次以上；不重複與說得出防範什麼 5 次；模型檢查 6 次；不只靠重複執行 4 次；說明哪一端要升級 3 次 | 未討論 |
| R3 | 矛盾：Q4.4（P0 合併前覆蓋所有平台）與 Q12.2(3)（與作業系統無關的只在 Linux 跑） | 未討論 |
| R4 | 矛盾：Q13.1(1)（發布前等每日驗證）與發布流程第 2 步（不必等） | 未討論 |
| R5 | 過時：Q13.1(3) 引用 Q9.4.4 已刪除的條文 | 未討論 |
| R6 | 規範自己沒有滿足 Q14.3：約 60 條規則沒有狀態列；第 8 行說不提具體檔案，Q3.6、Q12.1、Q12.10 都提了 | 未討論 |
| R7 | 風險登記表 126 列只用到 8 個維度；隔離、資料、演進、開發者體驗、安裝、發布從來沒被用來標記風險 | 未討論 |

---

## 五、討論紀錄

### 第 1 輪（2026-12-20 提出，2026-12-21 定案）

全部照建議。

| 項目 | 發現 | 決定 | 新護欄（模型中的編號） |
| --- | --- | --- | --- |
| R1-1 | X9、D10：寫租約的鎖檔名不一致；Rust 與 TS 寫入者的互斥沒有測試 | (b)：文件不寫鎖檔名，改成引用程式常數；新增跨實作互斥測試。(c) 不需要，因為 R1-4 刪除 `single` 後 TS 寫入者不再出貨 | G-lease-cross |
| R1-2 | G3：leaf 在副作用中途被殺 | (b)：Rust 端回合標中斷，加上事前驗屍測試；工具宣告可否重播，不可重播的在結果不明時由 Rust 擋下重試、改問使用者 | G-interrupt-mark、G-tool-replay |
| R1-3 | S5、X5、X11：權限與核准邊界的描述落後程式碼 | (b)：修正三處；狀態標記改成指向程式符號或 issue，由 `standard-check` 檢查 | G-doc-anchors |
| R1-4 | X3：`single` 是否仍受支援 | (b)：`pnpm run dev` 先編譯原生執行檔，開發也走 `per-thread`；刪除 `single` | G-dev-per-thread |
| R1-5 | X1、S7、D4：`standards.md` 描述的 gate 與 CI 不同 | (b)+(c)：輕模式也檢查改動到的套件有沒有測試檔；CI 的觸發規則寫進模型 | G-ci-test-presence、G-ci-plan-model |
| R1-6 | X4：失敗指紋偏離決策 | (c)：偏離寫在決策那一列，由求解器檢查；決策跟著實作，指紋不含程式版本 | G-deviation-inline |

另外把已定案的 M26（參考實作固定 SHA）與 M28（`standard-check` 進 `gate`）也寫進目標模型：G-ref-pin、G-standard-check。

**形式化驗證的結果**（第 1 輪定案時）：

- 第 1 輪的 6 組矛盾全部消失。剩下 1 組：ADR 0008 與出貨清單（S2），屬於第 2 輪。
- 沒有護欄的失效模式從 3 個降到 0 個；單一視角的不可撤銷失效模式從 7 個降到 3 個：FM-E1、FM-E2、FM-I5。

**本輪的兩項更正**：

1. **範圍：** Landlock 屬於沙箱，不在 M19 的範圍內。我把 FM-E3 與 G-landlock 從模型中移除。
2. **基準：** `host/tests/session_log.rs` 的 `only_one_writer_holds_a_session` 每次在 CI 中用第二個寫入者測試寫租約，這就是壞樣本。基準報告原本把 G-lease 誤判成沒有壞樣本，已改正。

**R1-4 的連帶影響**（第 2 輪討論）：PR 上的瀏覽器 e2e 目前跑 `single`，`per-thread` 只在完整一輪才跑（`ci.yml:58-60`）。刪除 `single` 之後，PR 上的 e2e 也要改。

### 第 2 輪（2026-12-21 定案）

全部照建議。另外同意：明顯的筆誤直接列進修正清單，不逐項討論。

| 項目 | 發現 | 決定 | 新護欄 |
| --- | --- | --- | --- |
| R2-1 | D5：格式升版程序寫在三處，都沒提 Rust 規格檔 | (a)：只保留 `session-format.ts` 檔頭，另兩處改成連結並補上 Rust 規格檔這一步。模型只登記程式檢查，文字說明不算護欄 | G-fmt-checks |
| R2-2 | G5：Rust 供應鏈只有鎖版本；27 處 `unsafe` 沒寫安全前提 | (b)：`gate` 加 cargo-deny；Rust 也用「發布未滿 24 小時不准用」；clippy 開 `undocumented_unsafe_blocks` | G-cargo-deny、G-crate-min-age、G-unsafe-doc |
| R2-3 | FM-I5：權限邊界只有範例測試 | (c)+(a)：求解器窮舉小範圍的政策表與委派鏈並產生向量；確定性模擬加上 I6、I7 | G-perm-vectors、G-perm-sim |
| R2-4 | R1-4 的連帶影響：PR 上的 e2e 跑 `single` | (c)：每個 PR 跑 `per-thread`；只改 TS 的 PR 用 develop 每日快取的原生執行檔 | G-e2e-per-thread-pr |
| R2-5 | 9 份文件的架構描述過時 | (b)：現況文件修內容；快照文件加 `snapshot@<commit>`；ADR 只更新狀態欄 | G-snapshot-headers |
| R2-6 | D1、D2、X12：流程規則重複；「證明會紅」只要求一次 | (a)：`standards.md` 是唯一來源，其他改成連結；`standards.md:20` 補上 M18；「三個條件」改「四個條件」 | （合併，不新增） |

**形式化驗證的結果**（第 2 輪定案時）：

- **consistency 通過**：全部規則可以同時成立，求解器給出一組解。
- **mece 通過**：格式升版、證明會紅、註解規則的重複都已合併。
- coverage 剩 2 項，都是本輪查證時新發現的失效模式（見下）。
- canary 剩 5 項，見第 3 輪的 R3-2。

**本輪的更正與新發現**：

1. **更正：** TS 的補結有測試（`interrupted-turn.test.ts`、`conversation-replay.test.ts`），而且組合模式下「讀、續接、遷移」仍在 TS（`operations.md:1990、2235`），所以這條護欄在組合模式下也生效，也有壞樣本。
2. **新失效模式 FM-I7：** `unsafe` 的安全前提被後來的改動破壞。R2-2 的 lint 是第一個視角，還缺第二個。
3. **新失效模式 FM-I8：** 組合模式下，`append` 把行送上橋就算完成，不等落盤（`composition-session-store.ts` 檔頭）。工具本體在 `tool/call` 落盤之前就可能開始執行；組合行程在這中間掛掉，續接時日誌上沒有這次呼叫，TS 的補結會把它判成「還沒開始，可以重試」，於是副作用做兩次。R1-2 的「不可重播工具擋下重試」也繞過了，因為它看不到這次呼叫。

### 第 3 輪（2026-12-21 定案）

全部照建議。

| 項目 | 發現 | 決定 | 新護欄或改變 |
| --- | --- | --- | --- |
| R3-1 | FM-I8：組合模式下 `append` 不等落盤，工具可能在 `tool/call` 寫進磁碟前就執行 | (b)：不可重播的工具等 `tool/call` 寫進磁碟才執行，加事前驗屍測試。(c) 一次性執行許可記進 `agent-loop-in-rust.md`，作為第二個視角 | G-durable-before-run、G-run-permit（計畫） |
| R3-2 | 剩下的壞樣本缺口來自把流程規則當成護欄 | (c)：流程規則不算護欄，改成對每條護欄的屬性檢查；「精確鎖版本」加一個機器檢查 | 檢查程式新增 `oracle` 檢查；G-exact-pin-check |
| R3-3 | X2：「docs/ 只寫現況」與快照文件衝突 | (a)：現況文件只寫現況；標有 snapshot 的文件保留當時內容；決策寫 ADR | （規則改寫） |
| R3-4 | D6–D9、D11–D13：同一事實寫在文件與程式檔頭 | (a)：「是什麼」只寫在程式旁邊，文件只寫「為什麼」並連結符號；D11 只寫在 ADR 0008 | G-facts-near-code |
| R3-5 | G1：沒有 Rust 的「怎麼寫」規則 | (c)：規則只存在於設定檔，旁邊一行理由；`standard-check` 檢查每條都有理由 | G-config-why |
| R3-6 | G4：流程文件只認 dsh | (a)：改成「對照參考實作」，依範圍列出 dsh、Cordis、rutis，版本以 M26 的清單為準 | （流程規則，不算護欄） |

**依 R3-2 直接登記、不另外討論的兩項**（查證後都有每次重跑的拒絕案例）：

- G-kernel-tests：`host/tests/kernel_grant.rs` 有多個拒絕測試，例如方法不在表上、委派要求放寬時整個拒絕、冒充提供者。
- G-fmt-checks：`session-format.test.ts` 有四種壞目錄，每一種都必須拋，拿掉任何一條檢查，對應的那一格就紅。

**檢查程式的改變**：新增第 6 項檢查 `oracle`。每條護欄都要寫明期望值從哪裡來，不能是被測物。新增兩個壞樣本 `oracle-from-sut`、`oracle-missing`。已證明會紅：停用這項檢查後，`oracle-from-sut` 讓測試失敗；還原後通過。

**形式化驗證的結果**（`after-round-3-report.txt`）：

- **mece、canary、oracle、consistency 全部通過。**
- coverage 剩 1 項：FM-I7（`unsafe` 的安全前提）只有 lint 一個視角。
- clauses 剩 25 條待決，見第 4 輪。

**查到的事實**：範圍內的 27 處 `unsafe` 全部是直接呼叫 libc 的系統呼叫（socket、connect、read、write、poll、pipe、flock、訊號處理中的 errno、傳遞檔案描述符）。

### 第 4 輪（2026-12-21 定案）

全部照建議。

| 項目 | 決定 |
| --- | --- |
| R4-1 | FM-I7：先用標準函式庫與 `rustix` 消除範圍內的 `unsafe`，換不掉的集中到一個 `sys` 模組；其餘地方 `#![forbid(unsafe_code)]`。兩個視角：`forbid`（編譯期）與 `undocumented_unsafe_blocks`（`sys` 模組內） |
| R4-2 | `standards.md` 15 條：7 條是「對護欄的要求，由審查執行」；L19 由 `oracle` 檢查執行；L20 由 `canary` 檢查與 PR 證明執行；L15、L45 對應已定的護欄；L29 撤回（「Phase 1」已沒有明確意思）；L39–41、L49、L51–73 範圍外 |
| R4-3 | rutis 條文照對應表處理；4 個缺口全部加入：登記已存在的 `pair-vectors.json`；新增結束後的殘留檢查；要求測試確定且可重播；要求不自動重試失敗的測試 |
| R4-4 | 精簡版規範加一節「從 rutis 學到的教訓」，R3–R7 各對應一條已採用的原則 |
| R4-5 | 每條護欄加 `status`（已建、計畫）。覆蓋只計算已建的；計畫中的要有 issue 與期限，過期就紅。`standard-check` 的計數用 ratchet，只准下降 |
| R4-6 | 一個 PR 放文件與檢查工具；每條計畫中的護欄各開一張 issue，依不可逆的程度排序 |

**從已定的原則推出的一點**（不另外討論）：描述「未來狀態」的文件修改，例如升級指南寫「`single` 已刪除」，不放進這個 PR，而是和實作它的 issue 一起改。否則文件會比程式碼先改，製造新的過時資訊，違反 R3-3「現況文件只寫現況」。

### 第 5 輪（2026-12-21 定案）

| 項目 | 決定 |
| --- | --- |
| R5-1 | (c)：擋不可撤銷後果的計畫護欄，期限是「發布前」，發布流程用 `standard-check --release` 擋下；其餘用日期（2027-01-18、2027-02-15），過期就紅 |

### 落地時的調整

落地時查到的事實，讓下面幾項和先前的說法不同。每一項都依已定的原則處理，不新增決定。

1. **D5 的更正：** `persistence-changes/README.md` 寫的是「什麼時候要升版」，不是升版的步驟，不算重複。真正的重複是 `standards.md`〈會話日誌格式〉與 `session-format.ts` 的檔頭。依 R2-1，細節搬進檔頭，`standards.md` 只留連結；檔頭另外補上重產 Rust 規格檔這一步。
2. **ADR 0002 不改：** 它提到 `AGENTS.md` 的地方在〈Considered Options〉，是當時的考量，屬於 ADR 的背景，依 R2-5 保留。
3. **一次性執行許可（R3-1 的 (c)）不在模型中：** 模型規定擋不可撤銷後果的計畫護欄期限必須是「發布前」，但這一條要等 agent loop 搬進 Rust（#2573）才能設計，排不進下一次發布。它寫在 `guardrails.md` 的 FM-I8 說明中；在那之前，FM-I8 只有一個視角，由 ratchet 記著。
4. **設定理由檢查（G-config-why）的期限是「發布前」：** 它擋的是 FM-G2（不可撤銷），依 R5-1 的規則不能用日期。第 5 輪的分批表把它放在第三批，是我分錯了。
5. **「事實只寫一處」（G-facts-near-code）改成計畫中：** 搬動 `kernel-semantics.md` 等文件的內容需要逐段核對，不適合放進這個 PR；期限 2027-02-15。
6. **`standard-check` 不另起 CI job：** `ci.yml` 有一個併發預算測試，同時最多 20 個 job，多一個每次都跑的 job 會超出。所以它放在 `plan` 裡：PR 改到規範、模型或檢查工具時跑；完整一輪一律跑；發版用發布模式跑。
7. **快照文件的偏離註記：** R2-5 說快照文件不改內文，R1-6 說偏離寫在決策那一列。兩者一起成立的做法是：內文不改，只在決策那一列尾端加一句註記。K16 就是這樣處理。
8. **描述未來狀態的文件修改不放進這個 PR：** 例如「`single` 已刪除」「PR 上檢查測試檔」，各自和實作它的 issue 一起改（R3-3）。
9. **發布關卡的後果：** 合併後，下一次發布要等 14 條「發布前」的計畫護欄全部建好。這是 R5-1 (c) 的本意，但要知道它會擋住發版。
