# 提交規則

PR 標題與內文、分支、技術實現標準、ADR 與註解的規則。程式碼怎麼寫見 [standards.md](standards.md)，發版與升級指南見 [release.md](release.md)，專案怎麼跑起來見 [README.md](../../README.md)。

## 分支

```
feature/*  --squash-->  develop  --merge commit-->  main  --workflow_dispatch-->  Release
```

兩條分支都只走 PR、`gate` 綠才能合，禁止 force push 與刪除，無人可繞過；兩條都不要求 strict（落後 `develop` 的 PR 由排隊合併退回，見下）。規則快照見 [`.github/rulesets/README.md`](../../.github/rulesets/README.md)。分支命名 `<type>/<kebab-case>`，type 同 PR 標題。

feature PR 合進 `develop` 可以走排隊合併：掛 `queue` 標籤後跑 `gh workflow run queue.yml`（`pr` 留空、不帶 `--ref`），只掛標籤不會觸發。它在合併前先在 PR 的分支上跑一次完整一輪（[`post-merge.yml`](../../.github/workflows/post-merge.yml)，約 30 分鐘），綠了才合，一次只處理一張。完整一輪跑的期間 `develop` 前進了（例如有人手動合了別的 PR），它會取消那一輪、拿掉標籤並退回 PR，不自己同步也不重跑：在本機同步、push 之後再排一次。核對哪些事、什麼時候退回見 [`queue_merge.py`](../../.github/scripts/queue_merge.py)。

## PR 標題

PR 標題原封不動成為 `develop` 與 `main` 上的 commit 標題。`develop → main` 的 type 用 `release`。描述用祈使句，說「做了什麼」而不是改了哪個檔，套件名與指令名保留原文。

## PR 內文

開 PR 之前在本機查標題與內文，標題與內文的格式規則用 `-h` 看（`gh pr create --body` 不會套[範本](../../.github/pull_request_template.md)，要自己照填）：

```sh
python3 .github/scripts/check_pr.py -h
python3 .github/scripts/check_pr.py --body-file <檔> --title '<標題>'
```

`gate` 用同一支查。進 `develop` 的 PR 改內文不會自動重跑 CI：被擋後改了內文，重跑那一輪就會重驗（清 dsh 對照的 PR 會自動重跑，見〈對照 dsh〉）。進 `main` 的 PR 改內文會重跑。

script 判不了、要自己守的：

- 內文寫中文，用語照 [`GLOSSARY-MAP.md`](../../GLOSSARY-MAP.md)。
- `What changed` 放一張最小的圖（文字樹、呼叫樹或 diff 草圖）配一兩句話。
- 有技術實現就在 `Tradeoffs` 寫「對照 dsh」（見下面〈對照 dsh〉）。
- `Verification` **寫實際跑過的，沒跑過就寫沒跑過**。
- 判斷表、突變表、長輸出放 PR 留言，內文放連結。gate 要讀的內容（`## 基準檔變更`、清 dsh 對照的證據列）留在內文。
- `## 基準檔變更` 裡每個檔要寫為什麼變，基準檔才不會悄悄跟著改；script 只查有沒有點名。
- 開 PR 與每次推更新之前，對 diff 找出變更敘事的註解並刪掉（見〈註解〉），刪掉的列在 PR 的一則留言、內文連過去。

## issue 格式

issue 正文的格式由 [`check_issue.py`](../../.github/scripts/check_issue.py) 檢查，規則用 `-h` 看，開卡前用 `--body-file <檔>` 查草稿。開卡、改卡、重開時 [`issue-format.yml`](../../.github/workflows/issue-format.yml) 跑同一支，格式不對就貼 `format-invalid` 標籤並留言，改對後收掉。

## 技術實現標準

技術實現以 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）為參照：先讀懂它怎麼做、為什麼，再比過至少一種別的做法，選對 nexus 最好的；目標是超越，不是複製。原始碼 clone 在 `references/deepseek-harness`（唯讀，不進版控）。web 的 UI/UX 照 [`web-ui.md`](web-ui.md)，會動到執行語意的介面行為仍照這一節。

引用 Cordis、rutis 寫 `references/<專案>/<路徑>:<行>`，版本以 [`provenance.json`](../ownership/provenance.json) 的 `refs` 為準；新引用要用 [`check_reference_citations.py`](../../.github/scripts/check_reference_citations.py) 重跑 `--write`。

### 對照 dsh

**先讀原始碼，不要靠搜尋或記憶回答。**

1. **廣度**：找出 dsh 與 nexus 相關的符號與呼叫路徑。「沒有」「只有 N 個」這類否定宣稱要再用 grep 核對一次。
2. **深度**：對關鍵點讀原始碼，引用寫 `path:line` 並註明 SHA。說出 dsh 在解決什麼問題、付出什麼代價；講不出來，就還不能選。
3. **選**：至少比一種別的做法，用同一組標準比：正確性、失敗與恢復、效能、維護成本、nexus 的產品需求（企業內部聊天機器人、完全內網、多人共用主機、稽核、幾百人並行開發）、現有基座做不做得到。選比較好的那一個；比不出高下就照 dsh，因為它的做法已經在實際使用中驗證過。

比較結果寫在 PR 內文 `Tradeoffs` 的「對照 dsh」；符合下面 ADR 條件的寫成 ADR，「對照 dsh」只放一行連結。不寫進程式碼與註解。

**搬來的檔記在清單**：照 dsh 搬或改寫一個檔，在同一張 PR 於 [`ownership/upstream-sources.json`](../ownership/upstream-sources.json) 加一列，不在程式碼新增 dsh 對照；清掉檔頭的 dsh 對照之前，先確認那個檔在清單上。欄位與查上游改了什麼的指令見 [`ownership/README.md`](../ownership/README.md#上游出處清單)。

**清掉程式碼註解裡的 dsh 對照的 PR**（階段 1：dsh 計數下降，而且除了註解與字串內容，程式碼沒變）有三條規則，gate 會讀這張 PR 的內文（[`.github/scripts/check_dsh_cleanup.py`](../../.github/scripts/check_dsh_cleanup.py)）：

1. 帶 dsh 對照的句子預設整句刪。要留或改寫，內文逐句附 nexus 實作的 `path:line`；改寫與新增的每一句，內文都要有一列四格的表格列：`| 整句 | 位置 | path:lo-hi | 原文片段 |`。第三格要有在 head 上存在的 `path:line` 或 `path:lo-hi`（句子跨到的每一行都不算）；第四格從那幾行抄一段原文（壓掉空白、反引號、反斜線、`|`、`*` 後比對，所以斷行、縮排不用照抄，也不必抄整行）。引的範圍去掉空白、括號與標點後什麼都不剩（空行、只有 `}` 之類），或抄的片段在那幾行裡找不到，gate 就紅，錯誤訊息會寫出那幾行實際的內容。script 只證明「引的行在 head 上，而且內容是你抄的那一段」；那幾行撐不撐得起那一句，由 verifier 判。
2. 階段 1 不改段名（註解裡的 `##` 標題與表格的名稱格；含 dsh 的段名不在此限，括號裡的說明不算）。改名留給階段 2，跟所有指向它的地方同一張 PR 改。
3. 刪掉一段、一行或段名之前，找全 repo 指向它的地方；script 列出候選，每一個要在這張 PR 改掉，或在內文有一列（`| path:line | 詞 | 為什麼仍成立 |`，理由放最後一格，命中的詞與括號裡的建議不算理由）。候選有三路：消失的段名（用段名與簡寫找）；行號漂移（別處寫的 `path:line`，那幾行在 base 與 head 上內容不同，括號裡寫換算後建議改成第幾行，或說那幾行被改寫、刪掉）；這張 PR 刪過註解的檔，被別處用「檔頭」指著。行號指向帶不帶 `harness/`、`web/` 前綴、寫裸檔名都認；裸檔名或不完整的路徑在 head 上對得到不只一個檔時不列，`../` 開頭的相對寫法也認不出。「這批測試」「一樣」這類語意上的指涉 script 判不了，由 verifier 判。

本機跑 `python3 .github/scripts/check_dsh_cleanup.py` 印出第 1、3 條要填的列，貼進內文再補。補完內文不用推 commit，gate 會用新內文重判。

程式碼裡的 dsh 引用數、註解裡的變更敘事用語，與 `harness/` 下 import `@nexus/cordis*` 的 TS／JS 檔數（檔名結尾 `.test.<副檔名>`、`.fixture.<副檔名>` 的不算，`*.test.helper.ts` 照算；不含 vendor）只降不升，由 [`.github/scripts/check_ratchets.py`](../../.github/scripts/check_ratchets.py) 擋，基準在 [`.github/ratchets/`](../../.github/ratchets/)；清掉引用的 PR 要在同一張把基準調低（`python3 .github/scripts/check_ratchets.py --write`），基準不能調高。

`harness/apps/harness` 的測試要起服務時用 `startShippedServe`（[`shipped-serve.fixture.ts`](../../harness/apps/harness/src/shipped-serve.fixture.ts)），它起的是出貨的行程模式。在測試行程裡起服務的檔列在 [`.github/serve-in-process-tests.json`](../../.github/serve-in-process-tests.json)，每一檔寫理由，只能變少，由同一支檢查擋。

## 文件放哪裡

新增文件前看 [`layout.json`](../layout.json)：`places` 列每個位置的路徑樣式、種類與放什麼，`known` 是現在還沒符合的檔，只能少不能多。文件要能從根目錄的 `README.md` 沿著相對連結走到，新的操作步驟與查閱要列進[地圖](../README.md)。每種文件有行數上限，在 [`check_docs_layout.py`](../../.github/scripts/check_docs_layout.py) 的 `MAX_LINES`，超過就按主題拆成兩份。

本機檢查（只看已經 `git add` 的檔）：

```sh
python3 .github/scripts/check_docs_layout.py --base "$(git merge-base origin/develop HEAD)"
python3 .github/scripts/check_md_links.py
```

## 查 e2e 偶發紅

PR 上的 CI 只在動到 web、wire 或 serve 的登入與路由時把整組 e2e 用出貨的 per-thread 跑一次（[`plan_ci.py`](../../.github/scripts/plan_ci.py) 的 `E2E_TRIGGER_RE`），single 與 native 只在完整一輪（[`post-merge.yml`](../../.github/workflows/post-merge.yml)，排隊合併在合併前跑）跑。要在 CI 上重複跑某一支，用手動觸發的 [`e2e-manual.yml`](../../.github/workflows/e2e-manual.yml)，不改 `ci.yml`：

```sh
gh workflow run e2e-manual.yml --ref <分支> -f file=scroll-follow.e2e.ts -f repeat=10
```

`file` 是 `web/e2e/` 底下某一支 `*.e2e.ts` 的檔名，`repeat` 是 1 到 50。紅一次不停、跑滿次數，每次的結果與總數在那一輪的摘要，有任何一次紅那一輪就紅。分支上要有這支 workflow（從 `develop` 開或併過 `develop`）。跑的是行程內單一 server 的測試入口與預設的 agent loop。

## ADR

三個條件都成立才寫：**難以撤回、少了背景會讓人意外、是真的取捨過的結果**。少一個就不寫，比較留在 PR 內文。

- 全系統的決策放 [`adr/`](../adr/)，單一 app 的放 `<app>/docs/adr/`（harness 是 `harness/apps/harness/docs/adr/`）；`harness/packages/*` 的歸到根目錄。
- 檔名 `NNNN-<kebab-slug>.md`，四位數編號從 `0001` 起依序遞增、不跳號。第一行 `# <標題>`，正文一段話說清楚情境、決定與理由就夠；有價值時才加「Considered Options」與「Consequences」。位置、檔名、編號與標題行由 gate 檢查（[`.github/scripts/check_adrs.py`](../../.github/scripts/check_adrs.py)）。
- `docs/` 只寫現況；決策與取捨寫 ADR。

## 註解

註解寫 HEAD 的現況，變更的來龍去脈寫在 PR 內文，細則見 [standards.md](standards.md) 的〈註解〉。合併後 PR 內文會成為 `develop` 上的 commit 訊息。

## 外部看得到的不相容變更

在引入它的那張 PR 寫升級指南，格式與版號規則見 [release.md](release.md)。PR 內文的 `Blast Radius` 附上升級指南的路徑。
