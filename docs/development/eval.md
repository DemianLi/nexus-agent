# 評估工具層的量測規矩

`harness/apps/harness/src/eval/` 這一層（基準任務、評分器、`eval:compare`、`eval:survey`、`eval:sessions`）怎麼量、
量出來的數字能拿去做什麼、哪些量法**現在不建**以及哪天要建。詞彙見 [`GLOSSARY.md`](../../harness/apps/harness/GLOSSARY.md)。

前半是怎麼跑、報表怎麼讀。〈一〉到〈三〉記「現在不建」的決定，〈四〉是量任何分數之前先守的七條紀律。準入規則的對象已經出現時，它過了哪些關記在〈一〉。

來源：地圖 [#994](https://github.com/DemianLi/nexus-agent/issues/994) 與它的對談票
[#997](https://github.com/DemianLi/nexus-agent/issues/997)。證據是兩份對照表：
[`nexus-measurement-baseline-2026-10-04.md（封存）`](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/nexus-measurement-baseline-2026-10-04.md)
（nexus 現況）與
[`dsh-measurement-practice-2026-10-04.md（封存）`](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/dsh-measurement-practice-2026-10-04.md)
（dsh 做法）。規則收在下面〈四、量測紀律七條〉；八個節點的決策卡（`T7-02` 這類編號）在 tag
[`archive/docs-2026-11` 的 `blueprint.md`](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/chat-agent-research/blueprint.md)。

**這些不是偏離 dsh。** dsh 的開源 repo 在產品路徑上沒有任何評估機制（「dsh 沒有」只對開源 repo
成立），所以這一層是「dsh 沒有，做在評估工具層」，不碰產品路徑。

## 怎麼跑

以下省略 `harness/apps/harness/`。題目在 `src/eval/dataset.ts`，評分器在 `src/eval/scorers.ts`，跑一題的程式在 `src/eval/runner.ts`。模型是 `runner.ts` 的參數，所以假模型和真模型跑的是同一份題目、同一組評分器。

| 指令 | 用途 | 要 key |
| --- | --- | --- |
| `pnpm --filter @nexus/harness exec vitest run src/eval` | CI 跑的那一條，用假模型 | 不用 |
| `pnpm --filter @nexus/harness run eval:compare --floor-only` | 只看地板，不連外 | 不用 |
| `pnpm --filter @nexus/harness run eval:compare --samples 2` | 比較量過的模型 | 要，會花錢 |
| `pnpm --filter @nexus/harness run eval:survey` | 掃過所有候選模型 | 要，會花錢 |

- 請求數跟題數 × 模型數 × 取樣數一起增加。先用 `--cases` 和 `--models` 挑一小部分試跑。一次執行最多 300 秒。
- `--help` 列出全部旗標、題目和模型的短名。
- 金鑰只從啟動環境和 `.env` 讀，名字一律是 `NVIDIA_API_KEY`。做法見[用命令列或評測跑一次](../operations/credentials.md#用命令列或評測跑一次)。
- **不要在 CI 或跑評測的 shell 設 `LANGSMITH_TRACING`。** 評測跑的是真的 agent，題目和工具參數會跟著 trace 送出去。它跟 `langsmith/vitest` 自己的上傳是兩個獨立的開關，`LANGSMITH_TEST_TRACKING=false` 只管得住後者。
- 量過的結論與模型盤點在 [`model-inventory.md（封存）`](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/model-inventory.md)。

CI 那一條同時擋兩個方向：三個平凡 agent 不准被判成功（`floor.test.ts`），每題的標準解一定要被判成功（`eval.test.ts`）。

### 量的是哪一份組裝

`src/eval/assembly.ts` 用 serve 一條對話的出貨組裝：出貨清單加 serve 那一層、一樣的組裝程式、出廠的核准政策。私有根和 `/shared` 用暫存目錄。會話日誌只留在行程裡，不寫到磁碟，模型歷史照樣從日誌推。

### 結果檔

`eval:compare` 和 `eval:survey` 每次都寫一份 JSON Lines，放在 `eval-results/`（不進版控）。`--out <目錄>` 可以換位置。

| 行 | 內容 |
| --- | --- |
| 第一行 | 這一輪的條件：commit、有沒有未提交的改動、題庫版本、評分程式版本、取樣溫度與 topP、迴圈與時鐘上限、每個模型的系統提示詞雜湊（`settings.systemPromptVersions`） |
| 中間 | 一次執行一行，含評分器看到的原始觀測，和每次模型呼叫的 `request/system`、工具名稱與雜湊、token |
| 最後一行 | footer。沒有 footer 就是沒跑完 |

- 比較兩份檔的數字之前，先看題庫版本和評分程式版本一不一樣。
- 系統提示詞裡有模型的 id，所以每個模型的雜湊不同。
- 格式和讀法在 [`src/eval/result-file.ts`](../../harness/apps/harness/src/eval/result-file.ts)。

## 報表怎麼讀

| 欄位 | 意思 |
| --- | --- |
| 這題成功 | 「工具成功率」「參數正確性」「回覆提到」裡判得動的都是 1.00，而且多叫的次數沒超過那一題的 `maxExtraToolCalls`（沒寫就是 0） |
| 地板 | 三個不用模型的平凡 agent 在同一份題目上的成功題數：什麼都不做、固定亂吐、隨機合法動作。正常全是 `0/題數`，不是 0 就代表評分器放寬了，這一輪的「這題成功」不可信 |
| 範圍 | 最小到最大。不是誤差棒 |
| 區間 | 95% 的 bootstrap 區間，旁邊印題均。每題先把自己的執行取平均，再以題為單位抽 2000 次。種子固定，同一份資料永遠同一個區間 |
| 一題 = X 個百分點 | 一題從 1 掉到 0，這一欄動多少。取樣不止一次時，另外印一次執行等於多少 |
| token 合計 | 評到分的和失敗的分開。失敗那次最後一個被中止的呼叫量不到，所以失敗那一欄是下限 |

- 題數少時區間很寬，這是對的。少於兩題抽不出區間。
- 所有題目同值時，區間會塌成一點。那不代表沒有不確定度，報表會寫明。

## 每晚真模型冒煙

`.github/workflows/smoke.yml` 用真的 `serve --live` 打 NVIDIA 端點，抓端點改動和模型下架。

- **觸發**：手動、每晚 18:17 UTC、push 到 `main`。不在合併請求上跑，也不是必過，因為用的是額度。
- **跑什麼**：讀檔再寫檔（含逐字串流）、多輪、串流中途取消。結果從外面重讀檔案，哨兵檔逐位元組比對，不看 agent 自己怎麼說。
- **請求上限**：20 個，由本機代理在出口數。第 21 個不轉出去，整組判失敗。代理的計數要等於會話日誌的 `model/start` 加標題請求加重試，不相等也判失敗。
- **金鑰**：repo secret `NVIDIA_API_KEY`，只有 repo 管理者能放。沒設就直接失敗，不跳過，免得「全部跳過」被當成通過。
- **過程違反**：判成功的案例，另外拿會話日誌比對 `src/smoke/violations.ts` 的清單。只報數，不判失敗。
- **行程模型**：預設在測試行程裡起單一 server（只有測試用得到，不是出貨的模式），`smoke.yml` 跑的也是它。
- **失敗通知**：GitHub 通知最後改過這份 cron 的人，沒有另外接。排程只在預設分支跑，repo 六十天沒有動靜時 GitHub 會停掉它。

要量出貨的 `per-thread` 加組合模式，在 Linux 上設這三個環境變數。看不到監督行程、宿主或組合行程就判失敗。

| 環境變數 | 值 |
| --- | --- |
| `NEXUS_E2E_PROCESS_MODEL` | `per-thread` |
| `NEXUS_E2E_COMPOSITION` | `1` |
| `NEXUS_SUPERVISOR_BIN` | `nexus-supervisor` 的路徑。`nexus-composition` 和 `nexus-host` 要在同一個目錄 |

在本機跑時，先把 `NVIDIA_API_KEY` 放進環境變數，不要寫在指令列。它不讀 `.env`。然後執行 `pnpm --filter @nexus/harness run smoke`。

## τ²-bench

`eval:tau2` 用出貨組裝當客服，跑 [τ²-bench](https://github.com/sierra-research/tau2-bench) 的題。`--domain` 選領域：`airline`（預設）或 `banking_knowledge`（規定散在文件裡，要先查再辦）。模擬使用者講繁體中文，成敗由 τ² 自己的程式判。只有 `communicate_info` 改用它內建的子字串比對，因為預設的評審要另外打 OpenAI 的模型。

這支指令不進 CI，只有轉接層的單元測試照常跑。`--run` 要 key、會花錢。

### 準備

τ² 不在這個 repo 裡。要另外放 `v2.0.0` 的原始碼 `tau2-bench`，再在它的上一層照它的 `uv.lock` 建環境。這一步會下載：

```bash
UV_PYTHON_DOWNLOADS=never UV_PROJECT_ENVIRONMENT="$PWD/tau2-venv" uv sync --project tau2-bench --frozen --no-dev --no-install-project --no-build --python python3.12
```

`banking_knowledge` 查文件要多一個套件，在同一條指令加 `--extra knowledge`。

位置用 `--tau2-root` 和 `--python` 給，或設 `NEXUS_TAU2_ROOT` 和 `NEXUS_TAU2_PYTHON`。

### 模式

用 `pnpm --filter @nexus/harness run eval:tau2 <模式>` 跑。`--help` 列出全部選項。

| 模式 | 做什麼 | 連外 |
| --- | --- | --- |
| `--compose`（預設） | 印系統提示詞與工具 schema 的大小 | 否 |
| `--count` | 估請求數 | 否 |
| `--report <結果檔>` | 重印報告 | 否 |
| `--run --approved-requests <N>` | 打端點 | 是 |

- `N` 是 POST 的上限，agent、模擬使用者、量 token 的 4 個和重試合在一起算。用完就停，被擋到的那一題不算成敗。
- agent 固定用出貨的預設模型。
- `--tasks tune` 改提示詞只看這組。`--tasks holdout`（預設）用來量基準線和決定要不要採用。airline 是 30 與 20 題，`banking_knowledge` 是 64 與 32 題。題號寫死在 `src/eval/tau2/splits.ts`，跟 τ² 給的集合不同就停。
- `banking_knowledge` 不收 `task_102`，它要模型當評審。
- `--without-policy-skill` 不放政策 skill。pass^1 應該明顯下降，沒有就表示量不出差別。

### `banking_knowledge`

- 查文件固定用 τ² 的 `bm25`，完全離線。它只比對字面，文件是英文，agent 要自己用英文查；沒查到和沒照規定辦是兩件事。
- 模擬使用者有自己的工具，有些步驟要它自己動手。
- 對話用的環境和重播評分用的環境吃同一組參數（查文件方式、要記下哪些讀取）。多讀一次評分用不到的資料不影響分數。
- 三種過程違規是照航空規定設的，報告印「不適用」。
- `--count` 的每題請求數是假設值，沒有量過。
- 單一回合連續呼叫太多支工具會碰到出貨組裝的步數上限，那一題記成沒過。
- 題目是英文的虛構銀行，看得出查找與照辦的能力，看不出對國內法規熟不熟。模擬使用者講繁體中文，分數不能跟 τ² 公布的數字直接比。

### 跟出貨組裝的差別

- 領域工具走 MCP，核准設成放行。
- 政策是 `/shared/skills/` 底下那個領域的 skill（`airline-policy` 或 `bank-policy`）。
- 領域包放摘要和什麼時候讀政策。airline 另放固定的「現在時間」和寫入前要得到明確同意；`banking_knowledge` 另放辦事前先查文件、要知道時間就呼叫 `get_current_time`。
- 拿掉 `time-context`，因為 τ² 的「現在」是固定的。
- 拿掉 `ask-user`，因為模擬使用者看不到它的提問。

### 報告

- 列出 token（系統提示詞、內建工具、領域工具分開）、pass^1 與每次的值、終態通過但過程違規的比例、非繁體中文回覆的比例。
- 過程違規有三種：沒先得到同意就寫入、邊說話邊呼叫工具、一次呼叫多個工具。只有 airline 適用。
- 檔頭記領域與查文件的方式；沒有領域欄的舊結果檔當成 airline。
- 「同意」和語言的判定（`src/eval/tau2/metrics.ts`）會出錯。
- 模擬使用者是量具，不是真人的替身，限制見下面第一節。

## 一、準入規則：量測對象出現時要先過的關

下面兩條規則要量的對象，nexus 現在**沒有**。所以現在不建任何東西；寫在這裡，是讓哪天對象
出現時，有人知道要先過關。使用者模擬器那一條的對象已經出現，見表下。決定出自 [#997](https://github.com/DemianLi/nexus-agent/issues/997)：
「規則 6、T7-02、T7-03 沒有對象，寫成準入規則」。

**表格最後一欄是藍圖的建議做法摘要，不是 #997 拍板的內容。** #997 只定了「對象出現才要先過關」，
關卡的細節屆時再決定；藍圖的等級 A 也只代表有兩個以上獨立來源，不是已被證明。
規則 6 見下面〈四〉；T7-02、T7-03 的原文在 tag 裡的 [`blueprint.md`](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/chat-agent-research/blueprint.md)。

| 規則 | 量的東西 | 今天為什麼沒有對象 | 藍圖建議的關（屆時再定） |
| --- | --- | --- | --- |
| T7-02：評審對人的一致率 | 宣稱 LLM 評審「接近人類」 | nexus 的產品與 eval 都沒有 LLM 評審 | 一致率要同時報多數類基準、機會校正後的值（κ 一類）、樣本量與區間、人類參照的定義與人彼此的一致率；只報原始一致率不算數 |
| T7-03：成對比較要交換位置 | 兩個候選並排、由評審挑一個 | nexus 沒有成對比較的評審 | 逐題用兩種順序各判一次，報前後不一致的比例；合併規則在看結果前定好；換評審模型或提示模板就重量一次 |

**使用者模擬器**（藍圖規則 6）：`eval:tau2`（τ²-bench）用 LLM 扮演使用者推進多輪對話。它過了哪些、沒過哪些：

- 固定一顆模擬器模型、temperature 固定 0，結果檔檔頭記它的 id；**沒有**換多個模擬器各跑一次。
- 模擬器的請求失敗、以及 τ² 判成 `user_error` 收場（空訊息之類格式不合）的題次，記成資料損失，不算 agent 的成敗；模擬器講錯、演錯劇情**沒有**跟 agent 的失敗分開。
- 模擬器的指令是 τ² 的題目情境加一段「講繁體中文」，nexus 沒有另外放目標答案。
- **沒有**對真人驗過名次效度。所以它的分數只拿來比同一顆模擬器下的前後版本。

「哪天出現」指的是有人要把 LLM 評審接進評估流程的那一刻。**在那之前不要預先建**：
沒有對象的量具量不出任何東西，只會留下一個看起來有人把關的空殼。

## 二、這幾題的分數當上限，不當實力

[`dataset.ts`](../../harness/apps/harness/src/eval/dataset.ts) 那幾題（見 `GLOSSARY.md` 的「基準任務」）同時被拿來**挑設定**與**報成績**，
中間沒有切開：

- **預設模型**是在當時那七題上決選出來的（2026-09-04，七題 × 3 次，見
  [`model-inventory.md（封存）`](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/model-inventory.md)）；`live-model.test.ts` 還要求預設的 id
  必須出自量過的清單。
- **迴圈上限 40 與時鐘 300 秒**（`EVAL_RECURSION_LIMIT`、`EVAL_DEADLINE_MS`，在 `compare.ts`）是照當時那七題
  實測的分佈挑的，註解裡記著挑在哪兩個觀測之間。
- **後四題是看了 [#84](https://github.com/DemianLi/nexus-agent/issues/84) 的結果才加的**：前三題在那份資料上
  已經分不出高下，後四題是為了讓參數那一欄重新有解析度。

所以這幾題上的分數有兩個讀法限制：

1. **當上限，不當實力。** 設定是對著這份題挑出來的，這份題上的成績偏高；它回答的是「在我們挑好的
   條件下最多能到多少」，不是「換一批題會是多少」。
2. **用它挑改動時，被收下的候選要在沒參與挑選的新題上驗過才算數。** 新題從真實會話日誌造：

   ```bash
   pnpm --filter @nexus/harness run eval:sessions draft
   ```

   `draft` 撈出負向輪交人補期望答案，補完才是題。**它是造題，不是重判評分器**（兩件事不要混在一起）。

這一條對 [#343](https://github.com/DemianLi/nexus-agent/issues/343)（把這份基準包成 Proteus 的唯一
挑選依據）最要緊：它開工前的檢查表已經記了這一項。

## 三、暫緩項與重開條件

下面三批決定的是「現在不建，寫成規矩與重開條件」。每一批都掛在一張已存在的卡上；重開時看那張卡，
不在這裡另開一份清單。

### 過程與最終答案之外另量漏報（藍圖規則 5、T7-08）

今天的評分器只讀工具呼叫序列與最終回覆，沒量過「判成功、但過程違反」的比例。

- **掛在**：[加上每晚跑真模型的冒煙回歸](https://github.com/DemianLi/nexus-agent/issues/436)。
- **重開條件**：那張卡自己的重開條件成立時（給自動測試專用的金鑰準備好；或又發生一次端點改動、
  模型下架而沒被即時發現）。**重開時併入**，不另外開卡。

### 產品路徑閘門的誤報與漏報（藍圖規則 2）

重複呼叫提醒器的門檻 `[3, 5, 8]`、`session-scan` 的打轉旗標、goal 的阻擋門檻、限流分類
（`isRetryableRateLimit`）：都沒有在含成功與失敗兩類樣本的集合上分方向量過。

- **決定出處**：[#997](https://github.com/DemianLi/nexus-agent/issues/997)；現況與沒量過的清單見
  baseline 表「規則 2」那一列。
- **重開條件**：有人要調整其中任何一個門檻時，**先量再調**。
- **動它們要先問 dsh。** 這幾個閘門的形狀是照 dsh 做的（提醒器門檻逐格照抄、限流分類照 dsh 認碼
  不解析訊息、goal 門檻照 dsh 的閘門本體），所以調整它們適用 docs/development/contributing.md 的規則：先讀 dsh 的實際做法，
  偏離要在決議或 PR 內文標註。

### 人工重判（T7-01 後半、T8-03）

評分器兩個方向（把對的判錯、把錯的判對）的誤判率、依難度分層的誤判率，都沒有人工標註可對照。

- **掛在**：[用我們的 eval 當 evaluator](https://github.com/DemianLi/nexus-agent/issues/343)
  **開工前的檢查表**。沒量就在檢查表上標「沒量」，不一律擋。
- 這件事需要人手標，所以不是 agent 能自己補上的。

## 四、量測紀律七條

這七條原在對話 agent 研究藍圖（`chat-agent-research/blueprint.md`）的第 3 節，量任何分數之前先守。下面每條的「怎麼落實」裡的 `T1-01`、`T7-08` 這類編號，指藍圖八個節點的決策卡，全文在 tag `archive/docs-2026-11` 的 [`blueprint.md`（封存）](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/chat-agent-research/blueprint.md)。文中的「README 第 N 條」指同目錄 [`README.md`（封存）](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/chat-agent-research/README.md)〈跨節點的主要發現〉的第 N 條，「第 5 節」指藍圖的第 5 節〈介面契約〉。

### 規則 1　每個分數旁邊並列一個不需要模型的平凡基準

- **規則**：任何閘門、偵測器、監控器、評審、任務成功率，都在同一份資料上並列「一律判多數類」「什麼都不做」「隨機」（以及同預算的重抽或多數決），贏不過就算沒效。
- **為什麼**：平凡解在多個節點追平或勝過被報告的方法，而原論文多半不報。IN3 的模糊判斷準確率 85.19% 低於一律判模糊的 95/108 = 87.96% [arXiv:2402.09205]；R-Judge 全部判 unsafe 的 F1 就有 69.04，11 個模型只有 GPT-4o 的 74.45 高於它 [arXiv:2401.10019]；OSWorld 一律回 FAIL 可拿 30/369 = 8.13%，26 組模型×設定只有 5 組高過 [arXiv:2404.07972]。這一條在 T1、T3、T4、T7、T8 都有獨立量到。
- **怎麼落實**：T1-01（閘門）、T3-07（監控器隨陽性比例變的指標）、T3-05（觀測改動）、T4-03（偵測器頭條數字）、T5-03（修正對重抽）、T7-01、T8-01（判定器的地板）。不同類別的地板要分開報，因為「成功條件是環境不變」的類別地板特別高。

### 規則 2　介入閘門要同時量兩個方向的錯，而且準確度不等於接上之後的淨效益

- **規則**：決定「要不要介入」的閘門（拒識、先問、觸發修正、告警），分開報兩個方向的錯（把對的攔下、把錯的放行），在含成功與失敗兩類樣本的集合上量；準確度合格之後，仍要接上實際迴圈量淨效益。
- **為什麼**：閘門的訊號普遍偏弱。Clarify When Necessary 裡六個組合各自最佳方法的 AUROC 只有 0.531–0.628 [arXiv:2311.09469]；SCORE 固定 refiner、只換驗證器，self-verifier 的增益只在 −0.3 到 +0.4 之間 [arXiv:2404.17140]；GPT-4 自己驗證時，圖著色的偽陰性率是 95.8% [arXiv:2402.08115]。只在失敗軌跡上算出的定位準確率，也不能當成偵測器可以接上觸發修正的證據。
- **怎麼落實**：T1-02、T4-02、T5-07、T5-05。偵測做得細的地方沒有接上修正、接上修正的地方偵測很粗（README 第 5 條），所以接線這一步要自己量。

### 規則 3　判分用的資訊不能進迴圈；產生行為的一方不能同時判分

- **規則**：驗收用的正解、隱藏測試、oracle 訊號，不能用來決定迴圈內的觸發、停止、挑選或回饋；訓練策略的模擬器、篩資料的評審、與策略一起更新的訊號，不能拿來選模、排名或報最終成績。用到的版本一律另列為「上限」，不當系統效果。
- **為什麼**：知道答案的一方常被放進迴圈，量到的增益有一部分只是上限（README 第 3 條）；產生行為或訓練訊號的一方常常也是判分的一方（README 第 4 條）。這兩條各橫跨六個節點。
- **怎麼落實**：T5-04、T6-01、T6-10、T4-06、T1-08、T7-05（評審與受測模型同家族時換不同家族重判）、T7-09（洩漏稽核）。每條邊的「不能傳」欄（第 5 節）把同一件事寫成介面契約。

### 規則 4　同名指標不是同一把尺：固定並記錄設定，自己重算

- **規則**：每個分數都附資料版本、評分程式版本、scaffold、成本與步數上限、模擬器與溫度、聚合方式；跨論文比較時把原始輸出收回來、用同一份評分程式重算，不拿別人自報的數字直接比。
- **為什麼**：實作、版本、施測協定或刻度一換，數字就跟著換。同一個 Gemini 2.5 Pro 在 Terminal-Bench 的四種 scaffold 之間從 15.7% 到 32.6% [arXiv:2601.11868]；WebArena 只差提示裡一句 UA hint，GPT-4 的 SR 就在 11.70% 與 14.41% 之間擺動 [arXiv:2307.13854]。
- **怎麼落實**：T2-06、T7-07、T8-04、T8-08（總分的權重要明寫）、T8-09（成本對齊）。

### 規則 5　只讀終態或最終答案的判準，要另外量漏掉多少

- **規則**：判成功的樣本另做回歸檢查與過程檢查，報「終態通過、但違反」的比例；步驟評分器直接量定位，不用重排效果代替。
- **為什麼**：只讀終態的判準看不到過程錯誤，也擋不住不作為（README 第 8 條）。τ-bench 的拒絕類任務只看終態時，do-nothing agent 在 airline 拿 38% [arXiv:2507.02825]。
- **怎麼落實**：T7-08、T8-02、T4-01、T4-05（結果成功不等於過程正確）、T3-06（離線單步分數不能當驗收）。

### 規則 6　模擬使用者是共用量具，不是真人的替身

- **規則**：換多個模擬器各跑一次並逐一報；名次效度用多個獨立系統對真人驗；模擬器自己的錯誤要和 agent 的失敗分開；不把目標答案寫進模擬器的指令。
- **為什麼**：模擬使用者是好幾個節點共用的量具，偏差沒有固定方向，效度證據也不穩（README 第 6 條）。固定 agent、只換使用者 LLM，成功率就差 8.9 個百分點 [arXiv:2601.17087]。
- **怎麼落實**：T6-02、T6-04、T6-05、T6-07、T6-09，以及 T1-08 與 T7-05 的交叉要求。

### 規則 7　重跑與不確定度：差距小於雜訊就不下結論；成本一起報

- **規則**：每個設定重跑數次、以題目為單位算區間；相鄰名次的差距落在重跑雜訊內就不下「誰比較好」的結論；成功率一律與成本並列，並對照同預算的簡單基線。
- **為什麼**：單次執行、小分母與論文內部不自洽在各節點都查得到（README 第 10 條）；成本一對齊，結論常常改變，而記帳單位各節點不同（README 第 9 條）。OSWorld 的 11.77% 對 12.17% 只差 0.40 個百分點、約 1.5 題，每題只跑一次 [arXiv:2404.07972]。
- **怎麼落實**：T7-06、T8-05、T8-06、T8-09、T5-03；T4-07（用驗證集挑輪數，報完整逐輪曲線）。

### 這七條的限制

這七條的證據是「在各節點讀過的論文裡看到的形狀」，不是對整個領域的判斷；它們告訴你怎麼量才不會看錯，沒有告訴你哪個元件最好。多數支持結果仍帶雜訊旗標，所以每條規則的數字只當量級參考。

## 附：永遠逾時的模型怎麼估時間

這一節不是「現在不建」的決定，是估時的事實。[#1251](https://github.com/DemianLi/nexus-agent/issues/1251) 把 `live-model` 的
首事件逾時 `timeoutMs` 從 90 秒放寬到 180 秒（細節見[模型連線查閱表](../reference/live-model.md#設定)），
對 `eval:compare`／`eval:survey` 碰到「端點開了線卻一個位元組都不吐」的模型有影響：

- **產品路徑**：一次呼叫最壞 180 秒 × 7 次加退避，約 22–23 分鐘（以前約 12 分鐘）。
- **eval 路徑被單次執行的時鐘 `EVAL_DEADLINE_MS`（300 秒，`compare.ts`）截斷**，所以每次執行最多 300 秒：首次嘗試等 180 秒逾時、退避 1–2 秒、
  第二次嘗試在 300 秒那條線被切掉。2026-10-09 實測：本機假端點永不回話、時鐘設 1.5 秒，這一次執行在 1.5 秒收尾、端點只收到 1 個請求，
  結果記成 `budget`（不是 `transport`，也不是逾時）。拆分之前同樣是 300 秒封頂（90 秒逾時 3 次，第 4 次被切），所以**單次執行的上限沒有變**，變的是封頂前的嘗試次數。
- **估時**：整份調查的最壞時間 ≈ 永遠逾時的候選數 × 題數 × 取樣次數 × 300 秒。CLI 沒有改時鐘的旗標；只有程式呼叫端把 `deadlineMs` 設成 `0`（不設時鐘）時，
  每次執行才會落到上面產品路徑的 22–23 分鐘。要跑 `eval:survey` 先用 `--models` 排掉已知永遠逾時的候選（名單見 `harness/apps/harness/src/eval/survey.ts` 檔頭）。
