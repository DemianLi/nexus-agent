# web 新增元件規則

給「要在 `web` 加元件、改樣式」的人。詞（基礎元件、積木、配方……）的定義在 [`GLOSSARY.md`](./GLOSSARY.md)。**值**（色碼、字級、圓角、時長）不在這裡，在 [`docs/development/web-ui.md`](../docs/development/web-ui.md)；這裡只講**該放哪、該用什麼、什麼會被擋**。什麼算一條規則、元件分哪三層、哪些改動要 demian 核可，見規格 §13。來歷見 [#1141](https://github.com/DemianLi/nexus-agent/issues/1141)。整體長什麼樣、參考過哪些元件庫，見 [`web-design-style.md（封存）`](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/web-design-style.md)。

## 放哪一層

切片、共用層、組裝層怎麼分、誰可以 import 誰，見 [`ARCHITECTURE.md`](ARCHITECTURE.md)。這張表只講元件。

| 層                                        | 放什麼                                        | 規則                                                                                                                                                                                                                               |
| ----------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/components/ui/`                      | vendor 的 solid-glass 元件的 nexus 層（全部） | 只轉出 `src/vendor/solid-glass/components/ui/` 的原檔；加或更新照 vendor README 的「同步」（規格 §4.1）。本地修改寫在這一層或覆寫檔，登記在 [vendor README](src/vendor/solid-glass/README.md) 的「本地修改」。自己的元件不要放這裡 |
| `src/features/<切片>/`、`src/app/`        | 我們自己的元件                                | 切片按功能分（`tool/`、`threads/`、`queue/`…），組裝層放 `app/`，檔名不重複資料夾名                                                                                                                                                |
| `src/shared/blocks/`                      | 兩處以上共用的自製積木                        | 見下面「什麼時候抽」                                                                                                                                                                                                               |
| `src/shared/lib/`、各切片裡的 `*-view.ts` | 不畫畫面的邏輯與投影                          | 元件只讀它的結果                                                                                                                                                                                                                   |
| `src/styles/`、`src/index.css`            | token 與全域樣式                              | token 只在這裡定義                                                                                                                                                                                                                 |

## 只能用系統的值

`src/styles/design-system.test.ts` 會掃元件原始碼的字串字面值，下面這些寫了就紅：

- **顏色**：只用語意 token（`bg-card`、`text-muted-foreground`、`bg-muted`…）。不用 Tailwind 預設色板（`bg-red-500`、`text-white`、`bg-black/50`），不寫 `#fff`、`rgb(…)`。浮層的遮罩走 `--scrim`（vendor 的 dialog、alert-dialog、sheet 已由覆寫檔接上，自己寫的遮罩用 `bg-(--scrim)`）。
- **字級**：只有 `text-stat`／`text-ui`／`text-body`／`text-tip`／`text-micro` 五階。不用 `text-xs`／`text-sm`／`text-base`／`text-lg`，不寫 `text-[13px]`。`vendor/` 裡 SG 元件現有的任意值字級釘在測試的 `VENDOR_PINNED`。
- **停用的透明度**：規則見 [`docs/development/web-ui.md`](../docs/development/web-ui.md) §5「互動狀態」。
- **表面**：卡片與內層底用 `Surface`，不手寫 `bg-(--hover-faint) shadow-[inset_0_0_0_1px_var(--border)]`、`bg-card rounded-3xl`、`bg-card border rounded-3xl`。
- **展開箭頭**：用 `Chevron`（照 SG 朝右、打開轉 90 度，#1687），不手寫 `transition-transform … rotate-90`（或跟著 `data-state=open` 轉的 `rotate-*`）。
- **可展開列**：用 `RowTrigger`，不手寫 `hover:bg-muted … w-full … text-left … min-h-11`。
- **對話泡泡**：用 `ChatBubble`，不手寫 `rounded-3xl px-4 py-2.5`。
- **程式碼小框**：用 `MonoBlock`，不手寫 `bg-muted … rounded-lg p-2 font-mono`。
- **多行輸入**：`ui/` 以外不寫原生 `<textarea`，用 `ui/textarea` 的 `Textarea`。
- **時長**：只用 Tailwind 的 `duration-*` 級距（0、75、100、150、200、300、500、700、1000），不寫 `duration-[200ms]`、`duration-(--x)`、`duration-137`，也不寫 `animation-duration-*`（#1827 D21，照 SG）。這條連 `ui/` 一起管。`vendor/` 裡 SG 元件寫的 `duration-*` 原樣留著，進出場的時長就照它（#1687）。
- **高亮**：程式標出來的那一格（例如「看這一輪」的 `data-revealed`）在 `styles/solid-glass.overrides.css` 畫外框，不用 `ring-*`。被程式聚焦的元素 `:focus-visible` 時，ring 會被清掉。
- **焦點外框**：不寫 `focus-visible:ring-*`，`ui/` 的 nexus 層也一樣；只有 vendor 上游原樣的檔留著它自己的。全域已經畫 outline，`styles/solid-glass.overrides.css` 把 ring 清掉了（solid-glass 自己帶回 ring 的選擇器也照抄壓掉），寫了也畫不出來；配上 `outline-none` 就完全看不到焦點。外框被 `overflow-hidden` 裁掉時用 `focus-visible:-outline-offset-2` 畫在裡面。外框寫在該檔的 layer 外，`outline-none` 擋不掉；文字輸入框（`input`、`textarea`）不畫，它們用邊框變色或群組外框，**邊框變成文字色**（solid-glass 原本畫成灰線，覆寫檔換回來，`styles/focus-line-suppression.test.ts`）；真的自己畫了別的焦點樣子（例如整條變色），標 `data-focus="custom"` 才不畫外框（`styles/focus-outline.test.ts` 守著）。
- **圓角**：走階梯（`rounded-md`…`rounded-3xl`、`rounded-full`）或有名字的 `rounded-row`。不寫 `rounded-[20px]`。
- **陰影**：用具名的階（`shadow-sm`、`shadow-md`…）或引用 token 的畫法，不寫自己調的 `shadow-[0_2px_8px_#0003]`。
- **層級**：只用 `z-0`、`z-10`、`z-20`、`z-50`（各層的用途在 [`docs/development/web-ui.md`](../docs/development/web-ui.md) §13.4）。不寫別的數字、負值與 `z-[60]`。
- **間距**：內距、外距、間隙、定位偏移只用 Tailwind 的預設級距（清單在 [`docs/development/web-ui.md`](../docs/development/web-ui.md) §13.4）。不寫 `p-[9px]`、`p-13`；`px`、`auto`、分數與引用 token 的算式可以。寬高不在這條裡。`vendor/` 裡 SG 元件現有的任意值釘在測試的 `VENDOR_PINNED`。
- 需要一個系統裡沒有的值 → **先在規格與 `index.css` 加一階**（有名字、有理由），不要寫任意值。

真的要例外：列進該測試的 `ALLOWED`，附理由。**例外只會變少**：列了卻不再命中的條目會報錯。

## 外觀原則

三條，來自 beautiful-ui 的比對（[`beautiful-ui-comparison.md（封存）`](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/beautiful-ui-comparison.md) §3，[#1307](https://github.com/DemianLi/nexus-agent/issues/1307)）。都是我們已經在做的事，寫下來讓新元件照做。

- **顏色只當點綴**。畫面以中性灰為主；帶色相的只有語意 token（brand、success、destructive、SG 的 `status-*`），用在狀態、焦點、需要人注意的地方，不拿來鋪大面積。原生色板與硬寫的色碼由 `design-system.test.ts` 擋；「彩色面積不能大」量不出來，靠 review。
- **次要靠顏色，不靠字重；次要色本身要過 4.5:1**。說明、附註、時間一律 `text-muted-foreground`，不要把字變細（細字在中文與小字級下先糊掉）。`font-thin`／`font-extralight`／`font-light` 會被 `design-system.test.ts` 擋下。次要色的對比度由 `tokens-contrast.test.ts` 守著——次要色看不清楚，就等於沒寫。
- **一個面一顆實心按鈕**。一張卡、一個面板、一列操作裡，只有主動作用實心（`Button` 預設 variant）；其他用 `outline`、`ghost`、`secondary`。按壓縮放也只給實心主按鈕（規格 §7）。條件渲染會讓同一個檔裡兩顆實心按鈕不同時出現，靜態量不準，**不寫測試，靠 review**。

陰影也照同一個方向：亮色每一層投影的透明度有上限，上限是 solid-glass 現在的值（浮起來的那一層 `--glass-shade` 0.28、貼地的 `--glass-contact` 0.06……全表在 `src/styles/shadow-alpha.test.ts`），只准一樣或更淡，不要把一層調濃（[#1468](https://github.com/DemianLi/nexus-agent/issues/1468#issuecomment-6221153573) Q8 外觀照 solid-glass，[#1512](https://github.com/DemianLi/nexus-agent/issues/1512)）。`guard/guard.test.ts` 在真的 Chrome 裡量元件的每層投影。暗底上投影要更濃才看得到，不套上限。

## 字級的主次

五階各有用途（[#1281](https://github.com/DemianLi/nexus-agent/issues/1281)）：

| 階                    | 用在                                                                                                           | 例                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text-stat`（20／28） | 只給主數字；單位用 `text-ui`                                                                                   | 用量環明細的百分比                                                                                                                                                                                                                                                                                                                                                                                                  |
| `text-body`（14／23） | 內文，與本來就是內文大小的按鈕、選單項                                                                         | 對話、`Button` 預設（vendor 原文寫 `text-sm`，同字級）、下拉選單與 cmdk 的項目、右側欄的分頁鈕                                                                                                                                                                                                                                                                                                                      |
| `text-ui`（13／18）   | **可以點的**與**當標題的**小字                                                                                 | 小字的可展開列（待辦、送出佇列、觀測與成本分頁的列）、輸入框底列的膠囊鈕、「這一輪的過程」、成本分頁的區段標題、卡片標頭（計劃、等待核准）；工具卡與工具段那一列的字照 SG（vendor `tool-steps` 寫死 13px／12.5px，#1682）；思考過程照 SG（vendor `reasoning` 標題 12.5px、內文框 13px，#1683）；狀態列執行中那一列照 SG（vendor `turn-status` 寫死 12.5px、高 20px，#1684；其他支仍是 `text-body`，落差記在 #1688） |
| `text-tip`（12／16）  | 小字說明、附註、時間、計數                                                                                     | 工具名與摘要、`Badge`（vendor 原文寫 `text-xs`，同字級）、`xs` 按鈕（vendor 原文寫 `text-xs`：外觀照 SG，#1468 Q8、Q19 拿掉了 #1281 按鈕那一條，下面「按鈕不縮成 `text-tip`」管的是產品原始碼）、tooltip、快捷鍵提示、時間戳、popover 裡數字上面的欄位名、卡片裡單一區塊上面的小標籤（「子代理的對話」；工具卡的「參數」「結果」「錯誤」是 SG 結果框的標題，照 SG）、錯誤與提示句                                   |
| `text-micro`（11）    | 只有程式碼區塊的語言標籤。它在 CSS 裡用 `var(--text-micro)`，不是 class，所以搜 `text-micro` 這個 class 搜不到 | 回覆裡程式碼區塊左上角的「ts」（`src/styles/markdown.css` 的 `.md-code-lang`）                                                                                                                                                                                                                                                                                                                                      |

怎麼判：

- **先看能不能點**。按鈕、觸發鈕、選單項本身不縮成 `text-tip`。裡面夾的計數、時間、`font-normal` 附註另外標 `text-tip`，不要跟著外層一起變大。
- **再看是不是在幫一群東西命名**：卡片的標頭、清單或群組的標題、區段標題。不可點的也算；同一欄裡可點的群組標題（側欄「已封存」）與不可點的（「今天」）要一樣大。卡片**裡面**只標一塊內容的小標籤（工具卡的「結果」）不是在命名一群東西，是附註，留 `text-tip`。
- **同一串清單的列跟著可點的列走**：觀測分頁的列有能展開的（`ExpandableLine`）與不能展開的（`StaticLine`），兩種都是 `text-ui`，不然相鄰的列一大一小。
- **等寬的內容不是標題**：diff、讀檔、搜尋結果、`MonoBlock`、工具卡上的路徑都留 `text-tip`。路徑本身就是那顆鈕的字時（改動清單的列、審閱分頁選檔案的鈕）才是 `text-ui`。
- **只動 12 的那一層**：已經是 `text-body` 的按鈕與選單不降成 13。

機械判得出來的那一半有護欄：按鈕、`RowTrigger` 與其他觸發鈕、選單項自己的 `className` 寫了 `text-tip`／`text-micro` 就紅（`src/styles/type-hierarchy.test.ts`）；基礎元件的預設字級照 SG：#1281 的三條（下拉選單、cmdk、側欄）照 #1468 Q19 拿掉，下拉選單與 cmdk 隨 #1583、側欄（群組標題與 `sm` 選單鈕是 vendor 原文的 `text-xs`）隨 #1680 換成 vendor 版。「是不是標題」判不出來，靠 review。

## `Button` 的 variant 與尺寸

`Button` 是 vendor 的 SG 元件（`@/components/ui/button`）。全部的組合畫在 `guard/` 的測試頁（`?overlay=buttons`），高度與停用的透明度由 `guard/guard.test.ts` 量。

| variant       | 用在                                                                           |
| ------------- | ------------------------------------------------------------------------------ |
| `default`     | 這個面的主動作。一個面只有一顆（上面「一個面一顆實心按鈕」）                   |
| `outline`     | 次要動作；浮層的 Trigger                                                       |
| `secondary`   | 次要動作，要比 `outline` 再實一點的時候                                        |
| `ghost`       | 工具列、列上的圖示鈕這類不搶眼的動作                                           |
| `destructive` | 刪除、停止這類不能輕易復原的動作                                               |
| `glass`       | 疊在內容上的玻璃鈕；`data-strong` 是同一塊玻璃再亮一階。產品原始碼目前沒有用到 |
| `link`        | 看起來是連結的按鈕                                                             |

| size              | 高度 | 字級                                        | 用在                     |
| ----------------- | ---- | ------------------------------------------- | ------------------------ |
| `xs`／`icon-xs`   | 24   | 12                                          | 卡片標頭、列裡面的小動作 |
| `sm`／`icon-sm`   | 28   | 0.8rem（vendor 原樣，釘在 `VENDOR_PINNED`） | 密一點的工具列           |
| `default`／`icon` | 32   | 14                                          | 一般                     |
| `lg`／`icon-lg`   | 36   | 14                                          | 需要大一點的點擊區       |

- 只有圖示的鈕用 `icon*` 尺寸，並給 `aria-label`。
- 停用用原生的 `disabled`，畫成 50% 透明、點不到。停用了還要讓人聚焦得到、聽得到原因的（鎖住的 Pick），用 `aria-disabled`，不用 `disabled`。
- hover、按下去的樣子由 SG 的 css 畫，呼叫端不另外寫。

## 命名

把現有的慣例寫下來，新的照這樣取，舊的不為了對齊而改名。

**token**

- 顏色用 SG 與 shadcn 的語意名：`--background`、`--foreground`、`--card`、`--muted-foreground`、`--destructive`…，成對的前景加 `-foreground`。SG 自己的一組用它的前綴或用途名（`--glass-*`、`--status-*`、`--panel`、`--hover-faint`）。nexus 加的也取語意名，不取外觀名：`--brand`、`--success`、`--scrim`。
- 字級是 `--text-<用途>`（`stat`、`ui`、`body`、`tip`、`micro`），行高是 `--text-<用途>--line-height`。圓角是 `--radius-<階或用途>`（`--radius-row`）。
- 名字說用途，不說值：不取 `--gray-200`、`--text-13`。
- 新增、刪除、改值都要 demian 核可（規格 §13.6）；加了 `--text-*`、`--radius-*` 還要登記 `cn`（下一節）。

**props**

- 事件是 `on` 加動詞：`onPick`、`onSelect`、`onOpenChange`、`onDismiss`。成對的動作各自一個（`onPin`／`onUnpin`），不用一個帶布林的。
- 布林用形容詞或狀態，不加 `is`：`open`、`busy`、`loading`、`connected`、`pinned`、`hidden`。講「能不能」「有沒有」的才加前綴：`canSend`、`hasMore`。
- 外觀的變化用字串聯集，不用好幾個布林：`Surface` 的 `tone`、`RowTrigger` 的 `fit`、`Button` 的 `variant` 與 `size`。
- 受控的開合照 Base UI：`open` 配 `onOpenChange`。
- 給外層補樣式的口是 `className`，只有一個；元件內部的元素不另外開 `xxxClassName`。

**檔案與元件**

- 檔名 kebab-case，元件名 PascalCase，一個檔的主要元件跟檔名同名（`row-trigger.tsx` 的 `RowTrigger`）。
- 資料夾按功能分，檔名不重複資料夾名（`tool/result.tsx`，不是 `tool/tool-result.tsx`）。

## 棄用

token、基礎元件的 nexus 層與共用元件不直接刪（規格 §13.6）：

1. **標記**：元件在 JSDoc 加 `@deprecated <版號>：改用 <什麼>`，token 在定義的那一行上面加同樣格式的註解（`/* @deprecated 0.7.0：改用 --scrim */`）。版號寫標記當下 `package.json` 的版號。同一張 PR 把 repo 裡的用法全部換掉。
2. **保留一個 Release**：標記之後至少隨一個 Release 出去，下一個 Release 才刪。
3. **刪除**：刪的那張 PR 確認 repo 裡沒有用法。token 是 `<nexus-chat>` 給宿主頁用的（升級指南列的那些）就是外部看得到的不相容變更，照[升級指南](../docs/development/release.md#升級指南)寫一份。

改名照同一個流程：新名字先加、舊名字標記棄用，不在同一張 PR 裡直接換掉。vendor 上游原樣的 SG 元件檔與 SG 自己的 token 不適用，它們跟著上游同步走（vendor README）。

命名與棄用裡機器判得出來的由 `src/styles/naming-deprecation.test.ts` 擋：檔名 kebab-case 且不重複資料夾名、布林的 props 不加 `is`、事件不取 `handleX`／`xHandler`／`xCallback`、不開 `xxxClassName`、token 的名字不帶數值、`@deprecated` 的格式與版號、標了棄用的東西 repo 裡沒有用法。共用元件那張表的元件名與檔名對得上，由 `src/components/ui/components-doc.test.ts` 擋。判不出來、要靠審查的：事件名的動詞取得好不好、該用字串聯集卻開了好幾個布林、標記之後有沒有等一個 Release 才刪（刪的那張 PR 對 `@deprecated` 的版號與已出的 Release）。

## 共用元件一覽

規格 §13.5 的兩層各一張表。「預覽」是 `guard/` 測試頁上畫到它的地方：「總覽」是不帶參數的那一頁，其餘是 `?overlay=` 的子頁名，在[元件目錄](#元件目錄)左邊選同一個名字。只列最具代表性的一兩頁，不是全部用到的地方。

### 基礎元件

`src/components/ui/` 的每一個檔一列。

| 元件               | 用在哪                                                             | 預覽                                |
| ------------------ | ------------------------------------------------------------------ | ----------------------------------- |
| `alert-dialog`     | 要使用者確認才繼續的對話框（刪除、放棄草稿）；不能點外面關掉       | `alert-dialog`                      |
| `attachment`       | 附件的一格：檔名、狀態、移除鈕；輸入框底下的草稿附件與已送出的附件 | `attachments`                       |
| `badge`            | 短的狀態或分類標籤，不能點                                         | 總覽                                |
| `bubble`           | 對話裡一則訊息的泡泡與成組的泡泡                                   | `messages`                          |
| `button`           | 所有按鈕；variant 與尺寸見上面〈`Button` 的 variant 與尺寸〉       | `buttons`                           |
| `card`             | 有邊界的一塊內容，帶標題、說明、內容、頁尾                         | 總覽                                |
| `collapsible`      | 可收合的一段：一列 Trigger 加一塊內容                              | `collapsibles`                      |
| `command`          | 可搜尋、鍵盤上下選的清單（模型選單、斜線指令）                     | `command`、`composer-menu`          |
| `composer`         | 輸入框的外殼：文字區加底下那一排                                   | `composer-idle`                     |
| `context-ring`     | context 用量的圓環                                                 | `composer-idle`                     |
| `dialog`           | 一般對話框；要使用者確認才繼續的用 `alert-dialog`                  | `dialog`                            |
| `diff-view`        | 檔案變更的 diff 與增刪行數                                         | `diff-view`、`diff-stats`           |
| `dot-loader`       | 三個點的讀取中；沒有報讀名稱，旁邊要有同義的字                     | `transcript-rows`                   |
| `dropdown-menu`    | 按鈕打開的動作選單；選值用 `command` 或 radio 項                   | `dropdown`、`dropdown-keyboard`     |
| `empty`            | 空狀態：圖示、標題、說明                                           | `trace-empty`、`transcript-rows`    |
| `input-group`      | 輸入欄位加前後的附加物（圖示、按鈕）                               | 總覽、`command`                     |
| `input`            | 單行文字輸入                                                       | 總覽、`fields`                      |
| `message-scroller` | 對話流的捲動容器：貼底、定位到某一則、回到底部的鈕                 | `messages`                          |
| `message`          | 對話裡一則訊息的版面：頭像、標頭、內容、頁尾                       | `messages`                          |
| `popover`          | 錨在 Trigger 旁、可以放任意內容的浮層                              | `cost`、總覽                        |
| `questionnaire`    | 模型提問的面板：單選、多選、自填，上一題下一題                     | `questionnaire`                     |
| `reasoning`        | 思考過程：可收合的一列                                             | `reasoning`                         |
| `separator`        | 橫或直的分隔線                                                     | `primitives`                        |
| `sheet`            | 從邊上滑出的面板（窄螢幕的側欄與右側欄）                           | `sheet`                             |
| `sidebar`          | 側欄的骨架：容器、群組、選單列、列上的選項鈕                       | `desktop-sidebar`、`mobile-sidebar` |
| `skeleton`         | 內容還沒到時的佔位塊                                               | `primitives`                        |
| `sonner`           | toast 通知；`Toaster` 只在 `App` 放一個，其他地方呼叫 `toast()`    | `primitives`                        |
| `status-glyph`     | 一輪的狀態圖示（執行中、完成、失敗）                               | `turn-status`                       |
| `textarea`         | 多行文字輸入                                                       | `fields`、`feedback`                |
| `tool-steps`       | 工具呼叫：一步（`StepRow`）、一段（`StepGroup`）、輸出區塊         | `tool-steps`、`tool-cards`          |
| `tooltip`          | 滑鼠停留或聚焦時的短說明；不放必要資訊                             | 總覽                                |
| `turn-status`      | 狀態列執行中的那一列                                               | `turn-status`                       |

### 共用元件

兩處以上共用的自製積木（什麼時候抽見[下面](#什麼時候抽共用元件)）。

| 元件         | 檔                              | 用在哪                                                                                                                   | 預覽                           |
| ------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------ |
| `RowTrigger` | `shared/blocks/row-trigger.tsx` | 可展開的一列：底色、最小高度、圓角、過渡；`fit="card"` 嵌在卡片裡，`fit="bare"` 自己就是一列                             | `collapsibles`、`cost`         |
| `Chevron`    | `shared/blocks/chevron.tsx`     | 展開箭頭，跟著外層的 `data-state` 轉，或用 `open` 直接給                                                                 | `collapsibles`                 |
| `ChatBubble` | `shared/blocks/chat-bubble.tsx` | 對話裡的文字泡泡：人的話靠右、子代理寄來的話靠左                                                                         | `messages`                     |
| `MonoBlock`  | `shared/blocks/mono-block.tsx`  | 夾在說明文字裡的等寬字小框；有標題、有細線的內層底用 `Surface tone="stage"`                                              | `stage-surfaces`               |
| `Surface`    | `shared/blocks/surface.tsx`     | 卡片與內層底：`raised` 浮起來的卡片、`stage` 內層底、`docked` 貼在輸入框上方的卡片                                       | `stage-surfaces`、`tool-cards` |
| `CopyButton` | `shared/blocks/copy-button.tsx` | 複製鈕：交付卡的路徑、回覆、程式碼區塊共用同一套行為與回饋；沒有 toast 的畫面（嵌入版）用 `CopyFeedbackContext` 換掉回饋 | `stage-surfaces`、`messages`   |
| `SkipLink`   | `shared/blocks/skip-link.tsx`   | 跳過連結：獨立頁面的第一個 Tab 停點，平常 sr-only、聚焦才浮在左上角，按下去焦點跳過側欄落到對話區                        | `skip-link`                    |

- **新增基礎元件或共用元件要同時加一列**，並且在測試頁畫出來（沒有合適的子頁就加一個）。`src/components/ui/components-doc.test.ts` 會紅：`ui/` 有檔沒有列、有列沒有檔、共用元件那張表寫的檔不存在或沒有匯出那個名字、預覽寫的子頁不存在。
- 測試擋不到的：新抽了一個共用元件卻沒加列（`ui/` 之外沒有固定的資料夾可以對），以及預覽那一頁是不是真的畫了這個元件。抽的那張 PR 自己加列、開目錄看一眼。
- 每個元件的 props 與本地修改不寫在這裡：props 看型別，本地修改看 vendor README 的「本地修改」。有呼叫端要注意的事的（浮層、工具卡、狀態列、`Button`）在本檔各自的一節。

## 元件目錄

給人看的預覽是產出來的，不進版控：

```bash
pnpm --filter @nexus/web run build
pnpm --filter @nexus/web run catalog
```

寫到 `web/catalog/dist/index.html`，一個檔、直接用瀏覽器開。左邊選頁（分組、中文頁名）、右上切亮暗；第一項是全部 token 在亮、暗下的值。檔頭印 commit。

- 內容就是 `guard/` 測試頁的每一個子頁（`guard/main.tsx` 的 `OverlayPage`）加出貨的 CSS，跟護欄量的是同一份。要讓一個元件出現在目錄裡，就在測試頁加一個子頁。
- 左欄的分組與中文頁名在 `catalog/pages.ts`。測試頁加了子頁要在那裡加一列，漏掉或多出來 `src/components/ui/components-doc.test.ts` 會紅。
- 存的是畫完之後的 DOM，不帶 JS：hover、聚焦的樣式照常，點了不會有反應；要點才開的浮層只看得到測試頁預設開著的那些。
- 字型不嵌，退回系統字，字寬跟出貨的略有出入。量尺寸以護欄為準，不以目錄為準。

## 視覺差異

每個合進 `develop` 的 commit，`develop-cache.yml` 那一輪的「視覺差異（只報告）」會把這個 commit 與上一個 commit 的 `guard/` 測試頁各拍一次（總覽與每個子頁、亮暗），在那一輪的摘要列出畫面有差的，前、後與標出差異的圖放在 artifact `visual-diff`。

- **不紅，但要有人確認**：畫面本來就會改，有差不等於壞掉，所以它不讓這一輪變紅、不走撤回。有差（或多了、少了畫面）時那一輪會在對應的 PR 留言列出來，作者開下一張 PR 之前回那則留言：都在打算改的範圍裡就回「畫面變動符合預期」，不是就當成 bug 修。
- 擋的是人不是機器：沒人回，CI 不會紅。不放在 PR 上擋是因為兩邊各 build、各拍一次要將近三分鐘，功能 PR 的檢查要壓在一分鐘內（[#2088](https://github.com/DemianLi/nexus-agent/issues/2088)）。
- 不存基準圖：兩邊都是同一台 runner 當場拍的，字型與 Chrome 版本一定相同。
- 容差：只數跟另一個不同像素相鄰的像素，不超過 30 個算雜訊（`visual/compare.ts`）。小於這個的改動報不出來。
- 拍的是測試頁，不是產品的頁面：測試頁沒有的元件與狀態看不到。要讓一個元件被比到，就在測試頁加一個子頁（同上面的目錄）。
- 本機跑（兩個工作樹都要先 build 出貨的 `dist/` 與 `guard/dist/`）：

```bash
node web/visual/shoot.ts <web 目錄> <輸出目錄>
node web/visual/compare.ts <上一個的截圖> <這一個的截圖> <輸出目錄>
```

## 新增自訂 token 要登記 `cn`

`cn`（class 合併）不認得自訂的 `text-*`／`rounded-*` 名，會把字級當字色互相吃掉（2026-10-07 發生過，PR #1144）。所以：

- `index.css` 加了 `--text-<名>` 或 `--radius-<名>`，就到 `src/lib/utils.ts` 的 `createCn` 登記同一個名字。
- **全站只從 `@/lib/utils` 取 `cn`**，不要 `from 'cn'`（`utils.test.ts` 會擋）。vendor 的 SG 元件放行：它們原樣 `from "cn"`，由別名解析到 `@/lib/utils`（vendor README「本地修改」第 14 條）。
- 改 class 名的重構，前後比對要量**字級、字色、寬度**的計算樣式，不只高度與截圖。

## 什麼時候抽共用元件

- **兩處以上手寫同一份配方**（不只是名字像）才抽；只有一處就留在原地。
- 只抽**共通的部分**，差異用 `className` 補（例：`RowTrigger` 只含底色、最小高度、圓角、過渡，圖示與間距由呼叫端給）。
- 抽完要證明**畫面沒變**：展開成的 class 集合與原本逐項相等，再加實機前後比對。
- 已抽的：`RowTrigger`（可展開列；`fit="card"` 嵌在卡片裡、用 `rounded-row` 同心，`fit="bare"` 自己就是一列）、`Chevron`（展開箭頭，跟著外層的 `data-state` 轉，或用 `open` 直接給）、`ChatBubble`（對話裡的文字泡泡，人的話靠右、子代理寄來的話靠左）、`MonoBlock`（夾在說明文字裡的等寬字小框，平的 `bg-muted`；工具輸出那種有標題、有細線的內層底是 `Surface tone="stage"`，不是它）、`Surface`（`raised` 浮起來的卡片、`stage` 內層底、`docked` 貼在輸入框上方的平邊線卡片，用 `as` 選元素）、`CopyButton`（複製鈕：交付卡的複製路徑、回覆底下的複製回覆、程式碼區塊的複製程式碼共用同一套行為與回饋，[#1305](https://github.com/DemianLi/nexus-agent/issues/1305)）。新的卡片或內層底用 `Surface`，手寫整組配方會被護欄擋下。
- 還沒抽的：`pending-swap`（走 `ui/Card` 覆寫，是 shadcn 元件的用法）。

## 浮層（Base UI）

#1583 起 dialog、alert-dialog、popover、sheet、tooltip、dropdown-menu 是 solid-glass 的 Base UI 版，command 是 solid-glass 的 cmdk 版（vendor README 的「元件怎麼接」有完整對照）。寫呼叫端時：

- **Trigger 接自己的元素用 `render`**，不是 `asChild`：`<PopoverTrigger render={<Button variant="outline" />}>字</PopoverTrigger>`，字放在 Trigger 上。
- **焦點**：打開、關掉要搬到哪裡，給 Popup 的 `initialFocus`／`finalFocus`（boolean、ref 或回傳元素的函式；回傳 `false` 是不要搬）。
- **點外面要不要關**：在 Root 的 `onOpenChange(open, details)` 看 `details.reason === 'outside-press'`，不關就 `details.cancel()` 並且不改自己的 state。
- **tooltip 的字不能帶 Trigger 名稱裡沒有的資訊**：Base UI 的 tooltip 不給 `role="tooltip"`、也不掛 `aria-describedby`，報讀器聽不到它（#1583 驗收 D）。要讓人聽到的資訊寫進 Trigger 的 `aria-label`。
- **下拉選單的選項用 `onClick`**，不是 `onSelect`；Trigger 開著時掛 `data-popup-open`，要「選單開著時怎樣」寫 `data-popup-open:`（不是 `data-[state=open]:`）。
- **確認框的 `AlertDialogAction` 按了就關**（包裝層接了 Close），`onClick` 照樣會跑；不用自己在 `onClick` 裡關。
- **command 的勾自己畫**：vendor 附在每個選項後面的勾被藏掉了（覆寫檔第 27 條）。要標「目前選的」就在選項裡自己放一顆 `<Check aria-label="目前選的" />`（`features/composer/composer.tsx` 的 `@` 選單）。`CommandDialog` 不自己包 `Command`，由呼叫端包。
- **寬度蓋 SG 的值要寫同一組前綴**：sheet 寫 `data-[side=right]:w-full`、`data-[side=right]:sm:max-w-none`，dialog 寫 `sm:max-w-lg`，cn 才會把 SG 的 `data-[side=*]:w-3/4`、`sm:max-w-sm` 拿掉。

## 工具卡（SG tool-steps）

#1682 起工具卡是 SG 的 `StepRow`、工具段是 `StepGroup`（vendor README 的「本地修改」第 56–66、87 條；diff 是第 77–80 條）。寫呼叫端時：

- **`ToolEntry` 只經 `features/tool/step.ts` 轉成 `Step`**：狀態收成 SG 的三態（`running`／`done`／`error`）。對話裡執行中與完成的工具是一列一句（`ToolCard` 的 `line`，字在 `features/tool/tools.ts` 的 `phrase`），時態就是狀態字；其餘的狀態字由卡放在 `trailing` 的 `Badge`。
- **寫檔／改檔給 `step.patch`**（#1685 B）：字串只從 `shared/lib/tool-diff.ts` 的 `toolDiffView` 拿（全樹組 unified patch 的只有那裡的 `toolPatch`），卡與段才拿到同一份、nexus 層的 `patchStats` 快取才查得到。上限在 nexus 層的 `DiffView`，不要在轉接層截 patch：vendor 從 patch 算列與段的 `+N −M`，截過就少報。
- **結果自己畫的種類不設 SG 的 `output`／`error`**（讀檔、搜尋、提問、交付、待辦、撞到輸出上限的子代理；diff 走 `step.patch`）：畫在 children，SG 的結果框只給通用卡，不畫兩次。展開後什麼都沒有的列 SG 會停用按鈕，所以空的時候放一句 `emptyNote`。
- **`StepGroup` 只有一步、而且沒在跑時退化成單獨一列**，`children`、`trailing`、`open` 都不會轉過去：只有一顆的工具段改用 `StepRow` 包 `StepList`（`features/transcript/tool-run.tsx`，`transcript.tool-run.test.tsx` 釘住）。
- **段裡沒畫東西的 child 照樣占一格**（SG 逐個包一層有 padding 的 div）：`MessageScrollerItem` 是空的那格由覆寫檔第 66 條藏掉，別在 child 外面再包東西，不然藏不到。

## 狀態列（SG turn-status）

#1684 起狀態列執行中那一列是 SG 的 `TurnStatus`（vendor README 的「本地修改」第 71–74 條）。寫呼叫端時：

- **live region 由 `features/status/line.tsx` 包在外面**（`<div role="status">`）：vendor 的 `role="status"` 由 patch 拿掉，別的地方畫 `TurnStatus` 不會自己唸。
- **字固定、glyph 換樣子**：`label` 是「執行中…」，`activity` 由 `features/status/turn-activity.ts` 從本輪的 root entry 判；字在 live region 裡，不要跟著 activity 換。
- **`since`、`tokens`、`children` 型別上傳不進去**（包裝層 `Omit`），經過時間由 `RunningElapsed` 畫在 live region 外；**`trailing` 也在 live region 裡**，不要拿來放會跳動的東西。
- **jsdom 不畫 glyph**（沒有 `matchMedia`／`IntersectionObserver`，nexus 層回 `null`）：要量真 glyph 的測試用 `src/test/glyph-env.ts`。

## 加元件與更新 vendor

`ui/` 的元件來自 vendor 的 solid-glass，不用 `shadcn add`：加元件、更新上游照 [vendor README](src/vendor/solid-glass/README.md) 的「清單」與「同步」（`sync.mjs`），本地修改照「本地修改」登記。改了覆寫檔或包裝層、而且改回去畫面不會報錯的地方，補進 `ui/local-edits.test.ts`（它同時看 vendor 原文還是當初覆寫所針對的樣子）。AI Elements 一律不裝（規格 §4.1）。

## 測試與說明文件裡的類別名

Tailwind 會掃整個專案找 class，所以**測試檔與 `web/*.md` 裡寫到的類別名也會被編成規則**。`src/index.css` 用 `@source not` 排除了它們，`pnpm run build` 最後的 `check-built-css` 會量產物確認；新增別種會寫類別名的檔案（例如別的資料夾的 `.md`），要一併排除，否則建置會失敗。

## 不假設自己在安全環境

網頁可能從非安全環境打開（內網用 IP 開的 `http://` 頁面），瀏覽器在那裡不給只限安全環境的 API。用到這類 API 要有退路：產 UUID 走 `@/shared/lib/uuid` 的 `randomUuid()`，`crypto.randomUUID` 由 lint 擋下（#1548）；複製走 `@/shared/lib/clipboard` 的 `copyText`，`navigator.clipboard` 拿不到就退回 `execCommand`。
