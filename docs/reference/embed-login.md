# 嵌入換票查閱表

操作步驟見[開通嵌入換票登入](../operations/embed-login.md)，程式怎麼運作見[嵌入登入怎麼運作](../internals/embed-login.md)。

端點寫的是 serve 收到的路徑。照範本架反向代理時，前面要加 `/nexus`，例如 `/nexus/embed/exchange`。

## 設定

`embed-login` 那一列，起動時讀一次，改了要重啟。寫在 `--patch` 檔，或用 `plugin config set embed-login --file -`。兩種都是整份取代，沒寫的欄位用出廠值。

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `embedders` | `[]` | 能換票的嵌入方。空的就沒有換票和兌換的端點，打過去回 `405` |
| `embedders[].id` | 必填 | 小寫英數和 `-`，開頭不能是 `-`，最長 32 字，不能重複 |
| `embedders[].credentialFile` | `$NEXUS_AGENT_HOME/embed-credential-<id>` | 服務憑證檔，要是絕對路徑 |
| `ticketTtlSeconds` | 60 | 票多久沒用就作廢，10 到 300 |
| `cookieMaxAgeSeconds` | 900 | 登入多久失效，60 到 86400 |

每個嵌入方的憑證檔要各自一個，也不能跟指標的 token 檔同一個，否則 serve 起不來。比的是路徑，經符號連結指到同一個檔時看不出來。

## 檔案

都在 `$NEXUS_AGENT_HOME` 底下，權限要是 `0600`。

| 檔案 | 內容 | 誰建立 |
| --- | --- | --- |
| `embed-identities.json` | 身分對應表 | 管理者。有嵌入方而沒有這個檔，serve 起不來 |
| `embed-credential-<id>` | 服務憑證，43 個字元加換行 | serve，沒有就建 |
| `embed-audit.jsonl` | 稽核紀錄，只增不改 | serve |

三個檔只要有一個讓其他人讀得到，serve 就起不來。對應表和憑證檔的內容認不得時也起不來。稽核紀錄只看權限，不檢查內容。憑證檔的資料夾不存在時，serve 會建一個，權限 `0700`。

## 身分對應表

```json
{
  "version": 1,
  "mappings": [
    { "embedder": "crm", "subject": "alice", "userId": "alice" },
    { "embedder": "erp", "subject": "A12345", "userId": "alice" }
  ]
}
```

| 欄位 | 說明 |
| --- | --- |
| `embedder` | 設定裡有的嵌入方 `id` |
| `subject` | 嵌入方那邊的帳號，1 到 256 字。照原樣比，大小寫不同就是不同的人 |
| `userId` | nexus 這邊的使用者代號。小寫英數開頭，只能有小寫英數和 `.`、`_`、`-`，最長 64 字 |

- 同一組 `embedder` 和 `subject` 只能出現一次。
- 不同的帳號可以對到同一個 `userId`。從不同嵌入方進來，看到的對話仍然分開。
- 多寫欄位、檔案超過 1 MiB，都算不合規。
- 錯誤訊息只寫檔名和第幾筆，不寫 `subject` 和 `userId` 的值。

改表不用重啟，也不用通知 serve：

| 改了什麼 | 換票與兌換 | 已經登入的人 | 開著的對話 |
| --- | --- | --- | --- |
| 拿掉一個人，或改成別的 `userId` | 回 `403` | 最多 1 秒後，下一個請求回 `401` | 最多 2 秒後切掉 |
| 表不合規、權限變寬、被刪掉 | 一律回 `403` | 一律回 `401` | 全部切掉 |
| 修好 | 自動恢復 | 登入還沒到期就能繼續用 | 不會自己接回，要重新整理，或由宿主頁再 `signIn` 一次 |

## 換票

`POST /embed/exchange`，給嵌入方的後端用。

```http
POST /embed/exchange
Authorization: Bearer <服務憑證>
Content-Type: application/json

{ "subject": "<對方帳號>", "sessionId": "<對方的登入編號>" }
```

本文只能有這兩個欄位，各 1 到 256 字，整份最多 4096 位元組。

| 狀態碼 | 本文 | 意思 |
| --- | --- | --- |
| `200` | `{ ticket, expiresAt }` | 換到票。`expiresAt` 是毫秒時間戳 |
| `400` | `{ error: "bad_request", reason }` | 本文不合格式，`reason` 見[本文不合格式的原因](#本文不合格式的原因) |
| `401` | `unauthorized` | 沒帶憑證、憑證錯或形狀不對，回應都一樣 |
| `403` | `{ error: "identity_rejected" }` | 這個帳號不在對應表上，或對應表壞了 |
| `403` | `untrusted host or origin` | [來源不受信任](#來源不受信任) |
| `405` | `method not allowed` | 不是 `POST` |
| `500` | `audit unavailable` | 稽核紀錄寫不進去，沒有發票 |
| `503` | `{ error: "capacity" }` | 還沒用掉也還沒過期的票已經有 1024 張 |

票只能用一次。serve 重啟後，還沒用的票全部作廢。

服務憑證只能換票，不能打對話和指標端點。反過來，瀏覽器的登入 cookie 換不到票，沒帶服務憑證就是 `401`。

### 來源不受信任

換票和兌換都會先檢查來源。有下面任何一種就回純文字的 `403`：

- `Host` 不是 loopback、不是 `--host` 綁的 IP，也不是 `--trusted-host` 指名的。
- 帶了 `Sec-Fetch-Site: cross-site`。
- 帶了 `Origin`，而且跟 `Host` 不同源。

經反向代理換票時，對外的主機名要用 `--trusted-host` 指名，見[放在反向代理後面](../operations/reverse-proxy.md)。

## 兌換

`POST /embed/session`，由元件的 `signIn` 呼叫。

```http
POST /embed/session
Content-Type: application/json

{ "ticket": "<票>" }
```

本文只能有 `ticket`，1 到 256 字，整份最多 1024 位元組。

| 狀態碼 | 本文 | 意思 |
| --- | --- | --- |
| `200` | `{ expiresAt, identityFingerprint, threadId? }` | 登入成功，回應帶 `Set-Cookie` |
| `400` | `{ error: "bad_request", reason }` | 本文不合格式 |
| `401` | `{ error: "ticket_invalid" }` | 沒有這張票、用過了，或 serve 重啟過 |
| `401` | `{ error: "ticket_expired" }` | 票過期了 |
| `403` | `{ error: "identity_rejected" }` | 換票之後，這個人從對應表上被拿掉、改到別的 `userId`，或對應表壞了 |
| `403` | `untrusted host or origin` | [來源不受信任](#來源不受信任) |
| `405` | `method not allowed` | 不是 `POST` |
| `500` | `audit unavailable` | 稽核紀錄寫不進去，沒有設 cookie |

成功時的欄位：

| 欄位 | 說明 |
| --- | --- |
| `expiresAt` | 登入什麼時候失效，毫秒時間戳 |
| `identityFingerprint` | 身分指紋。同一個嵌入方的同一個 `userId` 會一樣，換 `sessionId` 也一樣。不能反查出是誰 |
| `threadId` | 這一次登入最新開的對話。還沒開過、還沒存檔、沒開會話日誌或查不到時沒有這一格 |

「這一次登入」是同一個嵌入方、同一個 `userId`、同一個 `sessionId`。

### 本文不合格式的原因

| `reason` | 意思 |
| --- | --- |
| `content_type` | `Content-Type` 不是 `application/json` |
| `body_encoding` | 不是 UTF-8，或本文沒有送完 |
| `body_too_large` | 超過大小上限 |
| `body_json` | 不是合法的 JSON |
| `body_shape` | 不是物件、欄位多了或少了，或值的長度不對 |

## 嵌入 cookie

| 項目 | 值 |
| --- | --- |
| 名字 | `nexus-embed-` 開頭。帳號登入的 cookie 是 `nexus-acct-` 開頭 |
| 屬性 | `HttpOnly`、`SameSite=Strict`、`Path=/`，不設 `Domain`。serve 自己收 TLS 時加 `Secure` |
| 能打的路徑 | 只有 `/embed/` 底下。打 `/threads` 回 `401`，打 `/` 會轉到登入頁 |
| 什麼時候失效 | 到期、這個人從對應表上被拿掉、嵌入方從設定拿掉並重啟、換掉 `browser-session.json` 並重啟 |

serve 重啟不會讓它失效。照範本架反向代理時，代理會把 `Path` 改成 `/nexus/` 並加上 `Secure`。

帳號登入的 cookie 打得到 `/embed/`，能開哪些對話見[誰能打開對話](#誰能打開對話)。兩顆同時在時，serve 先認帳號。所以留著一般帳號登入的瀏覽器，`signIn` 會成功，對話卻打不開，也不會發 `nexus-ticket-needed`。登出帳號就好。

## `signIn` 的錯誤

`signIn(ticket)` 成功時回 `{ expiresAt }`，失敗時 reject 一個 `NexusSignInError`，畫面不變。

| `code` | 什麼時候 | 怎麼辦 |
| --- | --- | --- |
| `ticket_invalid` | 票不存在、用過了，或 serve 重啟過 | 再換一張票 |
| `ticket_expired` | 票放太久才用 | 再換一張票 |
| `identity_rejected` | 這個人不在對應表上，或對應表壞了 | 請主機管理者查對應表。再換票也一樣 |
| `sign_in_failed` | 其他失敗，例如票不是非空字串、網路斷了、serve 沒有嵌入方 | 看 `status` 和 `message` |

`status` 是 HTTP 狀態碼，請求沒有送到時沒有這一格。

## `nexus-ticket-needed` 事件

發在元素上，不會往上冒，要直接監聽元素。兩次 `signIn` 成功之間，不論哪個原因只發一次。

| `detail.reason` | 什麼時候 | `detail.expiresAt` |
| --- | --- | --- |
| `expiring` | 到期前 60 秒。登入當下剩不到 120 秒時，在剩一半的時候 | 目前這次登入的到期時間 |
| `unauthorized` | 請求回 `401`：登入過期、被撤掉，或從來沒登入過 | 沒有 |

- 時間照 serve 的時鐘算。讀不到回應的 `Date` 標頭時，用瀏覽器的時鐘。
- 元素不在頁面上時不計時，放回去再照當下的時間重算。
- 帳號登入的 cookie 有效時不會發，就算那個帳號在元件裡開不了對話也一樣。

## 誰能打開對話

| 誰 | 打得開哪些嵌入版對話 |
| --- | --- |
| 嵌入登入的人 | 自己在同一個嵌入方開的。換一次登入也打得開 |
| 開發者管理員帳號 | 沒有記擁有者的 |
| 買方管理員、一般使用者帳號 | 都不行 |

- 從嵌入登入開的新對話，會記下 `userId`、嵌入方和是哪一次登入，之後不改。
- 開發者管理員在元件裡開的對話不記擁有者，每個開發者管理員都打得開。
- 不是自己的對話回 `thread_not_owned`，訊息不說是誰的。元件顯示「這不是你的對話」，請使用者按「新對話」，不會自動重試。
- 不是在元件裡開的對話回 `thread_not_embedded`。
- 兩個人同時用同一個新編號開對話，先建好的人擁有它，另一個人收到 `thread_not_owned`。

## 稽核紀錄

`embed-audit.jsonl`，每一筆都有 `v`（固定 `1`）、`at`（UTC 時間）、`event` 和 `outcome`。

```json
{"v":1,"at":"2026-11-06T08:00:00.000Z","event":"exchange","outcome":"issued","embedder":"crm","subject":"alice","sessionIdSha256":"…","userId":"alice"}
```

紀錄不含服務憑證、票和 cookie。對方的 `sessionId` 只記 SHA-256，沒有加鹽。

| `event` | `outcome` | 意思 |
| --- | --- | --- |
| `exchange` | `issued` | 發了票 |
| `exchange` | `identity_rejected` | 被拒。`reason` 是 `not_mapped`（不在表上）或 `identity_table_invalid`（表壞了） |
| `exchange` | `bad_request` | 本文不合格式，原因在 `reason` |
| `exchange` | `capacity` | 票滿了 |
| `exchange` | `unauthenticated` | 服務憑證不對 |
| `redeem` | `redeemed` | 登入成功。`cookieExpiresAt` 是到期時間 |
| `redeem` | `ticket_expired` | 票過期了 |
| `redeem` | `identity_rejected` | 被拒。`reason` 同上，另有 `user_changed`（對到別的 `userId`） |
| `redeem` | `unauthenticated` | 票不存在、用過，或本文不合格式 |
| `stream` | `opened` | 開了一條對話的下行 |
| `stream` | `closed` | 下行收掉。`by` 是 `client`（瀏覽器那一側斷開）或 `server`（serve 收掉） |
| `stream` | `cut` | 重驗沒過，被切掉，原因在 `reason` |
| `access` | `refused` | 打不是自己的對話。`route` 是 `stream`、`history`、`attachment` 或 `command`，`reason` 是 `thread_not_owned` 或 `not_embedded` |

認得出是誰的紀錄帶 `embedder`、`subject`、`userId` 和 `sessionIdSha256`。`exchange` 被拒時沒有 `userId`，本文不合格式時可能只有 `embedder`。

`stream` 和 `access` 另有 `threadId`。`stream` 有 `streamId`，每條下行一個，用它把 `opened` 配到同一條的 `closed` 或 `cut`。serve 被強制結束或寫不進檔案時，會少收尾那一筆。

`cut` 的 `reason`：

| `reason` | 意思 |
| --- | --- |
| `not_mapped` | 從表上拿掉，或對到別的 `userId` |
| `table_invalid` | 對應表壞了 |
| `expired` | 登入過期，而且沒有續期 |
| `bad_cookie` | 系統時鐘被往回調到登入之前 |

`unauthenticated` 會合併。`exchange` 和 `redeem` 各自以 60 秒為一段，第一次馬上記（`count` 是 1），之後只計數。過了這一段又有同類的請求，或 serve 正常停止時，才把計到的寫成一筆，`count` 是次數，`from` 和 `to` 是起訖時間。serve 被強制結束時，還沒寫的計數會遺失。

不記的：來源不受信任的 `403`、`405`，以及帳號登入的人在元件裡的下行和被拒。

稽核寫不進去時：

| 動作 | 結果 |
| --- | --- |
| 換票、兌換、開下行 | 回 `500`，動作不算數 |
| 收下行、拒絕打開對話 | 照常進行，只寫伺服器日誌 |
| 合併的 `unauthenticated` | 照常回應，只寫伺服器日誌 |
