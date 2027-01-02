# 送話時的時區與請求編號怎麼運作

這一頁給改這段程式的人。`run.start` 收兩格選填的欄位，讓伺服器知道使用者的時區，也認得出重送的同一句話。升 Node 之前要檢查時區名稱，步驟見[保管會話日誌](../operations/session-log.md#升-node-之前檢查時區名稱)。

| 欄位 | 值 | 省略時 |
| --- | --- | --- |
| `client_time_zone` | `UTC` 或 IANA 的 `Area/Location`，例如 `Asia/Taipei` | 不記時區 |
| `request_id` | 非空字串，最多 200 個字元（`REQUEST_ID_MAX_LENGTH`） | 每次都當成新的一句 |

值不合規則時回 `invalid_argument`，這一句不進佇列。上行不收不認得的欄位，所以舊 server 收到這兩格也回 `invalid_argument`。

wire client 的寫法是 `runStart(thread, text, { clientTimeZone, requestId })`。網頁的主對話每一句都帶這兩格。

## 瀏覽器時區

使用者說「明天下午三點」時，模型要知道那是哪個時區。瀏覽器知道自己的時區，伺服器不知道，容器裡常常是 UTC。

### 檢查與正規化

`@nexus/wire` 的 `canonicalClientTimeZone` 檢查名字，再換成 `Intl` 回報的正規名。前後有空白、格式不對，或這個執行期的 `Intl` 不認得，都會被拒絕，訊息會點名 `client_time_zone`。

這個檢查排在查請求編號之前。所以重送時帶了壞的時區，會得到錯誤，不會被當成重送收下。

### 記在哪裡

時區記在使用者那句話的來源上，不進整條對話的設定。同一條對話可以換時區，記成一個共用值就會說錯。

| 那句話的階段 | 位置 |
| --- | --- |
| 還在排隊 | `inbox/spliced` 那一件的 `source.clientTimeZone` |
| 已經開了一輪 | `turn/start`（`kind: 'message'`）的 `clientTimeZone` |
| 一輪中途被領走的插話 | `user/message` 的 `source.clientTimeZone` |

從會話日誌格式 49 起有這一格，沒有標 `ignorable`，所以更舊的版本會拒讀。沒帶時區的那句話不會多寫任何東西。

### 誰讀它

`@nexus/plugin-time-context` 讀這一輪的事件，把時區寫進給模型的時間讀數。「這一輪」從最後一個不是 `resume` 的 `turn/start` 算起。

子代理不繼承主對話的時區。派出去的那一刻沒有人說話，所以它的第一則時間讀數寫 `unavailable`。

### 升 Node 之後名字對不上

讀日誌時，記著的名字要跟這個執行期的正規名逐字相同。正規名由 Node 帶的 ICU 決定，不同版本可能不同。例如在 Node 22.24.0，`Asia/Kolkata` 的正規名是 `Asia/Calcutta`。

不相同時，那一輪在叫模型之前拋出 `TypeError: browser time zone must be canonical: "<名字>"`。`turn/failed.message` 就是這句。

升級後讀得到舊名字的情形有兩種：

- 跨過升級、還沒收完的那一輪。
- 升級前排著、還沒開跑的話和插話。佇列從日誌的 `inbox/spliced` 重建，重啟後還在。項目開成新一輪或被領走時，時區原樣抄過去，不重新正規化。

撞到的那一輪只失敗一次。那句話已經離開佇列，不會一直重撞。之後新送出的話由新的執行期正規化，不受影響。

背景子代理的插話也帶時區，讀的是同一個檢查。子代理的佇列能不能跨過升級，沒有另外驗過。

### 對背景子代理說話

`subagent.send` 也收 `client_time_zone`，規則相同。檢查排在「有沒有這個子代理」之前，呼叫端不能靠錯誤的差別試探編號。

時區記在子代理自己的日誌上。子代理閒著時記在新一輪的 `turn/start`，在跑時記在領走那句話的 `user/message`。中止後退回的話，以及重啟後才接回來的子代理，都會帶著它。

wire client 的寫法是 `subagentSend(thread, runId, text, { clientTimeZone })`。網頁的子代理輸入框沒有送時區，所以那幾句的時間讀數是 `unavailable`。

## 請求編號

伺服器收到了請求，回應卻可能斷在半路。客戶端分不出是哪一種，使用者會再按一次送出。沒有編號的話，模型會看到兩次同樣的話。

客戶端替每句話產生一個新編號，重送同一句時沿用。UUID 就可以。

### 重送時的回應

第一次與重送都回 `{ ok: true, value: { run_id } }`。重送回的是原本那一件的 `run_id`。`run_id` 也是佇列項目的 id，畫面靠它對上已經畫出來的那一句。

### 認得的範圍

同一條對話裡，三個階段都認得。重啟之後從日誌重建，照樣認得。

| 那句話的階段 | 位置 |
| --- | --- |
| 還在排隊 | `inbox/spliced` 那一件的 `source.requestId` |
| 已經開了一輪 | `turn/start` 的 `requestId` 與 `runId` |
| 一輪中途被領走的插話 | `user/message` 的 `source.requestId` |

- 排著的那一句被使用者刪掉之後，同一個編號再送，就是新的一句。
- 只比編號，不比內容。同一個編號配不同文字，也回原本那一件，新的字不進佇列。

從會話日誌格式 48 起有這一格，沒有標 `ignorable`。舊版如果略過它，重啟後重送就會多排一次，而且沒有任何錯誤。沒帶編號的那句話不會多寫任何東西。

### 檢查的順序

查編號排在會用掉東西的檢查之前。重送帶的是同一批附件收據，第一次就用掉了。先查收據的話，重送會得到「收據已用過」。

同一個編號同時到兩次時，第二個等第一個有結果再判斷。

### 沒有請求編號的方法

- `slash.run` 沒有請求編號。命令已經跑完、對話閒著時重送，命令會再執行一次。命令還在跑、或停在核准時重送，會被拒絕，`/goal pause` 例外。
- `input.respond` 沒有請求編號。重送一個已經答過的核准，跟回答一個不存在的核准一樣，都回 `no_such_interrupt`。「結果不明」的回答例外：那一題還記著時，別人先答了，或同一份重送而對話已經往下走，回 `interrupt_already_answered`，多帶的 `choices` 是算數的那一份選擇，跟送來的 `answers` 同順序。只表示有人答了，不表示已經生效。
- `subagent.send` 有選填的 `message_id`，但不拿來認重送。重送會再送一次。
