# 對話檢索查閱表

操作步驟見[檢索對話](../operations/conversation-search.md)。誰看得到哪些對話，見[對話權限](accounts.md#對話權限)。

## 條件

不填的條件不篩。填了的要在**同一題**上全部成立，同一個條件選了好幾個時符合一個就算。

| 條件 | 怎麼算 |
| --- | --- |
| 日期 | 提問的時間，頭尾兩天都含。時區是[統計時區](plugins.md#turn-stats) |
| 關鍵字 | 提問與回答的原文，含被壓縮掉的和失敗題目的半段回答。英文不分大小寫，最長 500 字 |
| 使用者帳號 | 帳號要完全一樣。填了就不看擁有者種類 |
| 標籤 | 照目前的主題清單，併掉的算到併入的那一個。**未標記**是還沒貼標籤的 |
| 結果 | 完成、失敗、中斷、還沒收尾 |
| 答了沒 | 只看完成的題目 |
| 評分 | 讚、倒讚 |
| 擁有者種類 | 帳號、嵌入、未歸屬（沒有擁有者的舊對話） |

從[統計](usage-stats.md)的題數點過來時，另外帶著統計的截止時間 `askedBefore`，畫面寫「只算 … 以前問的」。改了任何條件或日期就不帶了。

## 結果

- 題數和段數是全部符合的，只算你看得到的，不是已經載入的。
- 一列是一段對話，命中的題目裡最近的在前。一次載入 20 段。
- 查完就固定是哪幾題、什麼順序。後面每一批都重新檢查權限，看不到的那幾段不會出現。
- 每個帳號留最近 8 次查詢。更早的，或 serve 重啟過，會說結果已經過期，要重新查。
- 從統計點過來時，看得到的題數加上沒有權限的，等於統計那時的數字。不相等時寫「統計之後有更新」和那時是幾題，表示中間有題目跑完了，或標籤、評分變了。
- 已刪除的對話查得到、打得開，不能更正標籤。
- 附件只有檔名，不能下載。改動的檔案內容和子代理自己的對話不顯示。

## 端點

三個端點都只給管理員，都要帶 `content-type: application/json`。`per-thread` 由前台回答，macOS 原生由那一個行程回答，不會為了查詢啟動對話行程。

| 方法與路徑 | 內容 | 作用 |
| --- | --- | --- |
| `GET /admin/conversation-search` | 無 | 回 `{ timeZone }` |
| `POST /admin/conversation-search` | `{ filter }` | 開始一次查詢，回第一批和 `summary` |
| `POST /admin/conversation-search` | `{ searchId, offset }` | 載入同一次查詢的下一批，`offset` 是上一批的 `nextOffset` |
| `POST /admin/conversation-search/turns` | `{ searchId, threadId }` | 一段對話命中的每一題 |
| `GET /admin/conversation-history` | `?threadId=&turnSeq=&beforeSeq=&throughSeq=` | 一頁歷史。給 `turnSeq` 就從那一題起到最新 |

`filter` 的欄位都可以不給：`from`、`to`（`YYYY-MM-DD`）、`askedBefore`（epoch 毫秒，只算這一刻以前問的）、`owners`、`topics`、`labeled`、`outcomes`、`statuses`、`ratings`、`keyword`。

`POST` 的回應先看 `state`：

| `state` | 意思 |
| --- | --- |
| `ready` | 有結果 |
| `building` | 還在整理，`done`、`total` 是進度。隔一下再送一次 |
| `unavailable` | 查不了。`reason` 是 `no-session-log`（沒開會話日誌）或 `failed`（原因在伺服器日誌） |

`summary` 裡 `restricted` 是你只看得到一部分人的對話。`outOfScopeTurns` 是符合條件、但你沒有權限看的題數，有關鍵字或指定使用者時沒有這一格。

| 狀態碼 | `error` | 意思 |
| --- | --- | --- |
| `400` | `invalid` | 參數不對，`message` 說哪裡 |
| `401` | 無 | 沒登入 |
| `403` | `forbidden` | 不是管理員 |
| `404` | `thread_not_found` | 沒有這條對話，或你看不到它 |
| `410` | `search_expired` | 這次查詢已經沒留著，重新查 |
| `415` | 無 | 沒帶 `content-type: application/json` |
| `503` | `audit_unavailable` | 稽核紀錄寫不進去，所以不給內容 |
| `503` | `unreadable` | 這條對話的日誌讀不了 |
