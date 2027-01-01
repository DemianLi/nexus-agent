# 嵌入版對話框查閱表

操作步驟見[把對話框放進自己的網頁](../operations/embed-chat.md)。登入用的 `signIn` 和 `nexus-ticket-needed` 見[嵌入換票查閱表](embed-login.md#signin-的錯誤)。

## 路徑

元件照 `embed.js` 自己的網址找 serve。從 `/nexus/embed.js` 載入時，用到的路徑全部在 `/nexus/` 底下：

| 路徑 | 內容 |
| --- | --- |
| `/nexus/embed.js` | 載入就註冊 `<nexus-chat>` |
| `/nexus/nexus-chat.d.ts` | 元素的型別，用 `text/plain; charset=utf-8` 回 |
| `/nexus/assets/` | 字型 |
| `/nexus/embed/threads/` | 對話的請求 |
| `/nexus/embed/threads/mux` | 收事件的 WebSocket |
| `/nexus/embed/session` | `signIn` 兌換票 |

## 屬性

| 屬性 | 值 | 說明 |
| --- | --- | --- |
| `theme` | `light`、`dark`、`auto` | 預設 `auto`，跟著系統。只改元件裡面，不改宿主頁 |
| `context` | 字串 | 情境標籤上的字，見[情境](#情境) |
| `density` | `comfortable`、`compact` | 預設 `comfortable`。`compact` 的留白和間距較小 |
| `hide` | `new-thread`、`context`、`feedback`，用空白分開 | 不畫「新對話」鈕、情境標籤、讚踩鈕 |
| `reasoning` | `full`、`indicator` | 預設 `full`。`indicator` 不畫思考內容，只在想的時候畫「思考中」 |

- `hide` 只藏畫面。藏了 `context`，值照樣送給模型。藏了 `new-thread`，伺服器拒絕打開這一條對話時，鈕照樣會出現。
- `reasoning="indicator"` 不是保密措施，思考內容照樣送到瀏覽器。
- `density`、`hide`、`reasoning` 寫錯的值用預設，並在 console 印一句警告。`hide` 只丟掉認不得的那一個。`theme` 寫錯時當成 `auto`，不警告。
- 核准卡不能關掉。

## property 和方法

| 名稱 | 說明 |
| --- | --- |
| `context` | 字串或 `{ label: string }`。`null`、`undefined` 和空字串是清掉。讀回來是 `{ label }` 或 `null` |
| `hostTools` | 宿主頁工具的陣列，沒有對應的屬性。`null`、`undefined` 和空陣列是清掉 |
| `signIn(ticket)` | 用票登入，回 `{ expiresAt }` |

`context` 和 `hostTools` 在 `embed.js` 載入之前設好也有效。

## 情境

- 只有空白的值和其他型別的值不收，在 console 印一句警告，原本的標籤不變。
- 超過 200 字時，那一句話整句送不出去，不會截斷。
- 情境是資料，不是指令。

## 宿主頁工具

`hostTools` 的每一項只能有這三格：

| 欄位 | 限制 |
| --- | --- |
| `name` | 合 `^[a-z][a-z0-9_]{0,31}$`，不能重複。模型看到的名字前面會加 `page__` |
| `description` | 不能空白，最多 500 字 |
| `parameters` | `type: 'object'` 的 JSON Schema，序列化後最多 4 KiB |

一次最多 8 支，整份序列化後最多 16 KiB。不合的整份不收，在 console 印一句警告，原本的不變。

`nexus-host-tool` 事件的 `detail`：

| 欄位 | 說明 |
| --- | --- |
| `id` | 這次呼叫的編號。頁面重新整理後補發時不變 |
| `name` | 宣告時的名字，沒有 `page__` |
| `args` | 模型給的參數，已經照 `parameters` 驗過 |
| `respond(result)` | 交回結果，要是 JSON 值，序列化後最多 4,000 字 |
| `fail(error)` | 交回失敗的原因 |

- `respond` 和 `fail` 只算第一次。
- 結果不是 JSON 值或太長時，模型收到的是一則錯誤，不會截斷。
- 沒在期限內交回算失敗，這一輪會繼續。元素從頁面拿掉時也一樣。
- 使用者按停止之後才交回的結果會被丟掉。
- 補發的呼叫不會再出核准卡。這個頁面沒有宣告那支工具時，元件直接回「這個頁面沒有這支工具」，不發事件。

serve 的 `host-tools` 那一列，改了要重啟：

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `approval.exempt` | `[]` | 不用使用者核准的工具名，不加 `page__`。宿主頁自己不能決定 |
| `timeoutMs` | 30000 | 宿主頁多久沒交回就算失敗 |

## 可覆寫的外觀

寫在元素上的 CSS 自訂屬性。

```css
nexus-chat {
  --nexus-primary: #1e3a8a;
  --nexus-font-size: 15px;
}
```

外觀：

| 屬性 | 套到 |
| --- | --- |
| `--nexus-primary` | 主色，用在主按鈕 |
| `--nexus-background` | 底色 |
| `--nexus-radius` | 圓角的基準，其他圓角照比例算 |
| `--nexus-font` | 介面字型，要自己帶中文的後備字型 |

- 主色跟按鈕上的字、底色跟內文的對比度不到 4.5，或顏色解不出來時，那一個用預設值，並在 console 印一句警告。同一個顏色可能亮色能用、暗色不能用。
- 只在放進頁面、`theme` 改變、`auto` 下系統切換亮暗時讀這四個。

尺寸：

| 屬性 | 套到 | 預設 |
| --- | --- | --- |
| `--nexus-gutter` | 對話和輸入區的左右留白，長度或百分比 | 見下表 |
| `--nexus-font-size` | 對話內文的字級，行高等比放大 | 14px |
| `--nexus-approval-max-height` | 核准卡「要執行的內容」的高度上限。不收百分比和 `none`，可以用 `cqb`（元件高的 1%） | `40cqb` |

`--nexus-gutter` 沒設時的留白，根字級是 16px 時：

| | 對話 | 輸入區 |
| --- | --- | --- |
| `comfortable`，寬 480 以上 | 24px | 16px |
| `comfortable`，寬不到 480 | 12px | 8px |
| `compact`，寬 480 以上 | 16px | 12px |
| `compact`，寬不到 480 | 8px | 8px |

- 照一般的 CSS 繼承生效，可以用宿主頁的 media query 換值。
- 瀏覽器用不了的值會退回預設，並在 console 印一句警告。檢查的時機是放進頁面、切換亮暗、元素或視窗改變大小、元素的 `style` 或 `class` 改變。只換樣式表時，要等下一次檢查才會退回。在那之前，用到錯值的樣式會失效，例如留白變成 0、核准卡沒有高度上限。
- 核准卡的高度上限不會小於 6rem 和元件高 40% 之中較小的那一個，使用者才看得到要核准什麼。
- 名字和用途不會變。`density` 的實際數值、480 這個門檻和留白，可能隨版本微調。

## 尺寸

- 元素填滿父容器。版面照元素自己的大小調整，不看視窗。
- 建議至少寬 360、高 560。更小不會破版，但看得到的內容很少。
- 寬不到 480 時，左右留白縮小，表格裡 20 個字以內、用 `-` 連起來的短值不斷行，例如 `AHU-07`。

## 功能

| 有 | 沒有 |
| --- | --- |
| 對話紀錄，包含工具呼叫和思考 | `/` 和 `@` 選單 |
| 狀態列、還沒連上的 MCP 服務那一行 | 模型和權限的選擇 |
| 輸入框和停止鈕 | 計劃模式、目標、待辦、送出佇列 |
| 核准卡和反問面板 | 分支、側欄、歷史清單 |
| 情境標籤 | 花費 |
| 宿主頁工具 | 上傳附件 |
| 「新對話」鈕 | 改動卡（差異檢視） |
| 讚踩鈕 | 子代理 |

- 輸入框送出的都是一句話，`/` 開頭也不會當成命令。
- 一輪還在跑時不收下一句，要先按停止。
- 內建工具沒標唯讀的都要使用者核准。MCP 工具照那一列設定的 `approval`。
- 沒用票登入時，打開元件會接上瀏覽器記得的那一條對話。用票登入時，接這一次登入最新的那一條。
- 完整對話頁開的對話，在元件裡打不開。元件會請使用者按「新對話」。

## 跟宿主頁共用的東西

宿主頁和 serve 同源，兩邊的頁面共用 `localStorage`、`sessionStorage` 和沒標 `HttpOnly` 的 cookie。

- nexus 寫進 `localStorage` 的鍵都以 `nexus.` 開頭。
- nexus 的頁面不寫 cookie，cookie 都由 serve 設，而且標了 `HttpOnly`。
- serve 發的 cookie 是 `Path=/`。照[反向代理的範本](../operations/reverse-proxy.md#3-設定-nginx)架設時，代理會改成 `/nexus/`，宿主頁自己的路徑收不到。開發伺服器不會改。
- 元件只在宿主頁的 `<head>` 放一份樣式，內容是 `@font-face` 和 `@property`。

## 模擬模式

`embed-mock.js` 讀 `globalThis.nexusChatMock`，每送出一句話讀一次。

| 欄位 | 說明 |
| --- | --- |
| `turns` | 陣列，第 n 句話用第 n 項。用完會回一句說明 |
| `reply({ text, context, hostTools })` | 每句話自己決定，有它就不看 `turns`。可以回 Promise |

每一項是步驟的陣列：

| 步驟 | 說明 |
| --- | --- |
| `{ say }` | 回一段話 |
| `{ tool, args, approval }` | 叫一支宿主頁工具。預設先出核准卡，`approval: false` 直接發事件 |
| `{ unknownOutcome }` | 出一張「上一次的結果不明」的卡，值是中斷酬載的 `question`、`current`、`items`。答了才接下一步 |

- 型別是 `nexus-chat.d.ts` 的 `NexusChatMock`。
- `web/embed-demo` 測試頁的網址加 `?embed=/embed-mock.js` 就是模擬模式，範例劇本在它的 `main.ts`。
- 宿主頁 30 秒內沒交回，工具卡標失敗，接著跑下一步。核准卡沒有期限。
- 不支援換票登入，`signIn` 一律 reject `sign_in_failed`。上傳、子代理、讚踩和對話清單也不支援，斜線命令的清單是空的。
