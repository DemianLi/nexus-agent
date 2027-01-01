# nexus web 介面規格：P0 元件、設計 token、動效與無障礙

**狀態**：現行規格。還沒驗過的項目列在 §11 末尾。值或規則改了，回寫這裡。原型在 tag [`proto-375-design-language`](https://github.com/DemianLi/nexus-agent/tree/proto-375-design-language)（§10）。整體風格與參考來源的總覽在 [web-design-style.md（封存）](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/web-design-style.md)。

**用途**：這份寫明每個元件從哪裡拿、token 與動效的規則、無障礙的門檻、實作要帶的測試。怎麼切實作卡不在這份。

## 結論速查表

| 問題 | 結論 | 在 |
| --- | --- | --- |
| 誰是準的 | 理由在卡片（凍結）、現行規則在這份、數字在程式碼 | §1 |
| UI/UX 的依據 | shadcn＋Tailwind 是基底，外觀與 token 用 solid-glass（原樣 vendor＋覆寫檔）；視覺、token、動效的數值以這份標準為準；Libraries.dev 只參考元件多樣性與交互模式；dsh 只參考元件多樣性 | §3、§13 |
| 設計系統怎麼管 | 每條規則要有成文、token 或元件、會變紅的測試；token 與共用元件的增刪改要 demian 核可；先做嚴謹、再演進體驗 | §13 |
| 元件從哪裡拿 | 來自 vendor 的 solid-glass，加或更新照 vendor README 的「同步」；AI Elements 只參考清單、不用程式碼 | §4 |
| 核准與提問放哪 | **換掉輸入框**（隱藏不卸載），同時只一個面板、先來先處理 | §4.3 |
| 顏色怎麼定 | oklch 語意 token 直接寫值；色相、彩度、alpha 取 solid-glass，用 colorjs.io 解明度到 WCAG 2.x 門檻；亮暗鑑別度一樣 | §5 |
| 邊框怎麼畫 | 照 SG：面（卡片、浮層）的邊畫在陰影裡；控制項（按鈕、欄位）的細線是自己的 `border`，再疊 inset 光與投影 | §5 |
| 字型 | Geist／Geist Mono（打包 latin，等寬另加方框字元的 symbols2），等寬再退系統等寬，中文退 Noto Sans TC，**全部打包進本地** | §5 |
| 亮暗切換 | header 循環三態、預設跟系統、`localStorage`、`index.html` 內嵌腳本防閃、不裝 `next-themes` | §6 |
| 動效 | 純 CSS＋`tw-animate-css`（例外：狀態列的 SG `StatusGlyph`，§7）；封閉模式清單；進出場時長照 SG（浮層 100、tooltip 150）；reduced-motion 分模式退 | §7 |
| 無障礙 | WCAG 2.2 AA＋APG＋Base UI 內建；焦點只在會丟掉時才搬 | §8 |
| 斷點 | 1024（以下收成抽屜）；驗收 375／768／1280 | §9 |
| 原型 | 只當參考，不跑、不搬 | §10 |
| 實作必須帶的測試 | 13 條絆索 | §11 |
| 登入與登出 | 獨立的 `login.html`；失敗只有一句、429 與連不上各一句；可改用重設符記登入；中途失效導回登入頁、同帳號登回來草稿放回；登出鈕在主題鈕旁 | §15 |
| 帳號管理 | 頂列主題鈕左邊的圖示鈕，只有拿得到帳號清單的管理員看得到；對話框裡列全部帳號，操作鈕只照 serve 的 `canManage` 畫；重設符記只顯示一次 | §15 |
| 使用統計 | 頂列的圖示鈕，兩種管理員看得到，打開是蓋滿視窗的一頁，分「統計」「對話檢索」；別人的對話只能唯讀看；640 以下管理員的鈕收進「更多」 | §15 |
| MCP 連線 | 帳號管理鈕左邊的圖示鈕，只有開發者管理員、而且有宿主時看得到；對話框裡每台一列、每份連線一個狀態，開著時每 5 秒更新 | §15 |
| 模型輸出、效能、日期 | 模型的 markdown 不執行 HTML、不自動發請求；串流按幀合併、只重畫最後一段；看不到的不載、不高亮；日期照當地日曆日 | §16 |

## 1. 怎麼用這份文件

內容分三層。每層只有一個家，**同一個東西只寫在一個地方**：

| 層 | 家 | 會不會再改 |
| --- | --- | --- |
| **為什麼**（取捨、查過的事實、被否決的選項） | 各卡的結論留言 | 不會。留言是快照，改規則不回頭追改 |
| **現行規則**（要做什麼、做到哪、目標值與階梯） | 這份文件 | 規則改了就改這裡 |
| **解出來的值**（oklch 色碼、陰影疊層、alpha、對比度實測） | token 產生器與它的產物（§5） | 改了就重跑產生器 |

**數字寫不寫進這份**：看改這個數字要不要重跑產生器。不用重跑的是**決定**（圓角階梯、字級、時長、斷點、對比度目標），寫在這裡。要重跑的是**解**，不寫在這裡。

**寫法**：改這份文件照下面五條。程式碼、token、檔案的名字照原文；表格照用。

1. 一句只講一件事。
2. 規則寫成祈使句，主詞是做事的人或元件。
3. 一個意思只用一個詞。詞的意思由 [`web/GLOSSARY.md`](../../web/GLOSSARY.md) 管，這份不另列。
4. 不寫「視情況」「多半」「常常」這類含糊的詞，改寫條件、數字或例子。
5. 只寫要做什麼、誰守著（測試、護欄）。取捨與查過的事實留在卡的留言（上表第一列）。理由是用來防止改錯的，換成守著它的測試；沒有測試守著，留一句理由。

## 2. 範圍

**範圍**：inventory [§2（封存）](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/agent-ui-element-inventory.md) 的 P0 列與純前端列，也就是 §4 那張表。

**不做**（列的是最容易誤做的）：

- **P1 元件**：都已經有，見 §4.2。連線狀態在狀態列，附件在輸入框，子代理歸屬見列 15／22。
- **320px 與 1920px 以上的驗收**：只驗三個寬度（§9）。
- **Libraries.dev 的視覺複刻**、暗色專用：只當風格參考，亮暗兩套都留。
- **nexus 沒有的產品面**：設定頁、工作區挑選、dock 分割版面、右側欄裡的檔案樹與終端、語音、生圖特效。右側欄本身（一格停靠＋分頁）有，見 §9。

登入頁與改密碼（§15）不是設定頁：它們只走完登入，不放帳號資料或偏好。帳號管理（§15）也不是設定頁：它只給管理員管帳號，不放偏好。

## 3. 基底與依據

- **shadcn＋Tailwind 是基底**，外觀與設計 token 用 **[solid-glass](https://github.com/deeplethe/solid-glass)**（以下稱 SG）。
  - SG 原樣 vendor 在 `web/src/vendor/solid-glass/`。修改寫在覆寫檔：覆寫檔在 SG 之後載入、寫在 layer 外，每條修改登記在該目錄 README 的「本地修改」。取捨在 [#1468](https://github.com/DemianLi/nexus-agent/issues/1468#issuecomment-6221153573)，下面的 Q 編號都指那則留言。
  - **外觀類照 SG，機制類保留**（Q8）。SG 碰到本份 §5、§7、§8 的無障礙門檻時，照門檻（Q5）。
  - `ui/` 的元件也來自 SG。primitive 以 Base UI 為主：command 用 cmdk，toast 用 sonner，對話捲動與提問用 `@shadcn/react`。`web/src/components/ui/` 是它們的 nexus 層，轉出 vendor 的原檔（同 §14.1）。
- **視覺、設計 token、動效的數值照這份標準**（§13）。SG 是值的來源；SG 與標準不一致時照標準，用覆寫蓋掉（[#2756](https://github.com/DemianLi/nexus-agent/issues/2756#issuecomment-6880263876)）。
- **[Libraries.dev](https://github.com/Jakubantalik/Libraries.dev) 只當元件多樣性與交互模式的參考**，用在 SG 沒有定義的元件或互動上（[#1512](https://github.com/DemianLi/nexus-agent/issues/1512)）。
- **dsh 在 UI/UX 上最多只參考元件多樣性**，不寫對照 dsh 的紀錄（[contributing.md「技術實現標準」](contributing.md#技術實現標準)；全文在 §14.1）。
- **動到執行語意的仍照 dsh**。唯一寫明的例外是提問面板的 ❌（§4.3）。
- **完全內網**：字型、動效 CSS 等資源一律打包進本地，執行期不打外部 CDN。
- **瀏覽器門檻是 Baseline Widely available**：web 只用跨主流瀏覽器互通滿 30 個月的平台功能。比它新的功能只能當漸進增強，不支援時行為要一樣能用。`web/vite.config.ts` 的 `build.target` 寫這個門檻；它只把語法往下轉譯，不補平台 API 或 CSS 功能，用不用新功能靠審查判斷（[#3928](https://github.com/DemianLi/nexus-agent/issues/3928)）。
- Libraries.dev 的標題字 Saans 沒附授權，**不拿**。

## 4. 元件

### 4.1 加元件與更新

（新增自己的元件、改樣式放哪一層、用哪些值、什麼會被擋：見 [`web/COMPONENTS.md`](../../web/COMPONENTS.md)。）

- **`components/ui/` 的元件來自 vendor 的 solid-glass（§3）**。加元件、更新上游照 [vendor README](../../web/src/vendor/solid-glass/README.md) 的「清單」與「同步」（`sync.mjs`），不跑 `shadcn add`。`shadcn` 的 CLI 不加成相依。
- **`cn` 只從 `@/lib/utils` 取，自訂的字級與圓角名要登記**：見 `COMPONENTS.md`〈新增自訂 token 要登記 `cn`〉。

**AI Elements 一律不裝**（`tool`、`message`、`question`、`reasoning`…），只參考它有哪些元件。`reasoning`／`message` 會把主 chunk 拉到約 2 MB（streamdown＋mermaid，tree-shake 不掉）。

### 4.2 逐列來源

**這張表只住在這裡**（卡片留言是快照）。列號對應 inventory §2。

| 列 | 元件 | 來源 | 現有檔案 |
| --- | --- | --- | --- |
| 1 | App 殼 | SG `Sidebar` | — |
| 2 | 手機抽屜 | SG `Sheet` | — |
| 3 | 主題切換 | 自建（§6） | — |
| 6 | 會話列表 | SG `SidebarMenu*` | `features/threads/list.tsx` 留邏輯、換外殼 |
| 7 | 空白狀態 hero | SG `Empty`（靜態圖示＋標題） | — |
| 8 | 會話標頭 | 自建。標題規則在 `features/threads/title.ts`，標頭、瀏覽器分頁標題、側欄列表共用。整條會話沒有打過字時，伺服器用第一個附件的檔名當標題。網頁送出的附件沒有名字時，檔名是 `file`。之後打了字，伺服器用第一句字換掉附件標題；再之後打的字不換標題。換字不做動效 | 在 `app/App.tsx` |
| 9 | 歷史往回捲 | SG `MessageScroller`（帶 `@shadcn/react`） | — |
| 10／11 | 使用者／助理訊息 | SG `Message`＋`Bubble`。**markdown 自建**：`mdast-util-from-markdown`＋`micromark-extension-gfm`＋增量解析＋`cjkFriendlyStrong`。撞到輸出上限的那一輪，最後一則底下畫一行灰字，同「（已停止）」（`features/tool/max-tokens-view.ts`） | `features/transcript/transcript.tsx` 留（歸屬、狀態字面） |
| 12 | 推理區塊（思考過程） | solid-glass 的 `Reasoning`（vendor `components/ui/reasoning.tsx`）：套 vendor README「本地修改」第 67、68 條的 patch、第 69 條的包裝，第 63、64 條的覆寫擴到它身上。原生 `<details>`，預設收合。收合時只有標題，不摘要思考內容：想的時候寫「思考中」。只想沒說話的那一步寫「思考了 X」，X 的寫法同列 13 的兩種時間（`shared/lib/duration.ts`）。算不出秒數的寫「思考過程」：有正文的回覆（線上只有整則回覆的起訖）、缺起點或終點、起訖相同（沒記呼叫起點的舊日誌）。內文用列 10／11 那一套 markdown | `shared/blocks/reasoning-row.tsx` 留轉接 |
| 13 | 工具卡 | solid-glass 的 `StepRow`（vendor `components/ui/tool-steps.tsx`）：套 vendor README「本地修改」第 56–59 條的 patch、第 60–66 條的包裝與覆寫。`features/tool/step.ts` 把 `ToolEntry` 轉成 SG 的 `Step`，狀態收成 SG 的三態。**對話裡執行中與完成的工具是一列一句**：執行中「正在讀取 config.yml…」，完成「已讀取 config.yml」，點開才是參數與結果。時態就是狀態字。每支內建工具的字在 `features/tool/tools.ts`；不認得的工具寫「使用」加標題。計劃、提問、交付、背景委派照舊畫卡。**其餘的卡**（對話裡照舊畫卡的那幾種、等你回答、失敗、已停止、沒有執行，以及觀測分頁裡的卡）：狀態字放在列尾的 `badge`。狀態不靠顏色或動效。通用卡的參數、結果、錯誤用 SG 的結果框。MCP 工具沒有結果時，錯誤碼在 `features/tool/mcp-failure.ts` 那張表裡的，錯誤只寫第一行中文，例如「「assets」目前連不上，已試過重新連線。可以稍後再問一次。」；沒有碼的（含舊日誌）照原文。寫檔／改檔給 SG 的 `step.patch`：列上的 `+N −M` 與展開後的 `DiffView` 由 SG 畫，上限與報讀在 nexus 層（第 77–80 條）。其餘專屬呈現（列 14）、提問、交付、待辦、子代理面板畫在展開後的 children，不畫兩次。**連續完成的工具收成一列過去式的計數句**（只有一顆也收），例如「讀取了 7 個檔案、寫入了 1 個檔案」。用 SG 的 `StepGroup`（工具段，`features/transcript/tool-run.tsx`）；只有一顆時是 `StepRow` 包 `StepList`。段收著時那一列帶整段的 `+N −M`；打開是每顆一列，加上夾在中間的思考。**兩種時間**（寫法在 `shared/lib/duration.ts` 一處，觀測分頁共用：不足一秒寫 `N ms`，其餘照狀態列經過時間的整秒寫法）：展開後每顆「已…」那一列尾寫「執行 X」，從核准通過（沒經核准就是開始）算到收尾，等人核准的那段不算（`features/tool/exec-time.ts`）。收著那一列在計數句後面接「，活動用時 X」：段內思考條目的起訖與每顆工具的執行區間做聯集，平行重疊只算一次，中間的空檔不算（`runActivityMs`）。缺時刻或起訖相同的那一則不算，一則都算不了就不寫。兩種都在列定了之後才出現，字是按鈕名稱的一部分，不會每秒變。思考條目的起點即時是第一個字、重新整理後是模型呼叫開始，所以重新整理後活動用時可能變長。沒有狀態圖示、邊框光、外框卡片 | `features/tool/card.tsx`、`features/tool/exec-time.ts`、`features/transcript/tool-run.tsx`、`features/transcript/tool-runs.ts` |
| 14 | 工具專屬呈現 | 自建：依工具名分類（`classifyTool`），通用卡兜底；分哪幾類照 nexus 實際的工具名定。讀檔卡的高亮用 `shiki/core`（ts／bash／json 靜態載入，其餘 `import()`），數學用 `katex`。通用卡的參數是 SG 結果框裡的純文字，不上色。寫檔／改檔的 diff 是 SG 的 `DiffView`（轉換在 `shared/lib/tool-diff.ts`，見列 13） | `features/tool/result.tsx`、`shared/lib/tool-diff.ts` |
| 15／22 | 子代理歸屬、決定紀錄 | 自建＋SG `Badge` | 在 `features/transcript/transcript.tsx` |
| 21 | 核准 | 自建，`Surface`＋SG `Button`、`Collapsible`，換掉輸入框（§4.3） | `features/approval/card.tsx` 留邏輯 |
| 23 | 提問 | SG `Questionnaire`＋§4.3 的補件 | — |
| — | 上一次的結果不明 | 自建，`Surface`＋SG `Button`，換掉輸入框（§4.3）。後端還不會送（[#4316](https://github.com/DemianLi/nexus-agent/issues/4316)） | `features/approval/unknown-outcome-card.tsx` |
| 24 | 計劃審核 | 自建，`Surface`＋SG `Button`，換掉輸入框。全文開在右側欄的「計劃」分頁，markdown 用列 10／11 那一套。對話裡的計劃卡放在 `exit_plan_mode` 工具卡的位置（§4.3） | `features/plan/review.tsx`、`features/plan/preview-tab.tsx`、`features/plan/review-view.ts` |
| 26 | 輸入框 | solid-glass 的 `Composer`（vendor `components/ui/composer.tsx`），套 vendor README「本地修改」第 28、29、32、33 條的 patch。`/` 與 @ 選單、附件、`@子代理` 標記由 nexus 從外面接（`leading`、`above`、外層 `div` 的 capture 階段攔鍵）。主按鈕照 dsh `InputBar`：跑著而且草稿空（或送不出）時是停止，有草稿時是送出；名稱說出這次是排隊還是插話（`features/composer/submit-mode.ts`）。斷線時沒有停止。輸入框底下一列是 SG 的 `ComposerFooter`：左邊權限，右邊模型與推理強度，都是 SG 的 `ComposerPick`（下拉選單；鎖住時 `aria-disabled`，聚焦得到）。最右邊是 SG 的 `ContextRing`（用量環，套第 34 條；色階 70% 琥珀、90% destructive，壓回 status token） | `features/composer/composer.tsx`（App 組裝在 `app/App.tsx`） |
| 27 | slash 選單 | SG `Command` | 在 `features/composer/composer.tsx` |
| 28 | `@` 引用 | SG `Command`，跟 slash 選單共用同一顆 popover。觸發、插入、非同步狀態照 dsh（§4.4） | `shared/lib/file-mention.ts`、`shared/lib/session-mention.ts`、`features/composer/mention-menu.ts`、`features/transcript/session-reference.tsx`、在 `features/composer/composer.tsx` |
| 29 | 送出佇列 | 自建，SG `Collapsible`＋`Button`＋`Textarea`。行為照 dsh `QueueDock`：一件直接畫，兩件以上收合；就地改、刪與插話。插話鈕只在這一輪跑著時按得動；按下去那一則離開佇列，改畫在對話尾端。新項目撐過 200ms 才畫，只淡入淡出，不 stagger。位置在待辦面板下、換手區外；停在核准點時照樣看得到。**插話**：跑著時 Cmd/Ctrl+Enter 送插話，Enter 與送出鈕照舊排隊。這照 dsh 的預設；dsh 讓 Enter 改成插話的偏好設定沒做。送出提示跟著換。提示只給報讀：sr-only，掛在輸入框的 `aria-describedby`，畫面上不畫；看畫面的人因此看不到加速鍵那一句。排著的插話不進佇列，照 dsh 畫在對話尾端：淡一階，底下一句「插話・下一步送進模型」。這一輪停了就改說「下一輪送進模型」，harness 留到下一輪的第一次模型呼叫才領。被領走時同一格換成人的話。**草稿空白時 Cmd/Ctrl+Enter 把排著的全部改成插話**（照 dsh `steerQueue`）：照排的先後一件一件送，碰到「不收了」或「不在隊裡」就靜靜停。輸入框提示字跟著換 | `features/queue/dock.tsx`、`features/composer/submit-mode.ts`、`features/queue/steer-view.ts`、`features/queue/steer-queue.ts` |
| 31 | 狀態列 | 擺在輸入框（或待決面板）的上緣。執行中那一列是 SG 的 `TurnStatus`＋`StatusGlyph`（vendor 原樣加 patch `0022`、`0023`）；其他支自建 | `features/status/line.tsx` 留（live region 與轉接層） |
| 33 | 還沒連上的 MCP 服務 | 自建一行：`Surface tone="docked"`＋`text-tip`，版型同封存橫幅。輸入框與狀態列上方、不在對話流裡。`role="group"`、名稱就是那一句，不開 live region。多台寫成一行、換行不截斷。主畫面上已封存不畫；嵌入版讀不到封存狀態，在主畫面封存的嵌入對話照畫。資料是投影 `mcp-waiting` | `features/status/mcp-waiting-line.tsx` |
| 35 | 讚踩＋回饋框 | 框換 SG `Dialog`，表單邏輯留；讚踩按鈕留在 `features/transcript/transcript.tsx` | `features/feedback/dialog.tsx` 換外殼 |
| 36 | Toast | SG `Toaster`（`sonner.tsx`）。`theme` 由呼叫端給，不靠 `next-themes`（vendor README 第 49、50 條） | — |
| — | 頂列的資訊與用量鈕 | SG `Popover`。收著寫總量（Coins 圖示），名稱「這條對話的資訊與用量：…，點開看明細」，popover 叫「這條對話的資訊與用量」。點開由上而下：「這條對話」區塊（Session ID 配共用的複製鈕、建立時間、工作目錄。後兩格來自列表那一列的 `ThreadSummary.createdAt`／`cwd`。這一頁新開的那條不在清單上，打開時照 id 補抓一次（`features/cost/use-session-identity.ts`）。舊 server 沒送就不畫那一列）、累計總數、「到成本分頁」。不放逐項用量與金額；還沒有用量時整顆不畫 | `features/cost/session-usage.tsx`、`features/cost/use-session-identity.ts`、`shared/lib/usage-view.ts` |

**訊息太長被拒**（[#4341](https://github.com/DemianLi/nexus-agent/issues/4341)、[#4346](https://github.com/DemianLi/nexus-agent/issues/4346)）：對主對話或背景子代理說的話被伺服器以 `message-too-large: …` 拒收時，畫面上換成「這則訊息有 N 字，超過上限 M 字。請刪短，或拆成幾則再送。」，代碼不出現。N、M 取自伺服器的訊息，web 不另寫上限；訊息的形狀對不上時只拿掉代碼、其餘照原句。送出與插話走「這一句沒送出去」那一條（嵌入版講在輸入框底下），改排隊裡的那一件走停靠列的錯誤提示，斜線命令接著送的話太長時走狀態列，命令帶了附件時也走「這一句沒送出去」那一條，對子代理說的話走委派卡裡輸入框底下那一行。換字只在 `shared/connection/send-rejection.ts` 一份。

### 4.3 核准與提問

出處：[核准與提問](https://github.com/DemianLi/nexus-agent/issues/376#issuecomment-5709355235)、[無障礙](https://github.com/DemianLi/nexus-agent/issues/384#issuecomment-5719457797)。

- **每一種都換掉輸入框**。輸入框用 `hidden`＋`inert` 隱藏，**不卸載**：卸載會丟草稿。
- **同時只一個面板、先來先處理**。面板名稱帶跨面板進度「（1／2）」。是不是同一張卡看中斷 id 加種類：同一個 id 換了種類、或結果不明換了問題編號，照換一張卡處理。
- **核准面板**：只有允許／不允許。沒有 ❌、沒有停止、不可收起。允許的決定交集為空時，才顯示原因、摺疊原始中斷、出現「停止這一輪」：送出不在清單上的決定會讓基座拋錯。
- **提問面板**：
  - 每題有選項時附一列「輸入你的答案」。單選填字就取代選項，多選時兩者並存。
  - 可收起；可上下題；送出前可回頭改。
  - 單選自動跳下一題，**只認指標選取**（§8）。
  - 題目帶 `detail` 時，在題目下、選項前畫成 markdown（同 dsh）。
  - 認得的計劃審核走下面〈計劃審核〉的面板；認不出來的照一般提問畫。
- **提問的 ❌＝停止這一輪，拿掉「放棄整組」**。這是**寫明的例外**：dsh 的取消是放棄後這一輪繼續；我們表達得出來，demian 選擇不讓模型接著猜。停止後那張提問工具卡直接展開，列出題目與選項，標「已停止，請直接打字回覆」。
- **面板的高度**：
  - 核准卡「要執行的內容」上限 `40cqb`。嵌入版的宿主頁可以用 `--nexus-approval-max-height` 換，下限 `min(40cqb, 6rem)`。
  - 提問面板上限 `55cqb`。
  - 獨立頁面退回視窗高。嵌入版看元件高，對話區至少留 120px（根字級 16px 時）。
  - 放不下時面板跟著縮，內容在裡面捲，按鈕列看得到。框矮到名稱列與按鈕列都放不下時，整個面板在原地捲得到按鈕（`web/e2e/embed.e2e.ts`）。
  - 提問面板的捲動區底部讓出釘住那一列的高度加 8px（`scroll-padding-bottom`，`ResizeObserver` 量，寬度折行、有沒有「拒絕／取消」都跟著變），鍵盤走到的控制項不停在那一列底下。8px 是焦點外框的 2px 寬＋2px offset＋選項列的 1px 邊框再往上取整。`web/guard/guard-tools.test.ts` 守著。
- **上一次的結果不明**（[#4801](https://github.com/DemianLi/nexus-agent/issues/4801)）：名稱列與狀態列寫「上一次的結果不明」。不可收起、沒有 ❌、Esc 不做事。
  - 先寫舊的那幾筆（工具、什麼時候、為什麼不明、哪個子代理做的、參數），再寫眼前要做的（工具、參數）。整塊在一個可捲、鍵盤進得去的區裡，上限 `40cqb`。參數被截短要寫出來。
  - 按鈕固定順序「已經完成，繼續」「再做一次」「停在這裡」，三個一樣重、不預選，窄畫面換行。一筆時固定在可捲區下面；好幾筆時跟著各自那一筆，報讀名稱帶「第 N 筆：工具名」。
  - 按鈕上面寫清楚後果，照舊的那筆與眼前這筆是不是同一個工具分。讀不到的紀錄寫「這個子代理的紀錄讀不到，不知道它做過什麼」，不給「再做一次」。
  - 選完最後一筆就送出，之前可以改；任何一筆選「停在這裡」立刻送出，沒選的填「停在這裡」。
  - **伺服器收下才收卡**（核准與提問是送出當下就收）。送出中按鈕 `aria-disabled`、焦點留著；失敗解鎖、選過的還在、寫原因。伺服器回 `interrupt_already_answered`：說「已經有人答了」，卡還在就用它帶回來的選擇重送一次。卡還在時卡上寫這一句；另外獨立頁面用 toast、嵌入版寫在輸入框底下。
- **答完**：`ask_user_question` 的工具卡上列「問題 → 回答」，按 id 配對；配不起來退成「已回答 N 題」。
- **計劃審核**：見下一節。
- **`questionnaire` 在 SG 的 primitive 之上補這些**：
  - 自由作答列、單選自動跳、數字快捷鍵、❌ 的位置、跨面板進度、收起／展開。
  - 中文進度：primitive 寫死 `Question ${n} of ${total}`。看得到的是一題一格；進度條的中文只在 `aria-valuetext`。
  - 真的渲染 `QuestionnaireError`，給中文訊息。
  - legend 前的 sr-only 題號。

#### 計劃審核

出處：[#654](https://github.com/DemianLi/nexus-agent/issues/654)。行為照 dsh `477b4f4`：`ui-user-questions` 的 `planReviewOf`、`PlanReviewPanel`，`ui-plan` 的 `plan.ts`、`PlanCard.tsx`（`PlanReviewOpen`）。

- **認得意圖才接管**。條件全部成立才算：恰好一題、`intent.kind` 是 `plan-review`、帶 `detail`、不是複選、選項至多兩個、其中一個的標籤等於 `intent.approve`。有一條不成立就照一般提問。
- **面板**：
  - 名稱「計劃待審」＋跨面板進度。
  - 計劃標題：第一個 `# ` 標題的純文字，沒有就寫「計劃」。
  - 第一段的純文字摘要（截兩行）＋「查看全文」。
  - 兩顆鈕：「要求修改」次要樣式在左，「同意執行」主要樣式在右。
  - 跟核准面板一樣：不可收起、沒有 ❌、Esc 不做事、沒有數字鍵。
- **「同意執行」** 用 `intent.approve` 指名的標籤回答，不寫死字面。
- **「要求修改」** 關掉這一題（送 `cancelled`，dsh 的 `ASK_CANCELLED`）。**這一輪不停**：模型收到「停在這裡等使用者的訊息」。面板收掉，焦點回到輸入框，人打的意見照常送（跑著時排進佇列）。它不是一般提問那顆 ❌（那顆停止這一輪）。
- **全文**：
  - 開在右側欄的「計劃」分頁。一份計劃一個分頁，以工具呼叫 id 為鍵；面板與計劃卡打開同一個分頁。
  - 內容讀對話裡那一份。還沒載入到那一段時，分頁講一聲。
  - 1024 以上：待審時自動停靠一次，焦點不動。同一份只自動開一次（記在 `localStorage`，重新整理後不再開）；人關掉就不再彈。
  - 1024 以下：不自動開，按「查看全文」才全螢幕打開。
- **計劃卡**：放在 `exit_plan_mode` 那張工具卡的位置，跟面板同一套版型，多一顆結果 chip（已同意／要求修改／停止，決定紀錄的樣式）。還在等的、在問人之前就被擋掉的，沒有 chip。沒有 `# ` 標題、參數解不開的，照通用工具卡（同 dsh `submittedPlan`）。
- **結果讀工具卡的結果**，不讀本地那則回答：
  - 工具跑完＝同意。
  - 關掉審核、選了「繼續規劃」、改路由之前的閘門拒絕＝要求修改。
  - 收回的那一句＝停止。
  - 即時與重播同一串，所以重新整理、別的分頁、舊會話都讀得到。
- **跟 dsh 不同的地方**（UI/UX 不在 dsh 規則範圍）：
  - 計劃卡不是 dsh 那種輪尾的文件卡，跟面板同一套、放在原位。
  - 多一顆結果 chip。
  - 自動打開的紀錄：dsh 只放記憶體，我們記進 `localStorage`，重新整理後不再開。

### 4.4 `@` 引用

出處：[#653](https://github.com/DemianLi/nexus-agent/issues/653)（純文字、只列檔案與資料夾、沒有 `--workspace` 就沒有選單、不做 chip、泡泡原樣顯示）。行為照 dsh `477b4f4`：`file-reference/src/grammar.ts`、`ui-input-trigger/src/core/`（`detect.ts`、`menu.ts`、`controller.ts`）、`ui-reference`。

- **觸發**：
  - `@` 只在字首或空白後面才算。`a@b`、`user@host`、全形 `＠` 不開選單。
  - `@"` 開頭的可以跨空白。
  - **先判 `@` 再判 `/`**：`@/` 是路徑，不是命令。
- **插入的字**：
  - `@/src/a.ts` 後面加一個空白；資料夾補結尾 `/`；有空白就用 `@"/a b.md"`。
  - 路徑有雙引號或控制字元時寫不回草稿，那一列不列。
  - 送出時照舊修掉頭尾空白，`@path` 原樣送，模型自己用讀檔工具去讀。
- **鍵盤**（dsh `arbitrate`）：
  - 上下選；Enter 選定。
  - Tab：資料夾往下鑽（換上 `@/dir/`、選單留著、查下一層）；檔案就是選定。
  - Esc 或 Shift+Tab 收起；同一段不再自己跳出來。
  - 組字中所有鍵都不歸選單。
- **非同步**（dsh `menuReduce`）：
  - 每次查詢一個號；號不對的結果丟掉。
  - 查詢變了先留著舊列。**還沒回來時舊列選不到**：這時 Enter／Tab 被選單吃掉，不選也不送。
  - 一列都沒有時畫骨架，這時 Enter 照常送出。
  - 回來是空的或失敗就收起。
  - 伺服器回「沒有工作區」就記住，之後一律不開。
- **畫面取捨**（UI/UX 不在 dsh 規則範圍）：
  - **第一次回來之前不畫**（dsh 先畫骨架）：回來之前分不出有沒有工作區；先畫的話，沒有工作區時打 `@` 會閃一下。
  - **不做 chip**：dsh 選定之後是一顆 chip，我們換成純文字。引號形式的資料夾，選定時收掉引號，往下鑽時留著開口。
  - **不畫麵包屑**：dsh 往下鑽之後在上方畫麵包屑、列裡不再寫父目錄；我們每一列都寫父目錄。
- **會話與子代理**（[#713](https://github.com/DemianLi/nexus-agent/issues/713)）：同一個 `@` 選單分三段：檔案、會話、子代理（有 `parentSessionId` 的算子代理）。只有檔案時不畫段標題。
  - **問法**：打普通的字時，檔案與會話一起問；`@/…`（路徑）與 `@"…`（有空白的路徑）只問檔案。每打一個字，兩邊的上一次查詢都取消。
  - **兩個來源各回各的**：先回來的先畫，檔案不等會話（會話是跨專案冷讀，比較慢）。後回來的併進去，選中的那一列跟著自己走。可不可用**按來源記**：沒有工作區只關掉檔案，沒接落盤只關掉會話，**兩個都不可用才整個不開**。
  - **列**：會話寫標題，別的專案後面加目錄名。子代理寫「屬於 <母會話標題>」，不畫 id。候選內容（列全部、同工作區排前、最多 50、不搜內文）由伺服器決定，照 dsh。
  - **插入**：選定時把 `@…` 那一段換成伺服器編好的 `@[標題](nexus-session:…)`，加一個空白。**原樣插、不自己改寫**（不做標籤）。Tab 對會話也是選定，沒有往下鑽。草稿、送出、排隊、重新編輯看到的都是這段完整文字。選好的整段貼著游標時，不算在打 `@`。
  - **還沒被領走的話仍是原文**（`inbox` 的 `items`、`nextStep`）：停靠列的預覽與待送插話泡泡把引用換成 `@標題` 再畫（`mentionDisplayText`）；編輯框拿原文。
  - **被領走之後**：伺服器已把引用換成 `@標題`，並帶 `references`（即時走 `inbox` 的 `claimed`，歷史走人話 `message-start`）。泡泡把那一段畫成引用 `@標題`，可見文字就是 `@標題`。點得開的是一直帶 brand 色底線的連結；點不開的是粗一點的字。**清單上有的會話（同專案的主會話）點了切過去**；別的專案與子代理只顯示，因為 serve 綁在一個工作目錄上，切不過去。
  - **被拒絕**（引用太多、引用自己、網址壞、沒接落盤）：伺服器回 `invalid_argument`，訊息開頭帶 `SESSION_REFERENCE_*`。送出時走原本的「這一句沒送出去」提示，草稿放回去；改排隊裡的那一件時走停靠列的錯誤提示。
- **還沒做**：skill 來源；標籤（chip 進輸入框）。

### 4.5 觀測分頁的版面與執行時間線

[#3944](https://github.com/DemianLi/nexus-agent/issues/3944)。數字的來源與口徑在[成本與觀測分頁查閱表](../reference/usage-pages.md)，這裡只寫畫法。時間一律用 `durationText`、`clockText`（`features/trace/trajectory-view.ts`）。

- **版面**（`features/trace/panel.tsx`、`groups.tsx`、`turn-head.tsx`）：由上到下是最新一輪（展開）、「更早」（由新到舊，一輪一列）、只有摘要的摺疊區、「整條對話」一行、「事件」區。各區寫什麼在[查閱表](../reference/usage-pages.md)。
  - **最新一輪**：小字寫第幾輪與時刻、右邊是狀態膠囊；開這一輪的那句話用 `text-body`、最多兩行；三個主數字用 `text-stat`，工具失敗不是 0 用 `destructive`。還在跑或停下來等人時，耗時跟時間線用同一個終點。按下核准到續接的輪進投影之前，這一輪仍算進行中。
  - **更早的一列**：`RowTrigger`（`fit="bare"`，至少 44px 高）加 `Chevron`，包在 `h3` 裡（「更早」是 `h2`）；沒有正常完成才畫狀態膠囊。
  - **讀者那一行**（`features/trace/use-reading-line.ts`）：面板關掉瀏覽器的 scroll anchoring（捲到最上面時它不作用），每次內容高度改變都自己把那一行停在原位；內容比面板短時在尾端墊高度，用不到就收掉。
  - **「整條對話」**（`features/trace/overview-view.tsx`）：`text-tip` 一行，拿不到的不寫、不補 0。不放 token。
- **時間線**（`features/trace/timeline-view.tsx`）：每組標頭下面直接畫，沒有收合鈕。只有細節已載入、而且至少有一段的組畫；只有摘要的組與沒有任何段的組不畫。
  - **軸**：一輪自己一條，從這一輪開始到結束。還在跑或停下來等人（核准或問答）的輪畫到 server 時鐘的現在，每秒換一次，只有那一輪重畫；還沒有 server 時鐘的樣本、或收尾了卻沒記輪尾時，畫到這一輪已知的最後一個時刻。
  - **分類**：只分「模型」（每次呼叫一段，加重試前的等待）、「工具」、有核准時多一類「等核准」。同一類裡重疊的段上下疊開，每一層高 24px、不另寫名字；背景子代理的派送工具也算工具。還沒收的段畫到軸尾。核准還沒決定時，被問的工具還沒開始執行：「等核准」從中斷起算往前走，那個工具不畫長條，決定之後照它真正開始的時刻畫。排法是 `features/trace/timeline.ts` 的純函式。
  - **秒數**：每一類左邊寫名稱與秒數。秒數是這一類長條實際蓋住的時間（聯集），同時跑的只算一次；模型那一類扣掉重試前的等待；還沒收的段算到軸尾。不足 10 秒寫到一位小數。這一輪有摺掉的呼叫時寫「下限 …」。
  - **名稱**：工具一律用 `toolTitle`（長條名稱、圖下那一行、按鈕名稱）。
  - **樣式**：只用現有的 token，不新增色票。模型呼叫 `status-done`、中止 `status-running`、等核准 `status-interrupted`、工具 `brand`、失敗 `destructive`、重試前的等待是虛線框。失敗與中止另外疊一層斜紋；圖下的圖例只列失敗、中止、重試前的等待，這張圖用到才列。類的名稱寫在左邊，不只靠顏色。
  - **互動**：點一段就捲到下面對應的那一列（重試前的等待捲到它那次模型呼叫的列），並沿用「看這一輪」的 `data-revealed` 高亮 3 秒（`features/trace/row-flash.ts`）。工具那一列沒載入時，改捲到它所屬的模型呼叫列；歸不到呼叫的工具沒有這一步。滑過或聚焦一段時其他段淡掉，圖下一行寫這一段的起訖、名稱、耗時與狀態。不接滾輪，不做縮放與平移。
  - **無障礙**：圖是 `role="group"`，名稱是一句總結（第幾輪、幾次模型呼叫、幾個工具；有核准才寫幾次等核准，有工具才寫最久的那一個）。每一段是一顆按鈕，名稱寫起訖、名稱、耗時與狀態；按鈕本身透明、至少 24×24（WCAG 2.2 的 2.5.8），看得到的條在按鈕裡、照真實起訖畫。同一層裡相距不到 24px 的段，點擊區會疊在一起，後畫的蓋在上面。整張圖只有一個 Tab 停點（roving tabindex），方向鍵與 Home、End 在段之間移動，Enter 同點擊。圖下那一行對報讀器隱藏，因為按鈕名稱已經帶同一句；圖例也對報讀器隱藏。
  - **步驟**：重試併在它那次模型呼叫的列，收著寫「重試 N 次」，點開寫每一次的原因與等了幾秒。模型名稱、時刻、單次呼叫的 token 在展開區。「在對話中查看」在能點開的列收進展開區，不能點開的列（決定、收尾之類）留在右邊。失敗的步驟是紅色並寫出「失敗」。

### 4.6 成本分頁的畫法

分頁在 `features/cost/`，每個數字的口徑見[查閱表](../reference/usage-pages.md)。由上到下四區，區段標題用 `text-ui`。

- **總用量**：主數字用 `text-stat`。比例條跟用量環浮層共用 `ContextBar`（`context-bar.tsx`），只差傳進去的段。輸入 `status-done`、快取讀 `status-done` 80%、快取寫 `foreground`、輸出 `muted-foreground`。不用 `brand`。每一段底下有文字列，不只靠顏色。
- **每一輪**：一輪一列，整列是 `RowTrigger`，右邊 `Chevron`，1024 以下高度至少 44px。上排是「第 N 輪」、那句話（一行，放不下截斷）、狀態、token、百分比；下排是長條。明細收著。
- **子代理**與**更多**：同一種可點開的列。說明文字收在「數字怎麼算」裡，不常駐。

## 5. 設計 token

出處：[設計 token 定稿](https://github.com/DemianLi/nexus-agent/issues/377#issuecomment-5717372498)；顏色、字型、圓角見 [#1468](https://github.com/DemianLi/nexus-agent/issues/1468#issuecomment-6221153573)（Q5、Q6、Q8、Q10）與 [#1512](https://github.com/DemianLi/nexus-agent/issues/1512)。**色碼與完整對比度表不在這裡**，在 `web/tokengen/token-table.md` 與 `web/src/styles/tokens.generated.css`。產生器是 `web/tokengen/generate.mjs`，跑 `pnpm --filter @nexus/web tokens:gen`。

**顏色**
- 全部用 oklch。**語意 token 直接寫值**，不另建色板層；`--sidebar-*` 也寫 oklch 值。
- `--primary` **無彩**。`--brand` **只**用在連結、info、核准與提問面板的邊框光。error 沿用 `--destructive`。
- **帶色相的 token 都是 SG 自己就有的**：`--brand`、`--brand-muted`、`--success`、`--destructive`、`--status-*`，都在 `web/src/vendor/solid-glass/solid-glass.css` 的亮、暗兩組。以 SG 的值為輸入，照下面的目標解；不刪它們。用量環 70% 以下是 `--status-done`（vendor README 本地修改第 37 條）。
- nexus 另加、SG 沒有的名字：`--beam-*`（`styles/theme.css`）、`--scrollbar-thumb`（產生器解，見下面「對比度目標」）。
- **「需要你處理」那一色是 SG 的 `--status-interrupted`**（Q14）。產生器另外要求它疊在 stage 上也過 4.5。
- **可點的小面用 SG 的面**：平常是 `--muted`。滑鼠移上去與按著是同一階：照 SG ghost 用 `--hover`，字換成 foreground。選中用 SG 的 `.glass-chosen`。
- **內層底 stage 用 SG 的 `--hover-faint`**：
  - 加一圈 `--border` 的內框線（`inset 0 0 0 1px`），不用 `.glass-panel`。
  - 疊在卡片上的鑑別度不低於 1.05；亮暗差照表面的 ≤ 0.05。
  - 畫在上面的字（foreground、次要字、brand、link、destructive、success、status-interrupted），疊在每一疊頁面與每一疊卡片上都過 4.5。產生器對 brand、link、destructive、success、status-interrupted 套這條（解出的值見 `web/tokengen/token-table.md`）；foreground 與次要字由 `tokens-contrast.test.ts` 檢查。
  - 提問面板裡釘在捲動區底部的那一列要不透明，畫成 hover-faint 疊卡片、疊底色的同一疊。

**對比度目標**（WCAG 2.x；產生器用 colorjs.io 逐對解，不再用 Leonardo）
- **輸入是 SG 的值**（Q10）：
  - 色相、彩度、alpha 照 SG；彩度收進 sRGB；只解明度，步長 0.001。
  - SG 原值已經達標的，原樣留。
  - 唯一的例外是暗色 `--destructive`：照 SG 原值，不收進 sRGB。
  - 逐值的 SG 原值與產物在 `web/tokengen/token-table.md`。
- 文字 ≥ 4.5，非文字 ≥ 3（SC 1.4.11）。
- 狀態色對**底色** **5.2**。這是產生器的解目標，讓暗色狀態色對卡片仍過 4.5；SG 的 `--status-*` 也套。
- brand 在亮色底色上 ≥ 4.5（Q5）。
- **表面的亮暗鑑別度**：卡片、細線、側欄、`--muted` 這些面對底色的對比，亮色與暗色相差 ≤ 0.05；不到就只調亮色的明度（Q5）。表面只疊在底色上算。文字與狀態色的對比疊在每一個底色與漸層停點上算，取最差的。
- **不透明的退路一樣要過**：`prefers-reduced-transparency: reduce` 與 `<html data-glass="opaque">` 下，面換成不透明，對比與表面差照同一組目標量（Q7）。
- **亮暗鑑別度一樣**：兩主題共用一組目標，取兩主題較強者。
- **已達標的對要維持達標**。可點的小面上的字（`--muted` 上的次要字、`--hover` 上的 foreground）與 `status-interrupted` 都過 4.5，沒有例外。
- **捲軸 thumb `--scrollbar-thumb`**：
  - 非文字 ≥ 3。對捲動區會在的每個面取最差的：頁面（含漸層停點）、卡片、側欄、浮層、`--panel`、`--muted`、stage；muted、panel、stage 也疊在卡片上算；不透明的退路也算。
  - 色相、彩度照 `--border`，只解明度。`--border` 帶 alpha，任何明度都到不了 3，所以 thumb 不透明。起點是 `--border` 疊在底色上的明度，停在第一個達標的值。
  - `tokens-contrast.test.ts` 從 cascade 讀捲軸實際用的 token 來量。
- 不用 APCA（2023-07 已從 WCAG 3 草稿移除）。人工抽驗用 Vispero Colour Contrast Analyser；CI 用 colorjs.io 重算（§11）。

**形狀**
- 圓角照 SG 的階梯，不重綁（Q8）：
  - `--radius` 14px。`sm`／`md`／`lg`／`xl`／`2xl`／`3xl`／`4xl` 是它的 0.6／0.8／1／1.4／1.8／2.2／2.6 倍。
  - 控制項寫 `rounded-lg` 時，改用小一階的 `--radius-control`（11.2px，`solid-glass.css`）。
  - 按鈕的圓角照 vendor 原文（`web/src/vendor/solid-glass/components/ui/button.tsx`），不是 `rounded-full`。
  - 不用 superellipse。
- 列的圓角 `--radius-row` 是 SG 的 `3xl` 減 4px（`index.css`）。它是 nexus 新增的，不是改 SG。
- **邊緣照 SG 的畫法**（Q8 外觀照 SG，#1512；以 `solid-glass.css` 實際的寫法為準）。亮暗用同一組結構，只換 token 值；所以暗色也是外環＋投影，不是 inset 疊層。
  - **面**（`.bg-card`、`.glass-panel`、`.bg-popover`）：**邊畫在陰影裡**，`border` 歸零。由內到外：頂上一條光 `inset 0 1px 0 --glass-rim`、`inset 0 0 0 1px --glass-inner`、外側細線 `0 0 0 1px --glass-edge`（浮層用 `--popover-edge`）、貼地 `0 1px 2px --glass-contact`、投影 `0 12px 32px -14px --glass-shade`。浮層把投影換成 `0 24px 60px -18px --glass-shade` 加 `0 6px 16px -6px --glass-lift`。側欄只有 inset 線。
  - **控制項**（主按鈕、outline／secondary 按鈕、欄位、沒有底色的裸框）：**細線就是元素自己的 `border`**（`--border`、`--glass-edge`、`--field-edge`），同一個元素再疊 inset 光與貼地投影。所以「同一元素不同時用 `border` 與陰影」只對面成立，對控制項不成立。
  - `border-shadow.test.ts` 量元件原始碼的 className。vendor 的 SG 元件放行（外觀照 SG，名單在 `src/test/vendor-upstream.ts`）；產品原始碼（含 `components/ui/` 的 nexus 層）照樣檢查。
  - **例外：貼在輸入框上方的卡片是平的、不浮起**（`Surface tone="docked"`：待辦、送出佇列、目標列、封存橫幅、還沒連上的 MCP 服務那一行）。它們接在輸入框上，不浮在對話裡，所以只畫一圈 1px 細線（`--glass-edge`），不帶投影；底色與 blur 照 SG。
  - **這條例外是覆寫 SG 的本地修改**：SG 的 `.bg-card` 在 layer 外把 `border` 歸零、畫上浮起的整組陰影。`Surface` 給 docked 掛 `data-surface="docked"`，`solid-glass.overrides.css` 用它補回平線（vendor README「本地修改」第 13 條；Q8 機制類保留）。出處在 `web/src/shared/blocks/surface.tsx` 檔頭。`design-system.test.ts` 只准 `Surface` 本身寫這組配方；`solid-glass-overrides.test.ts` 與 `guard/` 釘住它是平的。
- 邊框光的靜態補償：亮色線 2px、光暈 brand 60% 28px、呼吸下限 .55；暗色 1.5px、30% 24px、.3。

**字型**
- 介面用 **Geist**。等寬用 **Geist Mono**，只用在程式碼、工具輸入輸出、終端機。
- 中文兩者都退 **Noto Sans TC**（所以介面上的中文實際是 Noto Sans TC），再退系統的 PingFang TC、Microsoft JhengHei。SG 的三個簡體中文字型不用（Q6）。
- 等寬在 Noto Sans TC 前面先接**系統等寬**：Geist Mono → Consolas（Windows）→ Menlo（macOS）→ Noto Sans TC → 系統後備。系統等寬只列名字、不打包。系統等寬接住 Geist Mono 兩個子集都沒有的字（← → 之類）：這些字退到中文字型會是全形寬，程式碼的欄位就對不齊（[#1512](https://github.com/DemianLi/nexus-agent/issues/1512)）。等寬堆疊尾端保留三個 emoji 字型。
- 三套都用 `@fontsource-variable/*` 打包（OFL）：
  - Geist／Geist Mono **打包 latin 子集**。Geist Mono 另加 **symbols2 子集**：方框字元 U+2500–259F，5.7 KB，給程式碼的樹狀圖與框線（[#1512](https://github.com/DemianLi/nexus-agent/issues/1512)）。
  - `web/src/styles/fonts.css` 只寫這三條 `@font-face`，不 import 套件入口：入口會帶進 cyrillic 等子集。
  - Noto Sans TC 照套件入口，自帶 unicode-range 切片。
  - 零外部請求。
  - 堆疊在 `solid-glass.overrides.css` 的 `@theme inline`。`font-stack.test.ts` 釘住堆疊順序與打包的三條子集。
- 字級：主數字 20／28（字重 500）、UI 13、內文 14／23、tooltip 12、微標籤 11（`@theme` 的 `text-stat`／`text-ui`／`text-body`／`text-tip`／`text-micro`）。**字重只用 400／500**（`semibold`、`bold` 落在 500）。
- **只走這五階，不用 Tailwind 預設的 `text-xs`／`text-sm`**：
  - `text-xs`（12／16）寫成 `text-tip`（尺寸與行高相同）。
  - `text-sm`（14／20）寫成 `text-body`（字級相同、行高 23）。
  - `ui/` 的 nexus 層照這條寫。vendor 的 SG 元件（名單在 `src/test/vendor-upstream.ts`）照 SG 原樣用 `text-sm`／`text-xs`，不改（Q8）。
  - 要用第六個尺寸，先在這裡加一階；不寫任意值。
- **字級跟頁面縮放走**：`html`／`:root` 不設 `font-size`。字級 token（`web/src/index.css` 的 `--text-*`）是 px：字跟著瀏覽器的頁面縮放變大，不跟瀏覽器的預設字級。`markdown.css` 的標題、間距用 `em`，跟著它的父層。
- **主次**：
  - `text-stat`（20）只給主數字；後面的單位用 `text-ui`。能用它的檔列在 `styles/stat-text.test.ts`。
  - 可以點的小字、當標題的小字用 `text-ui`（13）。
  - 小字說明、附註、時間、計數用 `text-tip`（12）。
  - 內文，以及本來就是 14 的按鈕、選單項，用 `text-body`（14）。
  - 逐處怎麼判與護欄只寫在 [`web/COMPONENTS.md`](../../web/COMPONENTS.md)「字級的主次」。
  - `text-micro`（11）只用在程式碼區塊的語言標籤（`markdown.css` 的 `.md-code-lang` 用 `var(--text-micro)`）。
- **markdown 標題的字級看它在訊息裡的級，不看標籤**：
  - `shared/markdown/render.tsx` 給每個標題掛 `data-md-rank`（`#` 的個數）。`markdown.css` 的字級、字重、行高、上距都掛在它上面。
  - 標籤層級由使用處決定。現在照級輸出，`#` 是 `h1`；接到頁面大綱底下是 [#3933](https://github.com/DemianLi/nexus-agent/issues/3933)。換標籤不換字級。
  - `styles/markdown-headings.test.ts` 擋 `markdown.css` 寫回 `h1`–`h6` 選擇器。

**互動狀態**
- 焦點外框：`outline: 2px solid` 文字色，`offset 2px`。vendor 元件的 `focus-visible:ring-*` 關掉。
- SG 用 `--focus-line`（灰）畫的焦點，全部換回文字色：SG 把 ring 帶回來的選擇器，照抄一份壓回透明。**文字欄位的聚焦是邊框換成文字色**（SG 原本是灰線；Q5 優先於 Q8）。
- chip 階梯（rest／hover／pressed）、主按鈕 hover／active。
- 停用（disabled）的透明度是 50（SG 元件的現值）。`disabled:`、`data-disabled:`、`aria-disabled:` 這類 variant 下只寫 `opacity-50` 或 `opacity-100`。不靠透明度變淡的寫 `opacity-100`，例如送出鈕停用時改用字色。護欄與例外見 §13.4。

**Tailwind layer 的坑**：body 的底色、字色、`color-scheme` **寫在 layer 外**。SG 寫在 base layer，所以 `solid-glass.overrides.css` 重寫一次（Q8 保留的機制）。寫在 `@layer base` 的話，頁面被嵌進任何帶 reset 的外殼時，暗色會變成黑底深字。

## 6. 亮暗三態

出處：[亮暗三態切換](https://github.com/DemianLi/nexus-agent/issues/391#issuecomment-5722962752)。

- header 一顆圖示鈕**循環三態**（淺／深／跟系統），**預設跟系統**。切換不做動效。
- 偏好存在 `localStorage`，key 是 `nexus.theme.preference`。不存後端：wire 協定封閉，也沒有「使用者」可以掛。
- **首屏不閃**靠 `web/index.html` 的內嵌腳本（沒有 SSR，harness 不送 HTML）。**不裝 `next-themes`**。
- 套 class 的程式放在 `main.tsx` 的 `createRoot` 之前。hook 讀系統偏好前，先確認 `typeof window.matchMedia === 'function'`（jsdom 沒有）。**不加 `setupFiles`**。
- 跟隨系統時，監聽系統偏好（`addEventListener`）。跨分頁監聽 `storage` 事件。
- `color-scheme` 跟著主題設。dark variant 是 `&:is(.dark, .dark *)`：SG 自己定義成 `&:is(.dark *)`，`<html class="dark">` 本身吃不到，所以 `solid-glass.overrides.css` 重新定義，`check-built-css.mjs` 量產物（Q8）。

## 7. 動效

出處：[動效策略](https://github.com/DemianLi/nexus-agent/issues/378#issuecomment-5718598887)。

**底層**
- **純 CSS**。`thinking-orbs`、`border-beam` 不進 `web`。
- **例外：狀態列執行中那一列的 SG `StatusGlyph`**。它用 JS `requestAnimationFrame` 每幀畫，vendor 原樣；它是 `TurnStatus` 的硬依賴（Q12、Q16）。
- **裝 `tw-animate-css`**：vendor 的 dialog／alert-dialog／dropdown-menu／popover／tooltip 寫了 `animate-in` 等 class。沒裝的話建置出來一筆都沒有，也不報錯。
- 進出場照 SG 的機制：`--animate-in`／`--animate-out` 讀元件自己的 `duration-*`／`ease-*`（tw-animate 的 `--tw-duration`／`--tw-ease`）；元件沒寫的用 150ms、`ease`。
  - `@theme` **不用 `inline`**：inline 會讓 reduced-motion 換掉的變數沒人讀。
  - 值逐元素宣告在 `styles/motion.css` 的 `*` 上：只宣告在 `:root` 的話，`var(--tw-duration)` 在 `:root` 就解掉了（vendor README 本地修改第 81 條，`guard/` 與 `check-built-css` 量）。
- 進場 fill-mode 用 `backwards`，退場用 `both`。

**數值**：
- SG 沒有定義任何時長、曲線或 `--animate-*` 變數。它的時長寫死在自己的規則裡：transition 150ms ease-out；進場 `sg-float-in` 220ms、`sg-fade-in` 240ms；持續動畫 1.2s／2.4s／1.6s。元件自己寫 `duration-*`。
- nexus 照這個寫法：元件只用 Tailwind 的 `duration-*` 級距，不寫任意值；`motion.css` 直接寫數字，不設動效 token。
- `motion.css` 的時長、位移、縮放、resize 取自 Libraries.dev：時長 40／150／250／350，位移 4／8，縮放 .96／.97／.99，resize 300。另加按壓 120。曲線是 `cubic-bezier(0.22, 1, 0.36, 1)`。

**模式清單封閉**：浮層彈出、對話框、側滑抽屜、換內容、展開收合、進場、進度、按壓、持續狀態。清單外沒有動效，只留 100–150ms 顏色過渡。

| 互動 | 開／關 |
| --- | --- |
| 下拉選單 | **沒有動畫**（照 SG：vendor 的 Content 寫 `animate-none!`，開關都是立即的） |
| 指令選單 | 住在 popover 裡（composer 的 `/` 與 @ 選單），動效就是 popover 那一列；cmdk 本身沒有動效。輸入框底列的 Pick 是下拉選單 |
| popover | 照 SG：淡入＋zoom .95＋往外 slide 2（`slide-in-from-*-2`），開關都是 100ms、`ease`（SG 寫的 `duration-100`） |
| tooltip | 同 popover：淡入＋zoom .95＋slide 2，開關都是 150ms、`ease`（SG 的 tooltip 沒寫 `duration-*`，用 tw-animate 的預設）。延遲 0（SG 的 `TooltipProvider` 預設） |
| 對話框（含確認框） | 同 popover：淡入＋zoom .95，開關都是 100ms、`ease`。遮罩同樣 100ms 淡入淡出、`backdrop-blur-xs`，顏色用 `--scrim`：平常 10% 的黑；不透明的兩種退路沒有 blur，換成 50%（vendor README 本地修改第 84 條） |
| 抽屜（手機側欄 <1024、窄螢幕的右側欄） | 照 SG 的機制：transition 200ms，位移 2.5rem 加淡入淡出；遮罩 150 淡入。reduced-motion 不位移、≤ 150（覆寫檔，vendor README 本地修改第 23 條） |
| 桌面側欄收合 | 照 SG：width／left 的 transition 200ms linear。reduced-motion 沒有 transition（`motion.css`，`guard/` 量） |
| 面板高度差 | resize 300 |
| 工具卡、工具段展開 | **沒有動畫**（照 SG：`StepRow`／`StepGroup` 開關是立即的，只有箭頭轉 90°）。reduced-motion 箭頭不轉場（vendor README 本地修改第 64 條） |
| 思考過程展開 | **沒有動畫**（照 SG：原生 `<details>` 開關是立即的，只有箭頭轉 90°）。reduced-motion 箭頭不轉場（第 64 條擴充）。「思考中」用 SG 的 `.status-shimmer`：2.4s 掃過，reduced-motion 停住、改回字色。狀態列的 shimmer 是 nexus 自己的 `.text-shimmer`，兩種並存 |
| 提問面板收起 | **沒有動畫**（照 SG：collapsible 沒有高度動效，收起的同一輪就 `hidden`，內容保持掛載）。箭頭照 SG 朝右、轉 90° |
| 其他展開收合（摘要列、待辦、排隊清單、核准的原始內容、觀測分頁） | **沒有動畫**（照 SG）。只有 `Chevron` 朝右、轉 90°（150ms，reduced-motion 不轉場） |
| 捲到最新的按鈕 | 照 vendor 原樣：藏著時往下位移一整個身高、縮 .95；出現 200ms，藏起來 400ms；reduced-motion 沒有 transition。避讓除了在捲動與尺寸變化時量，過渡跑完（`transitionend`）再量一次 |
| 新訊息、工具卡出現 | 250，往上 8px |
| 面板換掉輸入框、上下題 | 舊的 150 淡出 → 新的 250 長出。上下題有方向 |
| 單選自動跳 | 先停 200 |
| 用量環的弧長 | 500（照 SG 的 `ContextRing`，Q8）。reduced-motion 直接跳到新值 |

- **按壓 .96（120ms）只給實心主按鈕與送出鍵**。
- **stagger 40ms 只給提問選項**（前 6 個）。
- **不動的**：載入歷史與切換對話；串流逐字（只有游標閃）。
- sonner 用它自帶的動畫與 reduced-motion。sonner 在 reduced-motion 下全關，跟我們「留 150 淡入」不同；這是已知差異。
- **沒有 orb**：
  - 狀態列執行中用 SG 的 `StatusGlyph`，語意是「這一輪正在跑」。
  - 空白 hero 用 SG 的 `Empty`，圖示不動。
  - `StatusGlyph` 在 reduced-motion 下停在每個圖形的起始姿勢；換圖形時 450ms 的 morph 也不跑。
- **「還在等」用 SG 的 `DotLoader`**（三點依序閃）：輪尾的重試提示、往前翻的讀取中。reduced-motion 下停在全亮。

**reduced-motion**（不是全關）：實作寫 `@media (prefers-reduced-motion: reduce)`。原型的 `data-reduce-motion` 屬性只是模擬。
- 位移、縮放、模糊拿掉，留 ≤ 150 的透明度。尺寸瞬間到位。按壓不縮。循環停一格。**狀態不能只靠動效表達**。
- SG 的進場（`.animate-float-in`／`.animate-fade-in`）在 reduced-motion 下被 SG 設成 `animation: none`；覆寫檔改回 150ms 淡入。SG 的持續動畫照 SG 停掉（Q5 優先於 Q8，`reduced-motion.test.ts`）。
- 做法：media query 裡把 `--animate-in`／`--animate-out` 換成只有透明度的版本，選擇器寫到 `:root:root *`。平常的值逐元素宣告，只寫 `:root:root` 會被蓋回去。
- SG 的 sheet 用 transition 滑入，不走這幾個變數。覆寫檔對抽屜另外拿掉位移、壓到 150（`check-built-css` 量產物）。
- JS 的 `scrollTo({ behavior: 'smooth' })` 不看 CSS，程式要自己讀偏好。

**效能**：
- 持續動畫只動 transform／opacity。例外是 `StatusGlyph`：它每幀改 SVG 的 `cx`／`cy`／`r`／`opacity` 屬性，vendor 原樣；保險是下面的量測，量串流中捲動與串流中不捲動兩格，條件同下。
- 邊框光只剩等你處理那一圈的呼吸（opacity）。執行中那道 conic 光，隨 #1682 的工具卡換成 SG 拿掉了。
- `will-change` 不常駐。
- **大面積玻璃照 SG**（Q7），不再限「blur 只給小元素」。換來一道合併門檻（Q13、Q17）：
  - 條件：Chrome 關 GPU 加速，CPU 降速 4 倍。
  - 量三種情境：**串流中捲動、開 composer 選單（兩層 blur）、開關側欄**。
  - 門檻：p95 frame time ≤ 16.7ms。判讀時把 rAF 間隔換算成 vsync 個數，取 p95，**≤ 1 個 vsync** 就是過（≥95% 的幀準時）。不乘回毫秒去比 16.7：headless 的時間戳只到 0.1ms，閒置間隔會量成 16.8，零掉幀也會判不過。
  - 合成器 trace 的 `DrawAndSwap` 當佐證。
  - 量具是 `web/scripts/measure-frames.mjs`（假模型端點、真 serve、headless Chrome）。
- **畫面外與背景分頁不跑動畫**：`StatusGlyph` 用 `IntersectionObserver` 與 `visibilitychange`，捲出畫面或分頁在背景時不排 rAF（vendor `status-glyph.tsx` 原樣）。新的 JS 動畫照這個做；CSS 動畫由瀏覽器處理。
- 限制：只量 headless；實機只量過一台 Mac，VDI 與沒有 GPU 的機器沒量。這是已知缺口，接受。
- **不達標的退路是不透明**：沿用 `prefers-reduced-transparency` 那條路與 `<html data-glass="opaque">`，面換成不透明、拿掉 blur。§5 的目標一樣要過。

## 8. 無障礙

出處：[無障礙](https://github.com/DemianLi/nexus-agent/issues/384#issuecomment-5719457797)。

**依據**：WCAG 2.2 AA 定門檻 → WAI-ARIA APG 定模式 → Base UI（solid-glass 的元件；command 是 cmdk，toast 是 sonner）與 `@shadcn/react` primitive 的內建行為當基底。

**焦點**
- **只在焦點本來會丟掉時才搬**：焦點在輸入框裡，或已經在 body。人在別處就不搶，由狀態列報讀。
- 核准、計劃審核與結果不明：焦點落在面板本身（`tabIndex=-1` 的 region），**不能落在按鈕上**。提問：焦點落在當前題的 fieldset。
- 計劃審核按「查看全文」：焦點進右側欄的那個分頁。停靠時按收起，焦點回到「查看全文」；覆蓋那一種由 Sheet 還焦點。自動打開不搬焦點。
- 面板收掉：有下一個待決，焦點到下一張；沒有就回輸入框。
- 附件列按移除鈕，而且焦點在那張卡上時：焦點交給後面最近一張有移除鈕的卡的移除鈕，沒有就交給前面最近的，都沒有就回輸入框。上傳中、已上傳的卡沒有移除鈕，跳過。鎖住時不移除、焦點不動。判斷在 `features/attachments/rail.tsx`，退回輸入框由 `features/composer/composer.tsx` 給；`composer-attachments.test.tsx`〈移除之後焦點落在哪〉與 `rail.test.tsx` 守著。
- **焦點搬動的判斷寫在換手那一層**，不散在各元件。
- 對話框、抽屜一律經過 Trigger（Base UI 的）開。做不到的（`SidebarTrigger`、受控開啟）自己用 Popup 的 `finalFocus` 還焦點：回傳要聚焦的元素，或自己聚焦之後回傳 `false`。
- `[tabindex="-1"]:focus-visible` 不畫外框。
- **會裁切的祖先裡，焦點外框往內畫**（`focus-visible:-outline-offset-2`）。捲動區、分頁列、縮圖格裡的可聚焦元素，外框畫在外面會被 `overflow` 切掉。例：右側欄的分頁（`app/right-sidebar/right-sidebar.tsx`）、附件縮圖（`features/attachments/rail.tsx`、`sent.tsx`）。
  - 可聚焦元素自己帶淡出 mask 時（對話的捲動區），往內畫也會被 mask 淡掉：外框改畫在外層，元素標 `data-focus="custom"` 並用 `outline-none` 拿掉自己的外框（`features/transcript/transcript.tsx`）。
  - `e2e/focus-outline.e2e.ts` 量外框矩形與四邊像素：對話捲動區、markdown 程式碼框。
- **載入時不自己打開對話框**。阻擋式的確認框（alert-dialog）只給重大、難回頭的動作，現在三處：切到全開（`features/seats/permission-seat.tsx`）、封存與刪除（`features/threads/row-menu.tsx`）。
- **跳過連結**（`shared/blocks/skip-link.tsx` 的 `SkipLink`）：
  - 它是獨立頁面的第一個 Tab 停點，字是「跳到對話」。按下去，焦點跳過左側欄，落到對話區（`<main>`）。嵌入版沒有。
  - 平常 sr-only；聚焦時浮在左上角（`fixed`、`z-50`）。樣子只用現有的 token：`bg-popover`、`text-ui`、上面的焦點外框。
  - 目標只在落焦點的期間帶 `tabindex="-1"`（所以不畫外框），焦點離開就拿掉。一直掛著的話，點到對話區的空白處時焦點會落在 `<main>` 而不是 body，「焦點掉了才搬」就不搬了。
  - 網址不加 `#`。
  - `skip-link.test.tsx`、`app/App.skip-link.test.tsx` 與 `guard/` 的 `skip-link` 子頁守著。
- 確認框（alert-dialog）打開時，焦點落在第一個可 tab 的按鈕「取消」：不小心按 Enter 不會執行（Base UI 的預設）。
- 下拉選單：Trigger 是原生 button，Enter 打開（瀏覽器轉成 click）；方向鍵移動 highlighted，Enter 選取並收起（Base UI 的 Menu；`guard/` 用真的 Chrome 量）。

**Windows 高對比**（`forced-colors: active`）
- 高對比下，瀏覽器把底色換成系統色，拿掉陰影與 `backdrop-filter`。**只靠半透明底色表示的選取、只靠陰影或玻璃邊的面，要補系統色的外框**：選取 2px `Highlight`，面 1px `CanvasText`，畫在裡面、不佔版面。
- 現在補的：command 鍵盤走到的那一項、被定位的訊息、開著的選單 Trigger、目前這條會話；dialog、alert-dialog、sheet、tooltip、card、輸入框。
- 目前這條會話帶 `aria-current`，走下面通用的選取規則。
- 規則在 `web/src/styles/solid-glass.overrides.css` 的 `@media (forced-colors: active)`（vendor README 本地修改第 85 條），`solid-glass-overrides.test.ts` 與 `guard/` 守著。測試量的是 Chrome 模擬的高對比；真的 Windows 高對比沒有留在 CI 裡，也沒有人在 Windows 桌面版上逐頁看過。
- **沒選中的不畫外框**：Tailwind 的 `outline-hidden` 在高對比下會畫一圈 2px 的外框，vendor 無條件掛在選單項、指令項、側欄列上。覆寫檔把它拿掉，外框只留給選取、面與焦點。選取的外框不能超出會裁切的祖先：捲動清單裡的選中項往內畫。`guard/` 兩條都量。
- **高對比是門檻**：
  - 除了上面列名字的，覆寫檔另有通用的兩組。帶 `aria-selected`、`aria-current`、`aria-pressed`、`data-highlighted`、`data-popup-open` 的算選取；tooltip 的 Trigger 開著只是滑鼠停在上面，不算。SG 的三種面 `.bg-card`、`.bg-popover`、`.glass-panel` 算面。
  - `guard/`「Windows 高對比：每個測試頁」在模擬的高對比下掃總覽與每個子頁。這兩類裡有一個元素既沒邊框也沒外框，就紅。
  - 新元件的選取用這些標準屬性、面用這三種 class，就不必另外補。
- 測試擋不到的：
  - 用別的屬性表示選取的（`data-active`、`data-checked`、`data-state` 語意不一，沒有納入）。
  - 不用這三種 class 的面。
  - 沒放進測試頁的畫面。
  - `glass` 這個 `Button` variant 沒有邊框。產品沒用到，用到再補。

**鍵盤**
- 核准面板、計劃審核面板與結果不明面板不加快捷鍵，**Esc 不做事**。
- 提問面板留 primitive 內建，加數字鍵 1–9，**Esc＝收起**（不是停止）。
- **動作用 `<button>`、換網址的導覽用 `<a href>`**。切會話是動作（網址不帶對話，見 §15），用按鈕（`features/transcript/session-reference.tsx`）。markdown 的連結是 `<a>`。
- **只在 hover 出現的控制項，鍵盤聚焦時與觸控裝置上也要出現**：`group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100`。例：附件的移除鈕（`features/attachments/rail.tsx`，`composer-attachments.test.tsx` 釘住）。
  - vendor 元件寫死的 `lg:opacity-0` 用覆寫檔的 `@media (hover: none)` 蓋（會話列的「⋯」，vendor README 本地修改第 90 條）。
- **左側欄的會話列**（`features/threads/list.tsx`）：
  - 目前這條是 `aria-current="page"`，不停用、停得上焦點。按它不換會話，手機抽屜照收（`app-sidebar.tsx`）。
  - 釘選、取消釘選、封存、取消封存讓那一列換區。成功後焦點落在移過去那一列的「⋯」；那一列沒畫出來（組內第 50 條之後、還沒按「顯示更多」露出）就落在搜尋框。封存成功時「已封存」跟著展開。
  - 只在焦點掉到清單的祖先（body、抽屜）或還在收掉的確認框裡時接手。人已經走到別處就不搶。
  - 搜尋框在 `role="search"` 裡；「載入更多」讀取中用 `aria-disabled`，焦點留在鈕上。
  - `list.a11y.test.tsx` 守著。
- 左側欄的開關鈕（`app/App.tsx` 的 `LeftSidebarTrigger`）帶 `aria-expanded`，`app/App.threads.test.tsx` 守著。
- **單選自動跳只認指標選取**（滑鼠、觸控、VoiceOver 點兩下）。鍵盤改選取不跳，要按 Enter。說明補一句告知（WCAG 3.2.2）。
- **Enter 送出要排除輸入法組字**：自己接 Enter 的輸入框（輸入框、送出佇列、重新命名）送出前，確認 `event.isComposing` 與 `event.keyCode === 229` 都不成立。注音、拼音的選字 Enter 不算送出。Safari 會先送 `compositionend`，再送確認用的 Enter；只看 `isComposing` 會漏掉。

**螢幕閱讀器**
- 面板出現不另開 live region，由狀態列（`role="status"`）唸。
- **標題層級**：頁面標題是 h1；面板標題是 h2（計劃審核、輪標頭、成本區段），成本分頁每一輪是 h3。markdown 的 `#` 畫成「上層標題層級＋1」（上限 h6），不產生 h1；每個畫 markdown 的地方自己定上層層級（`MarkdownText` 的 `headingBase`，必填）。嵌入版沒有自己的 h1，內容最高 h2。字級看 `data-md-rank`，不看標籤。思考與壓縮摘要那兩個積木（`shared/blocks/reasoning-row.tsx`、`compaction-row.tsx`）固定用 1，觀測分頁裡也是。
- 沒有清單樣式的 `ul`／`ol` 要帶 `role="list"`。可聚焦的表格、公式、程式碼框用 `role="group"` 加名稱，不用 `region`（同頁同名會讓 axe 報 `landmark-unique`）。
- **面板的 `aria-label`＝狀態列唸的那一句**，例如「等待核准：edit_file（1／2）」「有 3 個問題要你回答（2／2）」「計劃待審」「上一次的結果不明」。面板看得到的名稱列是它的縮寫（「等待核准 `edit_file`（1／2）」「3 個問題（2／2）」），不必一字不差。狀態列在待決與就緒時只給讀屏。
- **`role="status"` 只有狀態列**（`web/src/styles/live-region.test.ts` 守著）。代理的現況（待決、串流、失敗、連線）只由它唸。
- 別處要唸，先看能不能不唸：
  - 背景變化（用量、目標、待辦、工具卡）不唸。
  - 讀取中不唸：只唸得出「開始讀」，讀完的內容不唸。
  - 背景失敗掛在相關按鈕的 `aria-describedby`。
- 例外只有兩格，都是**人自己的動作、焦點沒有地方落的結果**：
  - 側欄搜尋的結果（`features/threads/list.tsx`）：焦點留在搜尋框，「沒有結果」不唸就不知道（WCAG 4.1.3 的例子）。
  - 觀測分頁「看這一輪」與定位的結果（`features/trace/panel.tsx`）：找不到、還在拉的時候，焦點沒有地方落。
- **live region 要常駐、內容之後才填**：連同內容一起掛上去的 live region，NVDA／JAWS 會漏唸。同一句要再唸一次時，先清空、隔一下再填回去：DOM 沒變，報讀器不會唸。
- `role="alert"` 留給人剛做的事失敗了、要馬上知道的那一句（改名失敗、回饋送不出去、對子代理送話被拒）。它不受上面例外清單管。
- **複製鈕的回饋**（`shared/blocks/copy-button.tsx`）：
  - 獨立頁面：成功換勾勾並跳 toast，失敗跳錯誤 toast，由 toast 唸。
  - 嵌入版沒有 toast（sonner 的樣式進不了 shadow root），由 `CopyFeedbackContext` 換掉：
    - 失敗講在輸入框底下那一行 `role="alert"`，跟沒送出去共用，不另開 live region。字是錯誤 toast 的標題與說明，用「：」接。同一句再出一次時重新掛上，報讀才會再唸。
    - 成功只換勾勾。勾勾在的期間，按鈕名稱（`aria-label` 與 `title`）是「已複製」；先前那句複製失敗收掉。
  - `copy-button.test.tsx`、`app/embed/nexus-chat-element.test.tsx` 守著。
- 換題：進度條的 `aria-live` 關掉，legend 前放 sr-only「第 2 題，共 3 題」。
- AI 回覆：`role="log"` 設 `aria-live="off"`，串流不逐字唸。結束時把全文丟進 polite 區唸一次。
- 往前翻讀完：另一格 polite 唸「載入了較早的 N 則。」。N 數人打的字與模型的回覆，同 wire 一頁的單位。**不唸接上來的內容**，也不跟上一條共用一格。
- 背景子代理閒著、還有按停時沒跑的話：面板輸入框上面一格常駐的 polite 區寫「還有 N 句沒跑，下次送話時會先處理」（N 是伺服器給的句數，含主代理傳的），這個分頁送的、編號在伺服器給的暫停清單裡的那幾句回聲留著、仍標「已送出」；重新整理後回聲沒了，這一行還在。
- 停背景子代理十秒後，停止要求已受理、而且按停那一刻還在跑的工具卡至少一張仍在執行中（那一刻沒有工具在跑就不說；之後新一輪叫的工具不算，送不送話都一樣）：停止鈕下面另一格常駐的 polite 區寫「已要求停止，工具還在收尾」，那幾張卡都落定、或狀態翻成閒著或收線就清掉。子代理還沒收完的卡由伺服器在開線時補送：斷線重連後這一行接著算；重新整理或收合過面板之後，按停的紀錄不在了，要再按一次停才會說。這一行由 `subagent-control.test.tsx`、`App.threads.test.tsx` 守著，補送由 `thread-pump-card-resend.test.ts` 守著。
- 工具卡狀態變化不唸。
- 狀態列的 glyph（SG `StatusGlyph`）旁已有同義文字時，glyph `aria-hidden`。glyph 是裝飾，非文字對比以裝飾性豁免：WCAG 1.4.11 只管辨識內容所需的圖形；這一刻在做什麼由狀態列的字與工具列的字講，不靠 glyph。
- `DotLoader` 本身沒有名稱。它旁邊要有同義的字，或者放在停用（`aria-disabled`）的鈕裡，由停用狀態表達讀取中。
- **工具卡與工具段**（SG 的 `StepRow`／`StepGroup`）：
  - 列是一顆帶 `aria-expanded` 的按鈕。名稱＝標題＋摘要（或「正在…」「已…」那一句）＋列尾看得見的字（工具名、計數、歸屬、狀態字）。狀態一定有字（句子開頭的「正在」「已」，或 Badge），不靠顏色、圖示或動效。
  - 群組按鈕的名稱＝收著那一句，例如「讀取了 3 個檔案、寫入了 1 個檔案」（段裡只收完成的工具）。它是純字串、會被報讀，用「、」接，不用「·」。段裡有寫檔／改檔時，名稱後面接整段的合計「新增 N 行，刪除 M 行」；看得見的「+N −M」`aria-hidden`。
  - 寫檔／改檔的列：名稱裡的「新增 N 行，刪除 M 行」只唸一次（同上）。展開後的 diff（SG `DiffView`）停得上焦點（vendor patch `0024`），名稱「改動內容」，方向鍵可以橫向、直向捲。
  - 展開後沒有內容的列，SG 會停用按鈕，聽起來像壞掉。所以空的時候放一句 emptyNote（「沒有參數。」「還沒有結果。」「沒有結果文字。」），按鈕照樣按得到。
  - 結果框的 `pre` 停得上焦點（vendor patch `0019`），名稱是框的標題（「參數」「結果」「錯誤」），鍵盤可以捲。
- **思考過程**（SG 的 `Reasoning`）：原生 `<summary>`，不另加 role、`aria-expanded`；展開與否由瀏覽器報。名稱就是標題：「思考中」「思考了 X」或「思考過程」。推理不進 polite 區唸（狀態列已經唸「執行中」）。
- **狀態列執行中那一列**（SG 的 `TurnStatus`）：
  - live region 是 `features/status/line.tsx` 包在外面的 `<div role="status">`。vendor 的兩處 `role="status"` 由 patch `0023` 拿掉：按鈕上那處還會蓋掉按鈕角色。
  - 字固定「執行中…」，不跟著 glyph 的樣子換：換一次就唸一次。
  - 經過時間放在 live region 外、`aria-hidden`。不接 SG 的經過時間、token 數與 children：它們都在那一列裡，會被一起唸。
- **輸入框**：
  - 名稱「要說的話」（`<label for="prompt">`）。
  - 送出的說明是 sr-only 的一段，掛在 `aria-describedby`：平常「Enter 送出」，跑著時「Enter 排隊・⌘/Ctrl Enter 插話」（`features/composer/submit-mode.ts`）。
  - `/` 與 @ 選單開著時，輸入框帶 `aria-controls`（清單）與 `aria-activedescendant`（目前那一項）。
  - 主按鈕的名稱是「送出」「排隊送出」「插話送出」「停止」之一，照 dsh 的 `primaryLabel`。
- ❌ 的名稱是「停止這一輪，不回答這些問題」（`aria-label` 與 tooltip 同一句），不加確認。
- **tooltip 只是視覺**：Base UI 的 tooltip 不給 `role="tooltip"`，也不掛 `aria-describedby`，報讀器聽不到它。tooltip 的字不能帶 Trigger 名稱裡沒有的資訊；要聽到的寫進 `aria-label`。例：模型座「模型：X，從下一步生效，點開切換」。
- **原生 `title` 只能帶畫面上別處看得到的資訊**，例如與 `aria-label` 同一句：觸控與鍵盤看不到它，報讀器也不一定唸。例：右側欄分頁的 `title` 是完整路徑，面板裡看得到。現況有缺口：下列檔案的資訊只在 `title` 或 sr-only 裡。`features/plan/chip.tsx`（停用原因）、`features/transcript/transcript.tsx`（原因只在 sr-only）、`features/trace/turn-head.tsx` 與 `features/trace/subagent.tsx`（failure code）、`features/composer/agent-mention-chip.tsx`、`features/transcript/session-reference.tsx`。
- **英文報讀字串全換中文**（Messages、Scroll to end、Question X of Y、Toggle Sidebar、Close、Sidebar、sonner 的 Notifications）。

## 9. 版面與 RWD

- **驗收寬度 375／768／1280**。
- **嵌入版的窄框是元件寬不到 480**（[#3568](https://github.com/DemianLi/nexus-agent/issues/3568)）：對話欄與輸入區左右留白縮小，表格的代碼類短值整格不斷行。寬框與獨立頁面不套。宿主頁開放的版面參數見 [嵌入版對話框查閱表](../reference/embed-chat.md)。規則在 `web/src/app/embed/layout.ts`，`web/e2e/embed.e2e.ts` 守著。
- **嵌入版的浮層掛在 shadow root 裡**（`PortalContainerContext`，vendor README 本地修改第 82 條）：掛到 `document.body` 就吃不到樣式。
  - dialog、popover、tooltip 接了這個掛載點。
  - vendor 的 dropdown-menu、alert-dialog、sheet 沒接，一律掛 body，嵌入版畫面上不能用。`web/src/app/embed/body-overlays.test.tsx` 走一遍開場與送出守著。
- **斷點 1024**：以下收成抽屜。`src/hooks/use-mobile.ts` 用 1024（`max-width: 1023px`）。shadcn registry 版用 768，而 768 剛好是驗收寬度：用 768 的話，768 會顯示成桌面側欄。
- 觸控目標 44px。
- 結果不明面板的三顆按鈕在 375 寬放不下一排，會換行；長工具名與沒有空格的參數就地斷行，不橫向捲。
- **截斷只在 CSS 做**（`truncate`）。全文留在 DOM，報讀器、搜尋、複製都拿得到全文。要保住檔名的，路徑拆成目錄與檔名兩段，只截目錄（`features/changes/review.tsx`）。
- `message-scroller` 的一個坑：item 帶 `content-visibility:auto`（paint containment），會把卡片外陰影與面板光暈切成直角。vendor 的 `message-scroller.tsx` 仍帶它；改它時長列表的效能與陰影要一起顧。
- **捲動**（[#3547](https://github.com/DemianLi/nexus-agent/issues/3547)）：整頁不捲動，版面固定在視窗內。只有對話區、側欄、面板這些區塊各自捲。
  - 可以捲動的區塊一律用細捲軸，由全域預設提供（`web/src/styles/scrollbar.css`），顏色用 `--scrollbar-thumb`（§5）。SG 的 `.scrollbar-thin` 畫的是 `--border`，同一檔在 utilities layer 把它蓋成 `--scrollbar-thumb`（vendor README 本地修改第 89 條）。
  - nexus 的元件不另外寫捲軸，也不藏捲軸。vendor 藏捲軸的 class 用 patch 拿掉（vendor README 本地修改第 88 條）。例外有兩個：
    - 對話區自動捲動時，捲軸換成透明。
    - **對話捲軸的 thumb 上蓋一條透明把手，由它接拖曳**（[#4292](https://github.com/DemianLi/nexus-agent/issues/4292)，`features/transcript/scroll-thumb-grip.tsx`）：Chrome 原生的 thumb 拖曳，兩次移動之間捲動範圍變了就丟掉下一次移動；串流中拖一步停一下，之後就拖不動。
      - 畫面上仍是原生捲軸，軌道翻頁、箭頭鈕也是原生的。滑鼠移上 thumb 或按住時，thumb 不變色。
      - 在 thumb 上滾滾輪也交給瀏覽器捲：把手裡放一個高度、長度、位置都照抄捲動區（動畫到頂端與底部才收得跟原生一樣）、不畫捲軸、裁到把手大小的捲動盒，它捲掉多少就轉給捲動區，平滑動畫與 Shift 轉橫向跟原生一樣。例外有兩種，都在平滑動畫還沒停時：上方內容長高（自動載入更早的對話也算），停的位置會少捲幾十 px；按住 thumb 不會立刻停，會把剩下的捲完。這個盒子（`data-slot="scroll-thumb-grip-roller"`）是「可以捲動的區塊一律用細捲軸、不藏捲軸」唯一的例外：它只用來接滾輪，裡面沒有內容，畫出捲軸會在 thumb 上多出一條。例外只認這一個元素，`web/guard/` 照 `data-slot` 認它，別的捲動區照舊。右鍵選單一開，讓開中的把手就回來：放開的事件給了選單。
      - thumb 的位置照捲動區的尺寸算（`scroll-thumb.ts`）；箭頭鈕高與 thumb 最短長度照捲軸寬推算，倍數在 Windows、Linux 與 mac 的 Chrome 量的。Chrome 改了細捲軸的長相，要重量。
      - 捲軸不佔寬（浮層捲軸）或不是 Chromium 時，把手不出現，拖曳照原生。
      - `web/e2e/scroll-thumb-drag.e2e.ts` 守著每步停 300ms 的拖曳、開過右鍵選單之後的拖曳、thumb 上的滾輪交給瀏覽器捲、把手對準畫出來的 thumb、軌道翻頁，以及按住時版面變了讀到的位置不動。平滑動畫沒有自動測試：CDP 送的滾輪本來就沒有動畫。
  - **開對話落在最新一則**。定位好之前不顯示（vendor `message-scroller` 的 `data-pending-scroll:invisible`），不先閃一下頂端。
  - **串流中貼底時，任何讓位置往上移的操作（滾輪、觸控、按鍵、拖捲軸、頁內尋找、焦點帶動）都停止貼底**；捲回底部或按「捲到最新」才重新貼底。`web/e2e/scroll-follow.e2e.ts` 守著滾輪、按鍵、拖捲軸、頁內尋找（以 `scrollIntoView` 代替）、焦點帶動，以及按「捲到最新」重新貼底；`web/e2e/scroll-thumb-drag.e2e.ts` 守著用捲軸拖回底部重新貼底，以及在 thumb 上往上滾停止貼底。沒有測試的：用觸控往上捲停止貼底，以及用觸控、滾輪或按鍵捲回底部重新貼底。
  - **程式捲動一律瞬間到位、捲完才標示與聚焦**。聚焦帶 `preventScroll`，不再捲一次：定位訊息（`features/transcript/locate.ts`）、觀測分頁（`features/trace/panel.tsx`、`groups.tsx`）。smooth 的例外見 §7。
  - **閱讀中不移動內容**：往前翻接上更早的內容時，保住原本的位置（`features/transcript/earlier-pager.tsx`）。圖片與圖表先帶寬高留位（`features/figure/card.tsx`）。
  - **捲動觸發的動作要有同等的按鈕**：往前翻在往上捲到頂端附近時自動載入；同一個位置一直有看得見的「載入更早的對話」鈕，失敗換成「再試一次」。自動載入只認往上的滾輪、手指或按鍵；捲軸位置本身不算（`earlier-pager.tsx`）。
  - `sr-only` 放在捲動區裡時，捲動區要加 `relative`。`sr-only` 是 `position: absolute`；捲動區沒定位的話，它的定位祖先在外面，`overflow` 裁不到它。它排在捲動區看得到的範圍外時（例如很長的內容最底下），整頁會被撐高。
  - `web/guard/` 標著 #3547 的兩組守著：整個外殼每個分頁量整頁高度；每個子頁掃捲軸寬度與 `sr-only` 的定位祖先。
- `history.replaceState` 在沙盒 iframe 裡可能拋錯。原型包了 try/catch；產品頁面不在 iframe 裡，不包。頁面放進 iframe 時再包。
- 側欄不寫 cookie。
- **右側欄**（`app/right-sidebar/right-sidebar.tsx`）：
  - 一格停靠＋分頁，住著改動比對與交付預覽。不做分格、浮窗、拖放、復原。開關鈕在會話標頭那一列的右端。
  - 1024 以上停靠：會話區讓出寬度，左緣可以拖寬。只有主鍵開始拖動；失去 pointer capture 就收尾。會話區至少 480，面板至少 320。
  - 把手是 `role="separator"`，停得上焦點。鍵盤 ← → 每次 16px（← 變寬），Home 到最窄，End 到最寬。
  - 1024 寬、左側欄展開時，兩個下限放不下：面板先縮到 320，再輪到會話區讓。
  - 停靠時 Esc 不做事。
  - 1024 以下全螢幕覆蓋，Esc 或收起鈕關掉，分頁留著。**載入時一律從收起開始**，不照存下來的「開著」蓋住對話。
  - 改動一輪一個分頁，交付一個檔一個分頁。分頁第一次被選中才讀內容。
  - 版面每條會話存在 `localStorage`，留最近 50 條。
  - 分頁像瀏覽器那樣先縮（標題截斷，最窄 112），縮到底才橫向捲，捲軸用細的。
  - 分頁的 × 不可聚焦：`tablist` 裡多一顆可聚焦的鈕，axe 就報 `aria-required-children`。鍵盤用 Delete 關。
  - 停靠時從面板裡收起，焦點交回開關鈕。
  - 會話區在寬視窗裡可能只剩 480，所以**會話區裡的排版看容器寬度，不看視窗寬度**（交付卡的兩欄用 `@container`）。
  - 工具卡與送出佇列也看容器寬度，界線是 36rem（約 576px）。工具卡（`features/tool/card.tsx`）容器窄於它時工具名收起、歸屬移到展開區；嵌入版、觀測分頁裡的工具卡與計劃審閱的 fallback 是同一個元件，一起跟著。佇列（`features/queue/dock.tsx`）容器窄於它時，點名的 chip 換到最後一行。子代理面板（`features/tool/subagent-control.tsx`）的輸入框與三顆鈕，在視窗窄於 1024（`lg`）或工具卡容器窄於 36rem 時是 44px；兩條任一成立就放大。嵌入版裡 1024 這條量的是元件寬，不是宿主視窗。

## 10. 原型

原型在 tag [`proto-375-design-language`](https://github.com/DemianLi/nexus-agent/tree/proto-375-design-language)（`61cc564`），只當參考。產品的 token、元件與資料流都已經在 `web/`；原型的畫面、假資料劇本與切換列不搬。看檔用 `git show proto-375-design-language:<路徑>`。分支 `prototype/375-design-language` 不會合併，引用一律用 tag。

## 11. 實作必須帶的絆索

每條連回出處。第 3–5 條量**建置出來的 CSS**，不量原始碼。第 12 條量原始碼的字串字面值。第 13 條量建置出來的 CSS 有沒有只來自測試檔或說明文件的 class。

| # | 絆索 | 出處 |
| --- | --- | --- |
| 1 | 同一 className 同時有 `border` 與 `shadow-`（排除 `shadow-none`）就報錯 | [#377](https://github.com/DemianLi/nexus-agent/issues/377#issuecomment-5717372498) |
| 2 | 用 colorjs.io 重算產生出來的 token，達到 §5 的對比度目標（文字、非文字、狀態色、亮暗共用） | [#377](https://github.com/DemianLi/nexus-agent/issues/377#issuecomment-5717372498) |
| 3 | reduced-motion 下 `--animate-in`／`--animate-out` 換成只有透明度的版本；用 transition 滑入的面（SG 的 sheet，名單在 `check-built-css.mjs` 的 `SLIDING_SURFACES`）要有拿掉位移、時長 ≤ 150ms 的規則 | [#378](https://github.com/DemianLi/nexus-agent/issues/378#issuecomment-5718598887) |
| 4 | `@keyframes` 名稱在允許清單上（清單在 `web/scripts/check-built-css.mjs`）。清單分兩段：**我們的** `motion-*`；**第三方** SG 的 `sg-dot-flash`／`sg-status-shimmer`／`sg-sweep`／`sg-float-in`／`sg-fade-in`（Q8）、tw-animate 的 `enter`／`exit`／`collapsible-*`、Tailwind 的 `spin`／`pulse`、sonner 的 `sonner-fade-*`／`sonner-spin`／`swipe-out-*`。只寫第一段的話，第一次跑就紅 | [#378](https://github.com/DemianLi/nexus-agent/issues/378#issuecomment-5718598887) |
| 5 | 每個 `infinite` 動畫在 reduced-motion 下都有對應：`spin`／`pulse` 用 class 蓋，`sonner-spin` 由 sonner 自己的 media query 關。檢查要認得這兩種寫法 | [#378](https://github.com/DemianLi/nexus-agent/issues/378#issuecomment-5718598887) |
| 6 | axe-core 的 vitest（開發期相依，`src/test/axe.ts`），至少掃四個畫面：核准面板 375 暗、提問面板 375 暗、提問面板 1280 亮、對話流＋輸入框 375 暗 | [#384](https://github.com/DemianLi/nexus-agent/issues/384#issuecomment-5719457797) |
| 7 | 對話列表 `role="log"` 的 `aria-live="off"` 單獨釘一條 | [#384](https://github.com/DemianLi/nexus-agent/issues/384#issuecomment-5719457797) |
| 8 | 提問進度條的 `aria-live` 關掉單獨釘一條 | [#384](https://github.com/DemianLi/nexus-agent/issues/384#issuecomment-5719457797) |
| 9 | `index.html` 內嵌腳本與程式碼用同一個 `localStorage` key（讀腳本文字比對常數） | [#391](https://github.com/DemianLi/nexus-agent/issues/391#issuecomment-5722962752) |
| 10 | 三態各自套出正確結果：淺色沒有 `.dark`、深色有、`color-scheme` 跟著對 | [#391](https://github.com/DemianLi/nexus-agent/issues/391#issuecomment-5722962752) |
| 11 | 沒存過偏好時跟隨系統：stub `matchMedia` 回深色，確認掛上 `.dark` | [#391](https://github.com/DemianLi/nexus-agent/issues/391#issuecomment-5722962752) |
| 12 | 元件原始碼的字串字面值不越過系統的值：不用 Tailwind 預設色板（含 `white`／`black`）、字級只走 `text-stat`／`text-ui`／`text-body`／`text-tip`／`text-micro`、圓角不寫數字任意值、不硬寫色碼、卡片與內層 stage 用 `Surface` 不手寫配方。例外只能列在 `web/src/styles/design-system.test.ts` 的 `ALLOWED`（附理由），列了卻不再命中的條目報錯，所以例外只會變少 | [#1141](https://github.com/DemianLi/nexus-agent/issues/1141) |
| 13 | 建置出來的 CSS 裡沒有只來自測試檔或說明文件的 class。Tailwind 預設掃整個專案，測試的範例字串與文件提到的類別名會被編成真的規則：裸的 `.container`、`.shadow` 會套到不相干的元素。`src/index.css` 用 `@source not` 排除，`web/scripts/check-built-css.mjs` 量產物確認 | [#1141](https://github.com/DemianLi/nexus-agent/issues/1141) |

**靠 review、不寫測試的**：持續動畫只動 transform／opacity（`StatusGlyph` 例外，見 §7）。

**還沒驗過的**：

- 公式的樣子沒有瀏覽器護欄在量：KaTeX 樣式延後載入，不在 `guard/` 測試頁插的樣式表裡。
- 停在**提問**時按停止：`harness/apps/harness/src/turn-cancel.test.ts` 只測了停在核准。模型看到「before dispatch」後會不會重問同一組，要實跑（[#376](https://github.com/DemianLi/nexus-agent/issues/376#issuecomment-5709355235)）。
- `cn` 套件（`web/package.json` 的 `"cn"`）與 clsx＋tailwind-merge 是否完全等價：只驗過 `button`（240 組，差異 0），其他基礎元件沒有比對（[#374](https://github.com/DemianLi/nexus-agent/issues/374#issuecomment-5707786108)）。
- macOS VoiceOver 沒走過，只有 iPhone VoiceOver（[#384](https://github.com/DemianLi/nexus-agent/issues/384#issuecomment-5719457797)）。
- Artifact 沙盒裡的字型載入沒驗（[#377](https://github.com/DemianLi/nexus-agent/issues/377#issuecomment-5717372498)）。

## 12. 維護

- **改 token**：改產生器的輸入，重跑；表與 CSS 跟著出。這份文件只在**目標或階梯**改了才動。
- **改動效**：改共用 CSS。新增或刪掉 `@keyframes` 時，同一個 PR 更新 §11 第 4 條的允許清單。
- **改規則**：改這份文件，PR 內文寫理由。**卡片留言不追改**：它是當初取捨的快照，只有「為什麼」歸它。規則被推翻時，在這裡寫新規則，連到做決定的地方。

## 13. 設計系統

出處：[#2756](https://github.com/DemianLi/nexus-agent/issues/2756#issuecomment-6880263876)。檢驗報告在 [design-system-astryx-audit-2026-11-14.md（封存）](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/design-system-astryx-audit-2026-11-14.md)。

### 13.1 範圍與依據

- **服務對象**：nexus 的 web 與嵌入版 `<nexus-chat>`。不做成獨立套件，不另編版號，版本跟產品走。
- **依據是這份標準**。素材是 repo 的現況與引入的 shadcn、SG。SG 與標準不一致時照標準，用覆寫蓋掉。
- **vendor 檔不動**（§3）。上游改了值而標準沒變時，釘住畫出來的值的測試會紅。預設做法是蓋回標準的值；要採用上游的新值，就改這份。
- **token 的名字沿用 SG 與 shadcn 的**，只在它們沒有的地方加 nexus 的。
- **成文在三份**：這份是規範。[`web/COMPONENTS.md`](../../web/COMPONENTS.md) 是元件目錄與寫法。[`web/GLOSSARY.md`](../../web/GLOSSARY.md) 管用語。

### 13.2 七個環節

| 環節 | 規則在哪 |
| --- | --- |
| 基礎 token | §5（顏色、形狀、字型、互動狀態）、§13.4（各類別的級距） |
| 元件 | §4、`COMPONENTS.md`；分層在 §13.5 |
| 模式 | §4.3、§4.4、§9 |
| 文件 | 上面三份；逐元件的用法在 `COMPONENTS.md` |
| 護欄 | §11、§13.3 |
| 治理 | §12、§13.6 |
| 設計與程式同步 | §13.7 |

### 13.3 什麼算一條規則

- **三樣齊**：成文的規範、對應的 token 或元件、會變紅的測試。規則與擋它的測試同一張 PR 進。
- **在哪一刻擋**：
  - 掃原始碼的測試（`web/src/styles/*.test.ts`、`web/src/components/ui/local-edits.test.ts`）在合併前擋。PR 動到 `web/src` 的 tsx、css 或 `web/tokengen/` 時，CI 輕的模式會跑它們（`.github/scripts/plan_ci.py`）。
  - 真瀏覽器的 `web/guard/` 在排隊合併合併前跑的完整一輪擋；視覺回歸在合進 `develop` 之後由 `develop-cache.yml` 那一輪列出，不擋合併。
  - axe 跑兩層。jsdom 那一層（`src/test/axe.ts`）跟著元件測試在合併前跑，算不了看像素與尺寸的規則。真瀏覽器那一層（`guard/guard.test.ts`）對 `guard/` 的測試頁跑全部規則，含 `color-contrast` 與 `target-size`；總覽與每個子頁亮暗各跑一次（浮層開著、選單展開的樣子在子頁上）。子頁掃描先等內容畫完才掃：新子頁要在 `guard/harness.ts` 的 `OVERLAY_READY` 登記 ready 選擇器，沒登記或等不到就紅。
  - 子頁只畫一塊元件，所以問整份文件結構的規則（有沒有 main、h1、landmark）在子頁上不跑，清單在 `AXE_PAGE_RULES`。
  - 已知的違規列在 `guard/harness.ts` 的 `AXE_KNOWN` 與 `AXE_KNOWN_OVERLAYS`，清單只會變短。
- **無障礙**：WCAG 2.2 AA 是硬門檻（§8）。每個共用元件要有鍵盤與焦點的測試。
- **定期複驗**：每完成一個 Phase，照檢驗報告的量尺抽 5 個元件重評，其中至少 2 個是上次沒過的。分數只當複驗的量尺，不當合併的條件。

### 13.4 有級距的類別

有級距的類別，元件原始碼只用級距上的值；任意值由護欄擋。顏色照 §5。

| 類別 | 級距 | 護欄 |
| --- | --- | --- |
| 字級 | 五階（§5「字型」）；`text-stat` 只給主數字；vendor 另有釘住的值（下面「字級」） | `design-system.test.ts`（任意值連 vendor 一起掃）、`type-hierarchy.test.ts`、`stat-text.test.ts` |
| 圓角 | SG 的階梯加 `--radius-row`（§5「形狀」） | `design-system.test.ts`，連 vendor 一起掃 |
| 間距 | Tailwind 的預設級距（下面「間距」） | `design-system.test.ts`，連 vendor 一起掃 |
| 陰影 | Tailwind 具名的階，或引用 token 的畫法（下面「陰影」）；畫法照 §5「形狀」 | `design-system.test.ts`，連 vendor 一起掃；`border-shadow.test.ts`、`shadow-alpha.test.ts` 管畫法 |
| 層級 | `z-0`、`z-10`、`z-20`、`z-50`（下面「層級」） | `design-system.test.ts`，連 vendor 一起掃 |
| 透明度 | 只定停用與遮罩兩個值：停用是 50（§5「互動狀態」），遮罩是 `--scrim` | 停用：`design-system.test.ts`，連 vendor 一起掃；遮罩還沒有 |
| 時長 | Tailwind 的 `duration-*` 級距；不設動效 token（§7） | `design-system.test.ts` |

外觀護欄不檢查 vendor 的 SG 元件（vendor README「護欄放行」）。這一節有級距的類別除外：間距、任意值字級、數字圓角、陰影、層級、停用的透明度，連 vendor 一起掃。

**間距**：內距、外距、間隙、定位偏移（`p-*`、`m-*`、`gap-*`、`space-*`、`inset-*`、`top-*` 這一類）只用這些級距：0、0.5、1、1.5、2、2.5、3、3.5、4、5、6、7、8、9、10、11、12、14、16、20、24、28、32、36、40、44、48、52、56、60、64、72、80、96；數字 1 是 4px。

- 不寫任意值（`pr-[9px]`），也不寫級距外的數字（`p-13`）。
- `px`、`auto`、`full`、分數（`top-1/2`）與引用 token 的值（`left-(--offset)`、`left-[calc(var(--sidebar-width)*-1)]`）不算任意值。
- 寬高（`w-*`、`h-*`、`max-h-[300px]`）是版面值，不在這條裡。
- vendor 現有的任意值釘住現值：vendor 檔不動，逐條列在 `design-system.test.ts` 的 `VENDOR_PINNED`，清單只會變短。同步上游多出一條時會紅，照 §13.1 處理：用覆寫蓋回級距，或由 demian 核可後列進清單。

**字級**：標準是 §5 的五階，產品原始碼只用這五階。vendor 的 SG 元件另用了幾種任意值（12.5px、12px、13px、11.5px、11px、0.8rem、0.625rem），照現況凍結：vendor 檔不動，逐條列在 `VENDOR_PINNED`，規則同間距。vendor 的 `text-sm`、`text-xs` 是 SG 原樣（§5），不在清單裡。

**停用的透明度**：規則在 §5「互動狀態」，vendor 與產品原始碼都符合。不是停用的半透明（排著的插話 `opacity-70` 這類）沒有級距。

**圓角**：階梯照 §5「形狀」。數字任意值（`rounded-[20px]`）不寫；`rounded-[inherit]` 與引用 token 的算式（`rounded-[calc(var(--radius)-3px)]`）不算任意值。vendor 現有的數字任意值列在 `VENDOR_PINNED`，規則同間距。

**陰影**：用 Tailwind 具名的階（`shadow-none`、`shadow-sm`、`shadow-md`、`shadow-lg` 這一類，`inset-shadow-*`、`drop-shadow-*` 同），或引用 token 的畫法（`shadow-[inset_0_0_0_1px_var(--border)]`）。不寫自己調位移、模糊、顏色的任意值。面的陰影疊層由 SG 的 css 與 token 產生器畫（§5），元件原始碼不重寫。產品原始碼與 vendor 都沒有違規，所以清單裡沒有陰影的條目。

**層級**：只有四層。

| 類別 | 用在 |
| --- | --- |
| `z-0` | 建立疊放脈絡、或明確放回底層 |
| `z-10` | 蓋在同一區塊內容上的一層（固定的側欄、拖曳把手、蓋住整格的點擊區） |
| `z-20` | 同一區塊裡要壓過 `z-10` 的（側欄的收合軌、附件上的操作鈕） |
| `z-50` | 浮層（dialog、popover、選單、tooltip、拖放遮罩） |

不寫別的數字、負值與任意值。浮層之間的先後靠 DOM 順序與 portal，不再加一層。vendor 的 `dropdown-menu.tsx` 有一處 `-z-1`，列在 `VENDOR_PINNED`。css 檔裡直接寫的 `z-index`（`motion.css` 的 `1`、`-1`）不在這條的掃描範圍。

### 13.5 元件的分層

| 層 | 是什麼 | 要有 |
| --- | --- | --- |
| 基礎元件 | `src/components/ui/`：vendor 的 SG 元件與它的 nexus 層 | 文件、測試、目錄裡的預覽 |
| 共用元件 | 兩處以上共用的自製積木（`COMPONENTS.md`「什麼時候抽共用元件」） | 文件、測試、目錄裡的預覽 |
| 畫面專屬元件 | 只在一個畫面用的 | 遵守 token 與 §13.4 |

前兩層的每一個元件，在 [`web/COMPONENTS.md`](../../web/COMPONENTS.md)「共用元件一覽」有一列：用在哪、預覽在測試頁的哪一頁。`src/components/ui/components-doc.test.ts` 守著：`ui/` 的檔與列一一對應，預覽的子頁存在。新抽的共用元件沒加列時，測試擋不到：`ui/` 之外沒有固定的資料夾可以對。

### 13.6 治理

- **要 demian 核可的**：token 的新增、刪除、改值；新增共用元件。
- **dev session 自己決定的**：改既有元件的實作、畫面專屬元件。
- **棄用**：token 或元件標記棄用後，保留一個 Release 再刪。步驟在 [`web/COMPONENTS.md`](../../web/COMPONENTS.md)「棄用」。`<nexus-chat>` 給宿主頁的面，照[升級指南](release.md#升級指南)。

### 13.7 設計與程式同步

- 以 repo 為準。
- 設計稿放在 claude.ai 的 artifact（私有，只有 demian 的帳號打得開）。那裡存 token、元件的預覽、還沒實作的設計稿；規範文字不放那裡。
- token 與元件預覽那一份由 repo 產出（做法在 [`web/COMPONENTS.md`](../../web/COMPONENTS.md)「元件目錄」）。demian 上傳到 artifact。
- 還沒實作的新設計，先在 artifact 出方案；demian 選過再實作（[#1468](https://github.com/DemianLi/nexus-agent/issues/1468#issuecomment-6221153573) Q15）。

### 13.8 視覺回歸

視覺回歸由人擋，不由機器擋。合進 `develop` 之後的 `develop-cache.yml` 那一輪列出畫面有差的測試頁，在對應的 PR 留言；作者要回覆。它不紅、沒有基準圖，沒人回也不擋。做法與為什麼不放在 PR 上擋，見 [`web/COMPONENTS.md`](../../web/COMPONENTS.md)「視覺差異」。

## 14. 改 web 時的規則

改 `web/` 時才用到的規則。程式放哪個資料夾、誰可以 import 誰，見 [`ARCHITECTURE.md`](../../web/ARCHITECTURE.md)。怎麼加元件，見 [`COMPONENTS.md`](../../web/COMPONENTS.md)。

### 14.1 UI/UX 的參照

**web 的 UI/UX 不在〈技術實現標準〉（[`contributing.md`](contributing.md#技術實現標準)）範圍內**：視覺、設計 token、互動、動效。基底、SG、Libraries.dev、vendor 規則與數值的依據只寫在 §3。無障礙門檻在 §8；對比度目標與焦點外框的數值在 §5，reduced-motion 在 §7。

- tool-run、reasoning-row、status-line、context-meter、changes、question-panel、composer 這 7 組用 SG 自家的 AI 元件。wire 到 props 由本專案的轉接層接。
- AI 專屬元件（思考過程、工具呼叫、核准、串流回覆這類）另以 [beautiful-ui](https://github.com/slev12397/beautiful-ui) 為參考對象。**不安裝、不複製程式碼**；要吸收就用本專案的元件與設計數值重寫。比對與取捨見 [`beautiful-ui-comparison.md（封存）`](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/beautiful-ui-comparison.md)。SG 是例外，照 §3 的 vendor 規則。
- dsh 在 UI/UX 上**最多只參考元件的多樣性**（有哪些元件、哪些面）。不拿 dsh 當建議的依據，也不寫對照紀錄。會動到執行語意的介面行為（例如按下去這一輪停不停）仍照 [`contributing.md`](contributing.md#技術實現標準)〈技術實現標準〉。
- 觀測分頁的執行時間線（§4.5）依 [#3944](https://github.com/DemianLi/nexus-agent/issues/3944) 重寫，不是照 dsh 或 PenguinHarness 的元件。

### 14.2 畫面上的文字

> 每個元素都必須提供其他元素還沒表達的資訊；能用版面結構傳達的，就不要再用文字重複。先設計出不靠文字也看得懂的結構，只在結構表達不了的地方才補上文字。

**先畫結構，再決定哪裡補字。** 分組、層級、先後、目前在哪、狀態，先用位置、對齊、間距、縮排、字重、顏色、圖示表達。蓋掉所有文字之後還讀得懂誰屬於誰、哪個是主的、現在在哪，才開始補字。

**逐個元素問：拿掉它，少了什麼資訊？** 什麼都不少，就從下面三種處理裡挑一種：

- **刪掉**：別的元素已經講過的。例如區塊標題重述它所在的面板，或已經高亮的那一列又寫「目前這條」。
- **縮短**：資訊本身需要，但句子比資訊長。例如「以下是…」「這裡會顯示…」這類開場，或後面補上的理由。
- **改用結構**：文字在描述位置或關係時，改由位置或關係本身表達。例如接續的位置用分隔線標出，不再寫一段說明。

同一件事在畫面上只由一處講。數量、狀態、名稱出現在兩處以上時，先決定由哪一處負責，其他地方拿掉，或只放指向它的入口。

**按鈕不逐一解釋。** 有可見文字的按鈕不加 tooltip。只有圖示的按鈕一律有 `aria-label`；tooltip 只給意思不明顯的圖示。意思明顯、不加 tooltip 的只有這幾種：關閉、送出、複製、搜尋、側欄開合。要把別的圖示加進這份清單，在 PR 內文寫明，審查同意才算。

**不算多餘的：**

- 讀屏專用的名稱（`aria-label`、`sr-only`）。不占畫面，結構也代替不了。可見的字拿掉之後，原本靠它當名稱的元件要把名稱改放到這裡。
- 規格 [§8](#8-無障礙) 要求的字，例如工具卡「狀態一定有字」、空內容列的 emptyNote。這些可以縮短、改位置，但不能拿掉。
- 錯誤訊息裡告訴使用者下一步怎麼辦的那句。只檢查重複，不檢查長度。
- 給開發或維運的人看的說明（版本、限制、數字口徑）不在這條的豁免範圍。它們不應該常駐在使用者的畫面上：搬到 [`docs/operations/`](../README.md) 或 `docs/reference/` 底下那個主題的文件，或收進按了才展開的地方。

改用結構時，要是需要的圖示或 token 設計系統還沒有，記到 [#2916](https://github.com/DemianLi/nexus-agent/issues/2916)，不要在元件裡自己加。

**畫面讀不懂時改版面。** 先改結構與互動，文字放在最後。web PR 的前後截圖照這一節自審，並讓截圖看得出改的是排版或互動。verifier 驗收時照這一節對截圖，有多餘的字判 NOTES。

## 15. 登入與帳號

獨立頁面用帳號密碼登入；serve 那一側的規則見[帳號查閱表](../reference/accounts.md)。程式在 `web/src/features/account/`，入口在 `web/login.html` 與 `web/src/app/login/main.tsx`。嵌入版 `<nexus-chat>` 的登入由宿主頁管，這一節不適用。

**登入頁**（`login.html`，Vite 的第二個入口，`base: './'`，資源網址相對）：

- 內嵌的主題腳本與 `index.html` 同一份（§6，`theme.test.tsx` 兩頁都驗）；`lang="zh-Hant"`，標題「登入 · nexus-agent」。
- 視窗正中一張 `Surface`（`raised`），寬到 `max-w-sm`，窄螢幕留 `p-4`。
- 欄位：帳號（`autocomplete="username"`）、密碼（`current-password`）。
- 帳號與重設符記這類識別字欄位關掉自動修正（`autocapitalize="none"`、`spellcheck={false}`），也不擋貼上（`features/account/field.tsx`、`features/account-admin/field.tsx`）。
- Tab 順序就是畫面順序：帳號 → 密碼 → 送出。掛上時焦點在帳號欄；Enter 在任一欄都送出。
- 欄位與按鈕的觸控高度 44px，`lg` 以上回到 36px（§9）。用既有的 `h-11 lg:h-9`，不加 token。
- 成功換頁用 `location.replace`（`./`）：按上一頁回不到表單。
- **改用重設符記登入**：
  - 送出鈕下面一顆 `link` 樣式的切換鈕「改用重設符記登入」，Tab 順序排在送出之後。
  - 切過去之後：標題換成「用重設符記登入」，多一句說明；第二欄換成重設符記（`type="password"`、`autocomplete="one-time-code"`），送 `auth/token-login`；焦點回到帳號欄。同一個位置的「改用密碼登入」切回來。
  - 符記不對、用過或過期，都是同一句（serve 一律 401）。
  - 符記登入時 serve 一定回 `mustChangePassword: true`，接著走下面的「要換密碼」，改好才進對話。
  - 符記由帳號管理發（見下面〈帳號管理〉）。
- 對話中途失效被導回來的，標題下多一句「登入已失效，請重新登入。登入後回到原本的對話。」（一般進來的沒有）。

**失敗訊息**放在常駐的 `role="alert"` 容器裡：先掛空的，再填字；每次送出先清空，同一句才會再被唸一次。

| 情況 | 畫面 |
| --- | --- |
| 401 與其他認不得的回應（帳號不在、密碼錯、停用、鎖定都是這個） | 同一句，不分原因 |
| 429 | 「嘗試太頻繁」那一句 |
| 請求沒有出門或沒有回來 | 「連不上伺服器」那一句 |
| 漏填 | 說哪一欄，焦點移過去，不送請求 |

送出中的鈕用 `aria-disabled`，不用 `disabled`：焦點不丟。再按不會送第二次。

**要換密碼**（serve 回 `mustChangePassword: true`：符記登入，或密碼超過 `passwordMaxAgeDays`）：同一張卡換成新密碼與確認兩欄（`new-password`），焦點落在新密碼欄。改好才換頁；沒改好不放進對話。改密碼時登入失效（401），回到登入那一步並說一聲。

**對話中途登入失效**（獨立頁面的上行或下行回 401，`createAgentConnection` 的 `onSignedOut`）：**導回登入頁，不蓋框**。程式在 `web/src/features/account/handoff.ts`，狀態都放這個分頁的 `sessionStorage`。

- **閒著的分頁也會發現**：
  - 登入在別處被作廢（別的分頁登出、從別的登入改密碼、管理員停用帳號）時，serve 關掉這次登入開著的下行（[#3845](https://github.com/DemianLi/nexus-agent/issues/3845)）。
  - 頁面照斷線重連，第一次重連最多等 500 毫秒（`reconnect.ts`）。升級被拒、退回 SSE 拿到 401，就走這條路；不用等使用者送東西。
  - 閒置逾時與滿 12 小時不會一到時間就關線：要等這次登入的下一個請求、或任何人登入時才發現。
- 失效當下存三樣：輸入框裡的字、在哪一則對話、當時是哪個帳號（登入頁成功時記下的；serve 沒有「我是誰」的端點）。然後 `location.replace('./login')`。附件不留。
- 同時好幾個 401 只導一次。導的途中不跳 toast，畫面上也沒有「401 unauthorized」字樣。
- 登入頁多一句失效的說明（見上）。
- **同一個帳號登回來**：回到暫存裡記的那則對話，暫存裡有字就放回它的輸入框。草稿是空的也開那一則，只是沒有字可放。網址不帶對話；不用 `nexus.threads.current`：那個值所有分頁共用，記的是最後切換到的那一則。
- **換了別的帳號**：暫存直接丟掉，也忘掉記著的那一條（那是上一個人的）。
- 不知道失效前是誰（這個分頁沒在登入頁登入過）時，分不出是不是同一個人，一律當成換了人：草稿不放回，記著的那一條也忘掉。
- 登入走完回到對話頁，焦點落在輸入框。一般登入也一樣；重新整理等一般載入不搶焦點。
- 對話頁是 `replace` 換掉的：按上一頁看不到前一個人的對話。跟登出一樣，bfcache 還原的那種由 `useBfcacheReload` 接。

**登出**：頂列主題鈕右邊的圖示鈕（`aria-label="登出"`，`size-11 rounded-md lg:size-9`，同頂列其他圖示鈕）。按下去送 `auth/logout`；成功或失敗都 `location.replace('./login')`。頁面從 bfcache 還原（`pageshow` 的 `persisted`）時重新載入：登出後按上一頁看不到對話。

**帳號管理**（程式在 `web/src/features/account-admin/`；serve 那一側的端點與「誰能動誰」見 [帳號查閱表](../reference/accounts.md)）：

- **入口**：頂列主題鈕左邊的圖示鈕（`aria-label="帳號管理"`，尺寸同登出鈕）。對話頁載入時讀一次 `GET auth/accounts`；拿得到清單（兩種管理員）才畫這顆鈕。一般使用者被角色閘擋成 403，頂列上沒有它。serve 沒有「我是誰」的端點，畫面也不另記角色。
- **對話框**：SG `Dialog`，寬到 `sm:max-w-2xl`，高度到視窗減 2rem，清單在裡面捲。每次打開都重讀清單，關掉就整個卸載。
- **清單**：`<ul aria-label="帳號清單">`，一列一個帳號。
  - 每列寫帳號、角色、狀態（`Badge`：已停用、閒置過久、啟用中；停用優先）、最近登入（沒登入過寫「沒登入過」）。有待用的重設符記時，另加一個 `Badge`。
  - 窄螢幕的操作鈕排到資訊下面；`sm` 以上排在同一列右邊。
  - 沒有 table 元件，不新增共用元件。
- **操作鈕只照 serve 給的每一列 `canManage` 畫**：停用或啟用（看那一列現在停用了沒）、發重設符記。名稱是「動作 帳號」，例如「停用 alice」。
  - 畫面不另算誰能動誰。自己那一列 serve 給 `false`。
  - 每次改動之後重讀清單，狀態以 serve 回的為準。被拒（403）時說一聲「你不能管理這個帳號。」再重讀。
- **建立帳號**：清單的 `creatableRoles` 不是空的，才有「建立帳號」鈕。
  - 按下去開另一個 `Dialog`：帳號、角色、初始密碼。角色是一排 `aria-pressed` 的按鈕，只列 `creatableRoles`；只有一種就預先選好。
  - 漏填時說哪一欄，焦點移過去，不送。
  - 建好的帳號第一次登入要先換密碼。
- **重設符記只顯示一次**：
  - 發出來時開一個 `Dialog`：唯讀欄位裡是符記的值，附「複製」與「關閉」。
  - 值只在元件的 state 裡，不進 storage 或網址。關掉（按鈕、Esc、點外面）就丟掉；重新打開帳號管理或重新整理都拿不回來。清單只看得到「有待用的重設符記」。
  - 複製成了，鈕上的字換成「已複製」。焦點還在鈕上，不另開 live region。
  - `navigator.clipboard` 只在安全來源有。用 http 開的內網拿不到時：焦點移到欄位、字選好，欄位 `aria-describedby` 指的說明換成請人自己按複製鍵的那一句。
- **登入失效**：帳號管理對話框裡任何一個請求回 401，走上面〈對話中途登入失效〉同一條路（`App` 的 `onSignedOut`）。

**MCP 連線**（程式在 `web/src/features/mcp-admin/`；serve 那一側的端點、稽核與 `unsupported` 見 [MCP 連線查閱表](../reference/mcp-connections.md)）：

- **入口**：頂列帳號管理鈕左邊的圖示鈕（lucide `Server`，`aria-label="MCP 連線"`，尺寸同登出鈕）。對話頁載入時送一次 `HEAD admin/mcp-servers`；回 204（開發者管理員，而且有宿主）才畫這顆鈕。其他角色 403、macOS 原生的開發路徑 409，頂列上沒有它。這一下不碰宿主、不記稽核。
- **對話框**：同帳號管理（SG `Dialog`，寬到 `sm:max-w-2xl`，清單在裡面捲）。關掉就整個卸載。說明一句：連線整台主機共用，操作會影響所有對話。
- **清單**：`<ul aria-label="MCP server 清單">`，一列一台。
  - 每列寫名字，名字下面每一份連線一個狀態 `Badge`（已連線、連線中、重連中、連不上、沒關乾淨、已停用；連線中、重連中帶「第 n／m 次」，連不上後面接會不會再試）。`Badge` 下面寫「上次失敗 日期 時分秒：原因」，已連線、已停用不寫；原因的字照 serve 給的代碼在 `copy.ts` 挑，不認得的指向伺服器日誌。時間用瀏覽器的時區，不寫「幾分鐘前」。池裡還沒有的寫「還沒連線」。同一台有好幾份時，`Badge` 的 `title` 是那一份的標籤。
  - 操作鈕：還沒連線的沒有；全部停用了只有「啟用」；其他是「重連」「停用」。名稱是「動作 名字」，例如「停用 docs」。窄螢幕排到資訊下面，`sm` 以上排在同一列右邊。
  - 同名的幾份標籤一樣，照 serve 的順序用位置當 key。
- **自動更新**（`use-mcp-servers.ts`）：打開就讀，上一次回來之後隔 5 秒再讀，不重疊，一次最多等 10 秒。分頁在背景就停，切回來馬上讀；關掉對話框就停，還沒回來的也取消。
  - 更新失敗時清單留著，上面寫「更新失敗，以下是 時分秒 的狀態」，成功就拿掉。不加 live region，也不動 `role="alert"` 裡上一個動作的錯誤。
  - 更新讓鈕換掉或移動時，500 毫秒內全部的操作鈕按不動（`aria-disabled`，焦點留著）。焦點所在的鈕不見了，移到同一列的第一顆鈕；那一列沒有鈕了，移到清單的外框。
- **操作**：從送出到重讀完，不自動更新，也不收第二個動作；送出之前還沒回來的讀取丟掉。
  - 動作與重讀各最多等 10 秒，到了就說「不確定有沒有做成，請看更新後的狀態」，放開按鈕，恢復自動更新。
  - 每次操作之後重讀，狀態以 serve 回的為準。失敗時在常駐的 `role="alert"` 說一聲：宿主拒絕或連不上宿主，照 serve 回的 `message` 寫原因。
- **登入失效**：對話框裡任何一個請求回 401，同帳號管理走 `App` 的 `onSignedOut`。載入時那一下 `HEAD` 回 401 只是不畫入口。

**使用統計**（殼與共用的日期在 `web/src/app/usage/`，統計在 `web/src/features/usage-stats/`，對話檢索在 `web/src/features/conversation-search/`；條件、數字與端點見 [統計](../reference/usage-stats.md)、[對話檢索](../reference/conversation-search.md)）：

- **入口**：頂列 MCP 連線鈕左邊的圖示鈕（lucide `ChartColumn`，`aria-label="使用統計"`，尺寸同登出鈕）。跟帳號管理鈕同一個條件：拿得到帳號清單才畫。
- **一整頁**：用 SG `Dialog` 蓋滿視窗，底下的對話不卸載，草稿與連線留著。關掉時焦點回到打開它的鈕。掛在 `App` 那一層，不在對話標頭裡：唯讀檢視裡的卡片會找右側欄的 context，找到就會動到底下那條對話的右側欄。
- **兩個分頁**：「統計」在前、「對話檢索」在後，兩格都一直掛著。檢索還沒查過時，日期跟著統計；查過之後（自己按查詢或點過去）有自己的日期，跟著它的結果，在統計換日期不會動到它。切回統計會重讀，同一段日期先留著舊的數字。
- **統計**：四個大數字先畫，趨勢圖、排行、其他數字下一輪再畫。有底線的題數都是鈕：換到檢索、填好同樣的條件、直接查，焦點落在檢索的分頁上；統計的日期不變。在檢索改日期，統計也一起換。算不出來的地方寫原因，不寫 0。
- **標籤管理**（`web/src/features/topic-admin/`）：「管理標籤」在排行右上角，開 SG `Dialog`，一次一個動作、送看到的那一格；一列只畫做得了的動作。別人剛改過就換成現在的內容並說明。檢索的條件有「其他」時，結果上面多一欄新增標籤。
- **補貼**：在「未標記」那一行下面，日期與截止時間同旁邊的數字。先寫要送幾次才有鈕，不另開確認框；在做時換成進度與「停止補貼」，每秒問 serve。按的鈕換掉而焦點掉了，才接到這一區。改了清單或補完，統計馬上重查；檢索等看得見才照原樣重查，因為會記稽核。
- **趨勢圖**（`trend-chart.tsx`，自己畫 SVG）：長條是提問次數（左軸），折線是使用人數（右軸），共用格線。長條與折線用 `--chart-2` 與 `--chart-5`，暗色用 `--chart-4` 與 `--chart-1`。一格至少 24px 而且放得下數字時，數字寫在圖上、一格一顆鈕；放不下時整張圖是一根 `role="slider"`，數字寫在圖下面：指到只預覽，按一下或用鍵盤移到才算選到、才有「看這幾題」。
- **日期**：今天、最近 7 天（預設）、最近 30 天、本月、自訂，照 serve 給的時區算，時區寫在標題旁邊。
- **選項的樣子**：一排 `aria-pressed` 的按鈕，選到的多一個勾，不只靠底色。選項多的收進 `Popover`，收著時按鈕上寫選了哪幾個。
- **檢索按了「查詢」才查**，打開時不查：看到別人的對話就會記稽核。
- **結果**：一列一段對話。按標題打開唯讀檢視；按「命中 n 題」才去拿那幾題。捲到底自動載入下一批，同一個位置一直有按鈕；沒載成就只等人按。
- **不當成 0 題**：還在整理（寫進度，每秒再問一次）、這台查不了、稽核寫不進去，各有一句話，這時不寫題數。有對話讀不了、或有對話行程沒寫完，寫在題數下面。
- **唯讀檢視**：蓋在結果上面，結果留著（`inert`）。只給 `Transcript` 歷史，不給分支、評分、下載、子代理的控制，所以沒有會改到對話的鈕。`Transcript` 的 `reveal` 讓它停在點進來的那一題；給了 `reveal` 的不登記定位（`locate.ts` 只認一個對話區）。回到結果時焦點還給原本那顆鈕。按 Escape 先收它（更正標籤也是），再按一次才關整頁。往前翻不到那一題時，原因與「再試一次」放在對話外面；接上之後才捲過去，人自己捲過就不動。
- **登入失效**：任何一個請求回 401，走 `App` 的 `onSignedOut`。
- `web/e2e/conversation-search.e2e.ts` 、`usage-stats.e2e.ts` 與 `label-admin.e2e.ts` 守著整條路。

**頂列的「更多」**（`web/src/app/top-bar.tsx`）：640 以下而且是管理員時，使用統計、MCP 連線、帳號管理、主題、登出收進一顆 `DropdownMenu`（lucide `Ellipsis`，`aria-label="更多"`）。一般使用者只有主題與登出兩顆，照放。對話框掛在兩種排法外面，跨過 640 時不卸載，關掉後焦點落在現在的那顆鈕。同一支 e2e 量 360 寬時頂列不超出畫面。

## 16. 渲染、安全與效能

**模型輸出的 markdown**（`web/src/shared/markdown/render.tsx`；模型的輸出當成不可信的內容）
- raw HTML 一律當文字畫，不解析（`text.test.tsx` 的 `<img onerror>` 那條釘住）。
- 連結只放行 `http`／`https`／`mailto`，其他協定與相對路徑只留文字；外部連結帶 `target="_blank" rel="noopener noreferrer"`。
- **圖片不自動載入**，畫成指向原圖的連結（文字是 alt）：自動載入等於讓一段回覆替使用者發出請求，網址裡可以帶資料。
- 寫進 HTML 的地方只有兩處，餵的都不是模型的原文：
  - 程式碼區塊的 `dangerouslySetInnerHTML` 只吃 shiki 產生的 HTML（`code-block.tsx`，語言只從允許清單取）。
  - KaTeX 的輸出經 `DOMParser` 轉成 React 元素（`katex.tsx`），不開 `trust`：`\href` 這類指令不會變成連結。
- 新增寫進 HTML 的地方，要在這裡登記。
- 沒有第三方腳本與分析服務，畫面不會替使用者向外發請求。

**分批載入**
- KaTeX（連同樣式與字型表）、帳號管理面板、使用統計那一頁、交付預覽、觀測分頁延後載入（`React.lazy`），第一次掛上才抓（重新整理時存下的作用分頁是觀測或交付，就一開始抓）。外面包 `shared/lib/deferred.tsx`：載入中畫讀取中那一格（公式畫 TeX 原文）；抓不到或畫的時候丟錯，面板講「重新整理後再試」（字色用 `--destructive`）、公式停在原文。
- 首屏（進入點與它靜態帶到的 chunk、CSS）gzip 上限與不准回到首屏的模組在 `web/bundle-budget.ts`，`vite build` 超過就失敗。嵌入版 `embed.js` 是單一檔，不分批。`embed.js` 與登入頁沒有量大小。

**串流與主執行緒**
- 逐字片段按動畫幀合併，才交給 React。結構事件（新的一則、工具、收尾、待決）當場交（`shared/connection/frame-publisher.ts`）。
- 串流中的 markdown 凍結前面講完的區塊，每個片段只重解、重畫最後一段（`shared/markdown/text.tsx`）。
- 串流中的程式碼區塊增量高亮。
- 程式碼區塊進畫面才高亮（`use-viewport-highlighting.ts`）。
- 高亮有單行長度上限與每次的總時間預算；超過的畫純文字（`highlight.ts` 的 `HIGHLIGHT_LINE_MAX_CHARS`、`HIGHLIGHT_BUDGET_MS`）。

**看不到的不先做**
- 圖片與圖表帶寬高（`features/figure/card.tsx`）。
- 已送出附件的縮圖進畫面才拿（`features/attachments/sent.tsx`）。
- 交付預覽每 `BLOCK_LINES`（20）行包成一塊 `content-visibility: auto`，配估計尺寸（`features/deliverable/preview.tsx`、`styles/preview.css`）。
- 對話逐則的 `content-visibility` 見 §9 的 `message-scroller`。
- 持續動畫在畫面外與背景分頁停下，見 §7。

**日期與時間**
- 分組（今天、昨天、這週）照當地的日曆日算：取兩天的年月日，用 `Date.UTC` 相減，再除以一天的毫秒數。不拿兩個時間戳直接相減，夏令時間那天才不會差一天（`features/threads/groups.ts`）。
- 顯示的格式器與分組用同一個瀏覽器時區。
- 跟 serve 給的時刻比的倒數（嵌入版的換票提醒、狀態列的經過時間）用 serve 的時鐘換算（`shared/connection/server-clock.ts`）；還沒有樣本時才用瀏覽器的。
- 兩個瞬間的差（例如「最近刪除」還剩幾天）用毫秒算就對。

**搜尋片段**：側欄搜尋的命中用 `<mark>` 標亮，切段在 `features/threads/search.ts` 的 `highlightMatches`，`list.test.tsx` 釘住。
