# 帳號與登入怎麼運作

這一頁給改這段程式的人。路徑都從 `harness/apps/harness/src/` 算起。角色和端點見[帳號查閱表](../reference/accounts.md)，選這套做法的理由見 [ADR 0004](../adr/0004-enterprise-identity-roles-audit.md)，登入頁和帳號管理的畫面見 [UI 規範](../development/web-ui.md#15-登入與帳號)。

## 哪個檔負責什麼

| 檔案 | 負責 |
| --- | --- |
| `account-cli.ts` | `nexus-account` 指令 |
| `accounts/account-store.ts` | 帳號簿、鎖定、符記、閒置判斷 |
| `accounts/account-file.ts`、`accounts/password.ts` | 帳號檔的格式、密碼雜湊和規則 |
| `accounts/login-sessions.ts` | 登入紀錄和 cookie |
| `accounts/account-routes.ts` | 登入和帳號管理端點 |
| `accounts/account-audit.ts` | 稽核紀錄 |
| `accounts/login-rate-limit.ts` | 全站登入次數上限 |
| `route-roles.ts` | 每條路由哪些角色能用 |
| `embed/thread-owner.ts` | 誰能打開對話、誰能下載日誌 |
| `forwarded-principal.ts` | 前台轉給對話行程的身分 |
| `mcp-admin/` | MCP 連線管理端點 |
| `conversation-search/` | 管理員檢索對話、唯讀歷史與統計數字的端點 |

請求和回應的型別在 `@nexus/wire` 的 `accounts.ts`、`mcp-admin.ts`、`conversation-search.ts` 和 `usage-stats.ts`。

## 帳號簿

帳號簿在記憶體裡有一份，`accounts.json` 是它的落盤。同一個行程的改動會排隊，一次只做一個。整個檔案寫好才換掉舊的，寫失敗就當作沒發生。

`nexus-account` 和 serve 是兩個行程，各有一份帳號簿。每次改動前和寫檔前，兩邊都會檢查檔案有沒有變，變了就重讀。兩邊沒有共用的鎖。如果兩邊在重讀和寫完之間同時寫，後寫的會蓋掉先寫的那一筆。那一筆可能是新帳號、失敗次數、鎖定、改過的密碼或用掉的符記。

手改 `accounts.json` 也要等 serve 下一次動帳號簿，才會讀進來。

`nexus-account` 不檢查登入。能寫 harness home 的人就能建任何角色的帳號，信任來自 home 的檔案權限。

「閒置過久」是每次用最後登入時間算出來的，不寫進檔案。`disabled` 是另一個旗標，所以啟用帳號不會解除閒置。

## 登入失敗的回應

密碼錯、帳號不存在、停用和鎖定都回同一個 `401`，真正的原因只進稽核。稽核只在帳號存在時記 `id`，因為有人會把密碼打進帳號欄。

登入次數上限全站共用一份，不分來源位址。serve 在 Unix socket 或反向代理後面時，看不到可靠的來源位址。單一帳號另有鎖定。

## 登入與 cookie

登入紀錄只在 serve 的記憶體裡，cookie 只用來找出是哪一次登入。serve 重啟後找不到紀錄，所以舊 cookie 全部失效。

cookie 是 `HttpOnly`、`SameSite=Strict`、不設 `Domain`，走 TLS 時加 `Secure`。簽章包含主機名稱和 port。簽章鑰從瀏覽器會話密鑰衍生，專給帳號用，所以帳號 cookie 和嵌入 cookie 不能互換。

轉到登入頁用相對路徑 `./login`。serve 放在反向代理的子路徑底下時看不到前綴，只有相對路徑能回到正確的位置。`index.html` 帶 `cache-control: no-store`，登出後按上一頁才不會從快取叫回對話。

## 登入失效時關掉下行

下行是 serve 推事件給瀏覽器的連線，走 WebSocket，不行就退回 SSE。它只在建立時檢查登入。登入紀錄被刪掉的那一刻，`login-sessions.ts` 通知 serve 關掉屬於這次登入的下行。瀏覽器重連時被拒，就回到登入頁。

閒置逾時和最長時間沒有計時器。serve 在這次登入的下一個請求，或任何人登入成功時才發現。帳號閒置過久或不在帳號簿裡，只在這次登入的下一個請求發現。發現之前，已經開著的下行會繼續送事件。驗得過的請求都算活動，只有 `GET /admin/mcp-servers` 例外（`authenticate` 帶 `activity: false`）：那是網頁自己每 5 秒送的。

## 角色檢查

帳號登入的請求照 `route-roles.ts` 的表檢查角色。不在表上的路由只給開發者管理員，所以新路由忘了登記時，一般使用者打不到。

登入頁、靜態檔和探針不查這張表。嵌入身分只能打 `/embed/` 底下的路由。

## 對話的擁有者

帳號開對話時，會話日誌的 header 會記 `owner: { userId }`。嵌入身分開的對話另外有 `embedOrigin`，兩種身分靠它分開，互相打不開。刪除對話時另記 `deletedBy`，已刪除清單和還原照它判斷。

`/threads/<id>/log` 在檢查「能不能打開」之前先分出去。買方管理員打不開使用者的對話，但能下載它的日誌。沒有權限時回 `403`，不回 `200` 加錯誤內容，因為瀏覽器會把 `200` 的內容存成日誌檔，`HEAD` 也沒有本文可以放錯誤。

`per-thread` 時，前台把帳號身分放在內部標頭 `x-nexus-principal` 轉給對話行程。用戶端自己帶的同名標頭會先被刪掉。對話行程從 socket 收到沒有這個標頭的請求時，當作主機擁有者。主機擁有者是宿主和內部程式用的身分，不受角色和對話權限限制。

## 管理員怎麼讀別人的對話

`conversation-search/` 的四支都由前台自己答，`per-thread` 時不轉給對話行程，也不會因此起一個。題數和列從統計表拿（`turn-stats/`），歷史直接讀日誌檔，先找會話目錄，再找已刪除存放區。沒收尾的那一輪在記憶體補上收尾；還在跑的原樣交。

- 看得到誰的，跟更正標籤同一支 `mayCorrectThread`。每一批、每一次展開、每一頁都拿當下的角色重判。看不到和不存在回同一個 `thread_not_found`。
- 查完的結果記在前台的記憶體，用 `searchId` 拿後面的批次。條件也記在那裡，所以稽核寫的是真的查過的那一份。
- 有關鍵字或指名使用者時，看不到的題目連數都不數，回應裡沒有那一格。搜別人寫過的字，跟搜沒有人寫過的字，回應一樣。

統計的數字（`usage-stats.ts`）算全部的人，兩種管理員看到的一樣，不記稽核。所以它只收日期：多收一個條件，買方管理員就能拿總數猜別人寫過什麼。

## 稽核的順序

| 動作 | 順序 | 稽核寫不進去時 |
| --- | --- | --- |
| 登入 | 先記再發 cookie | 登入作廢，回 `500` |
| 改密碼、登出 | 先做再記 | 改動留著，回 `500`，稽核少一筆 |
| 下載日誌 | 先記再送檔 | 不送檔，回 `500` |
| 管理員讀別人的對話 | 先記再回 | 不給內容，回 `503` |
| 管理帳號 | 先改再記 | 改動留著，回 `500`，稽核少一筆 |
| 管理 MCP 連線 | 先記再做，做完再記結果 | 動作前寫不進去就不做，回 `503`。結果寫不進去只記伺服器日誌，回應照常。讀狀態的，同一次登入同一台 10 分鐘內只記第一組；動作前那筆寫成了才算記過 |

## MCP 連線管理

前台用監督行程給的 token 直接連宿主，叫 `mcp/client` 的 `control`。宿主的 `control` 和 `probe` 只收前台，對話行程和組合行程叫它們會回 `denied`，並記進監督行程的稽核。宿主帶不帶 `--mcp-composition-only` 都一樣。
