# 發版與升級指南

版號怎麼跳、Release 怎麼跑、不相容變更怎麼寫升級指南。[`contributing.md`](contributing.md) 只留升級指南的位置，細節在這裡。

## 發版

發版分兩段：

1. **版號 PR。** 版號寫在 repo 裡，不是 CI 裡推出來的（照 dsh `scripts/release/bump.ts`）。
   先看會話日誌格式：目前的格式版本不在 `RELEASED_SESSION_FORMAT_VERSIONS` 裡，就先另開一張進 `develop` 的 PR 補清單與夾具，
   合了才往下做（照 [`session-format.ts`](../harness/packages/nexus-core/src/session-format.ts) 檔頭〈升版時要做的〉第 4 點）。
   `release:bump` 遇到這種情形會報錯，一份 manifest 都不寫。
   接著跑
   `pnpm run release:bump <patch|minor|major|x.y.z>`，它把同一個版本寫進根、`apps/*`、`harness/packages/*` 的每一份
   `package.json`（`harness/vendor/*` 跟著上游，不動）。同一張 PR 寫好這一版的說明 `docs/release-notes/v<版號>.md`
   （見下面〈發版說明〉），本機用 `git fetch --tags && python3 .github/scripts/check_release_notes.py v<版號>` 檢查。
   再開 `chore:` 的版號 PR 合進 `develop`，隨後照常 `develop → main`。
2. **發版。** 到 Actions 頁面執行 **Release** workflow，branch 選 `main` 並輸入版號（`vX.Y.Z`）。輸入值**只拿來核對**
   manifest 裡的版本，不一樣就停；這一版的說明檔不在或格式不對也停。workflow 會建置、用 `pnpm --filter @nexus/harness deploy --prod <暫存目錄>`（不帶 `--trust-lockfile`，閉包的版本跟 `pnpm-lock.yaml` 一致由安裝驗證核對，見 `harness/scripts/release/pack.ts` 檔頭）打成 `nexus-agent-<版本>-linux-x64.tar.gz`
   （主機要預裝 Node：22.19 以上的 22.x，或 24 以上（23 已 EOL，不支援），以 `package.json` 的 `engines` 為準），在 repo 外解開、用純 `node` 驗過起得來之後，自行打 tag 並建立 GitHub Release，
   把 tar.gz、SBOM（`.cdx.json`）與各自的 `.sha256` 附上（核對方式見 `docs/operations.md`〈核對安裝內容〉）。
   tar.gz 裡除了 JS 閉包，另帶 `native/` 底下四支原生執行檔（`nexus-sandbox-spawner`、`nexus-supervisor`、`nexus-host`、`nexus-composition`）與它們連進去的程式碼的授權全文（`licenses/sandbox-spawner/`）。因為 `workflow_dispatch` 限定在 `main` 執行，「從 develop 發版」在機制上不可能發生。

打包與安裝驗證在每個合進 `develop` 的 commit、改到 TypeScript 相關檔或打包讀的檔的 `develop → main` PR，以及改到打包讀的檔的功能 PR 上都會跑（`ci.yml` 的 `packed-install`），所以 Release 當天不會是第一次試。

### 版號規則

版號 `vX.Y.Z` 告訴營運者升級要不要動手改東西。

| 級別 | 1.0 之前 | 1.0 之後 | 營運者要做的 |
| --- | --- | --- | --- |
| patch（Z） | 修正、加速、純新增的功能 | 只有修正與加速 | 換上新版 |
| minor（Y） | 有升級指南、會話日誌格式升版，或完成一個 Phase | 有純新增的功能 | 1.0 之前先照升級指南改；1.0 之後換上新版 |
| major（X） | 只用在 1.0.0 | 有升級指南，或會話日誌格式升版 | 照升級指南改 |

- 同時符合多級取最高的，後面的碼歸零。
- 「有升級指南」指 `docs/upgrade-guide/v<上一個 tag>/` 底下有 `guide.md`；「純新增」照下面〈升級指南〉的範圍判。
- 1.0 之後要拿掉的東西，至少提前一個 minor 標示停用。
- 已發出的安裝檔與標籤不改，有錯就發下一版。說明的文字可以改，要 operator 說。只維護最新一版，不補舊版。
- 1.0.0 由 operator 決定，下面要全部成立：
  - 有正式環境在用；
  - 零 LangChain（[#2362](https://github.com/DemianLi/nexus-agent/issues/2362)）；
  - 零 Cordis（[#3030](https://github.com/DemianLi/nexus-agent/issues/3030)）；
  - 正式規格上的記憶體與速度量過（[#2342](https://github.com/DemianLi/nexus-agent/issues/2342)）；
  - 升級與回滾演練通過。

什麼時候該發：

| 情況 | 時機 |
| --- | --- |
| 已發出的版本會遺失資料、繞過權限或起不來，修正已合 | 立刻 |
| 下一版是 patch | 距上一版滿 14 天 |
| 下一版是 minor 或 major | 距上一版滿 28 天，或剛完成一個 Phase |
| 上一版之後只有文件、測試、重構、CI | 不發 |

- 還有開著的 `release-blocker` 卡就先解掉。
- 這些只是建議，發版要 operator 說。
- 急修：照常進 `develop`，再 `develop → main` 立刻發版，版號照上面的表判（1.0 之前，`develop` 已有升級指南就是 minor）。只發修正、不帶其他變更，現在做不到（[#4531](https://github.com/DemianLi/nexus-agent/issues/4531)）。

### 發版說明

每一版一個檔 `docs/release-notes/v<版號>.md`（[`release-notes/`](release-notes/)），它的內容原樣就是 GitHub Release 的說明，寫給使用者與管理員看。
整份 40 行以內。`##` 標題像 PR 一樣用英文，內文用中文。只有下面五個、照順序、各至多一次，不留空段落。
`Why`、`What changed`、`Verification` 一定要有，另外兩個沒內容就整段省略。沒有 `## Tradeoffs`：

| 段落 | 寫什麼 |
| --- | --- |
| `## Why` | 這版為什麼值得升級。用行內連結帶完整清單 `compare/v<上一個 tag>...v<版號>`。有 `## Blast Radius` 時，這段要提到 `Blast Radius`，提醒先看那一段 |
| `## What changed` | 最多 10 條，只寫使用者或管理員感覺得到的，一條一件事、不分行，相關的 PR 併成一條，句尾附 PR 號。重構、測試、CI、文件、撤回後重做的不寫 |
| `## Scope` | 已知問題：升上來會碰到的，附卡號 |
| `## Blast Radius` | 升級前要備份、要檢查的事。有不相容變更才寫：連到 `docs/upgrade-guide/v<上一個 tag>/` 與 [〈升級與回滾〉](operations.md#升級與回滾)。上一個 tag 有升級指南目錄時必寫 |
| `## Verification` | 實際驗過什麼、哪些沒驗到 |

行只收這幾種，其餘一律擋：上面五個標題、空行、頂格的文字行、頂格 `- ` 開頭的清單項（一層）。文字行與清單項以文字、
數字、`（「『《`、反引號或 `[` 開頭，不是有序清單。行內只有三種寫法：一對單反引號的 code；`[有字](https://…)`
（文字的限制跟一般文字一樣；網址裡沒有空白與圓括號，不加連結標題）；一般文字（不含反引號、`<>`、方括號、反斜線，不直接寫網址、不放圖片）。
指到 repo 裡的檔固定在這一版的 tag。比較連結的網址要整條相等，後面不加東西。「上一個 tag」是版本順序上比這一版小的最大 `v*` tag，預發版（`v0.7.0-rc.1`）也算。

用字規則套用在 `##` 標題以外的每一行。判之前先拿掉行內 code、連結網址、「」連同裡面的字（留給引用程式輸出）、句尾的編號：

| 規則 | 什麼會擋 |
| --- | --- |
| 一條最多三句 | 一行有四個以上的句子（以「。」分）；或一條折成兩行（文字行緊接在另一個非空、不是標題的行後面） |
| 一句最多 50 字 | 一句超過 50 個字元 |
| 一句一件事 | 出現「；」或 `;`；「：」或 `:` 不在行尾 |
| 不用內部詞 | 出現腳本 `BANNED` 裡的詞，錯誤訊息會寫該改成什麼。常見的中文剛好含到的不算（腳本 `COMMON`：直接回、繼續傳、持續傳、一起動、一起得） |
| 英文詞要登記 | 出現腳本 `ENGLISH` 以外的英文詞。版號（`v0.6.5`）不用登記。要用新的詞，在版號 PR 裡加進清單 |

格式與用字由 `.github/scripts/check_release_notes.py` 檢查：Release 在打包之前跑，目錄裡現有的每一份由 `.github/scripts` 的測試檢查。
重跑一次：`git fetch --tags && python3 .github/scripts/check_release_notes.py`。
通過只代表格式與用字，不代表內容正確或好讀。驗證版號 PR 的人要逐句拿 PR 與卡核對說明，再用沒看過程式碼的維護人員的角度讀一次。

範本（上一版 `v0.6.5`、這一版 `v0.7.0`；版號、PR 號、卡號換成實際的。沒有不相容變更就刪掉 `## Blast Radius` 整段，以及 `Why` 裡提到它的那句）：

```markdown
## Why

這版讓對話清單好整理了，也修好附件沒有提示的問題。升級前先看 Blast Radius。完整清單見[v0.6.5 到 v0.7.0 的比較](https://github.com/DemianLi/nexus-agent/compare/v0.6.5...v0.7.0)。

## What changed

- 對話清單可以依資料夾分組 (#1201, #1207)
- 修好附件超過上限時畫面沒有提示 (#1215)

## Scope

- 舊分頁要重新整理才看得到新的分組 (#1220)

## Blast Radius

- 先備份資料目錄，再照[升級指南](https://github.com/DemianLi/nexus-agent/tree/v0.7.0/docs/upgrade-guide/v0.6.5/)和[〈升級與回滾〉](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md#升級與回滾)升級。

## Verification

- 在測試機升級再退回過一次。沒有用 Docker 部署的主機試過。
```

### 升級指南

PR 標題只說做了什麼，不說營運者要改哪個設定。所以**外部看得到的不相容變更，在引入它的那張 PR 裡就寫一份升級指南**，
不留到發版前（照 dsh `AGENTS.md:11` 與 `.agents/skills/dsh-create-upgrade-guide/SKILL.md`）。

- **範圍**：升上來之後，照舊版的做法、設定或檔案，行為會變、會壞或會被拒的：
  - `serve` 與 CLI 的旗標、子命令；
  - `cordis.yml`、`cordis.serve.yml`、`--patch` 覆寫檔、變更紀錄裡的列 id 與 config 鍵、允許的值；
  - home 底下的檔與格式：`sessions/`、`attachments/`、`tool-results/`、`plugin-journal.jsonl`、`thread-organization.json`、
    `browser-session.json`、`accounts.json`、`.credentials.yaml`、`config-hash-key.json`、`.env`、`serve.lock`；
  - `@nexus/sdk` 給外部插件的面；
  - 嵌入版 `<nexus-chat>` 給宿主頁的面：屬性與 property、方法、事件與它的 `detail`、`--nexus-*` 自訂屬性
    （清單在 [`embed-chat.md`](embed-chat.md)，型別在 `web/src/app/embed/nexus-chat.d.ts`）；
  - wire 協定裡 web 以外的客戶端會用到的部分。

  web 與 harness 在同一張 PR 一起改的 wire 變更不必寫：消費者同一張都改到了，同 dsh。純新增、而且不改既有預設行為的
  旗標、鍵、插件也不必寫；出廠就掛上、會改變模型看到的內容或多打模型的插件不算純新增，要寫。
  會話日誌格式的升版紀錄在 `harness/packages/nexus-core/src/session-store.ts` 檔頭，指南只寫讀者要做的事，再連到那裡。
- **位置**：`docs/upgrade-guide/v<版號>/<item>/guide.md`。`<版號>` 是**最近一個 Release 的 tag**，也就是讀者正在跑的
  那一版；`<item>` 是 kebab-case 的變更名。每個 item 目錄只有 `guide.md` 一份。
- **維護**：下一版發出之前，最新的版本目錄描述「那一版到 `develop`」的差異。之後的 PR 再碰同一個面，就在同一張 PR
  改那份指南；變更撤回就刪掉它。撤的是唯一一份時，同一張 PR 把上一版的目錄放回來
  （從刪掉它的那個 commit 的前一個取，不是從標籤取，標籤裡那份的連結是舊的）。發版之後舊目錄凍結，新的不相容變更寫進新 tag 的目錄。一份指南不跨兩版。
- **只留最新一版**：[`upgrade-guide/`](upgrade-guide/) 底下只有一個版本目錄。發版後第一份新指南進來時，同一張 PR
  刪掉舊目錄。刪之前確認裡面每一份都在標籤裡，不在的搬進新目錄（版號 PR 合了、標籤還沒打時寫進去的就不在）。
  舊的到 Release 的標籤裡看：`v<版號>/` 在它的下一版標籤裡，`v0.6.5` 以前的全部在 `v0.7.0` 標籤。
- **格式**：frontmatter 恰好 `kind: upgrade-guide` 與一句說「什麼壞了」的 `description`；一個 `#` 標題，之後恰好
  `## 變更`、`## 遷移` 兩段。「變更」寫舊行為、新行為、誰受影響；「遷移」是編號步驟，指名檔、鍵、指令，最後一步寫
  怎麼確認改好了。
- **gate**：`.github/scripts/check_upgrade_guides.py`，跑在 `ci.yml` 的 `plan`（`.github/actions/plan-checks`，純文件 PR 也跑），檢查路徑形狀、
  版本目錄是已存在的 tag、版本目錄剛好一個、frontmatter 與段落。tag 只驗存在，不驗是不是最近一個：發版之後還寫進
  舊目錄的，gate 擋不住，要靠審查。指南裡的相對連結由 `.github/scripts/check_md_links.py` 驗（同樣跑在 `plan-checks`，
  掃進版控的每一份 `.md`，
  扣掉 [`layout.json`](layout.json) 標成夾具、授權、第三方的；目標檔要存在、`#片段` 要對到標題）。指到不進版控的 `references/` 的連結照查，CI 上沒有那份目錄，所以會紅。

有 `docs/upgrade-guide/v<上一個 tag>/` 時，下一版的說明要在 `## Blast Radius` 連到它（見上面〈發版說明〉）。升級前要備份什麼、怎麼確認、出事怎麼
退回去，見 [`docs/operations.md`](operations.md)〈升級與回滾〉。

和 dsh 不同的兩處：

- **只寫中文一份**（產品需求：本 repo 的文件只有中文）。dsh 每份有英、中兩份加配對紀錄，500 字上限只套英文；本 repo 的文件只有中文，所以只有
  `guide.md`，段落名用 dsh 中文版的「變更」「遷移」，不設字數上限（同 dsh 中文版）。
- **`<版號>` 取 tag，不取根 `package.json`**（現況做不到：manifest 的版號跟 tag 對不上）。dsh 的 `<version>` 是讀者正在跑的那一版，從根 manifest 讀；
  發版順序兩邊一樣，都是版號 commit 先合、再打 tag（dsh `scripts/release/bump.ts` 檔頭）。不同在 manifest 的值：
  本 repo 的 manifest 今天還是 `0.0.0`，跟已發出的 `v0.5.19` 對不上，照抄會把指南全寫進 `v0.0.0/`；而且版號 PR
  合進去到 Release 發出之間，manifest 已經是還沒發的那一版，這段時間合進來的 PR 會把指南放進讀者還沒在跑的目錄。
  撤除條件（兩條都成立）：根 `package.json` 的 `version` 等於最近一個 Release tag 去掉 `v`；而且「發版」寫明版號 PR
  合進去到 Release 發出之間 `develop` 不收其他 PR。
