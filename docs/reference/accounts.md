# 帳號查閱表

操作步驟見[管理帳號](../operations/accounts.md)。

## 角色

| 角色 | 名稱 | 能管理的帳號 |
| --- | --- | --- |
| `user` | 一般使用者 | 無 |
| `buyer-admin` | 買方管理員 | 一般使用者 |
| `developer-admin` | 開發者管理員 | 買方管理員、開發者管理員 |

- 「管理」是建立、停用、啟用和發重設符記。
- 兩種管理員都看得到全部帳號，包括不歸自己管的。
- 沒有人能停用、啟用自己，或發符記給自己。
- 沒有改角色和刪帳號的功能。

### 路由權限

| 路由 | 一般使用者 | 買方管理員 | 開發者管理員 |
| --- | --- | --- | --- |
| `/threads` 底下的對話路由和命令 | 可 | 可 | 可 |
| `/threads/<id>/log` | 不可 | 可 | 可 |
| `/auth/password` | 可 | 可 | 可 |
| `/auth/accounts` 和它底下 | 不可 | 可 | 可 |
| `/admin/turn-topics`、`/admin/turn-label-corrections`、`/admin/label-backfill` 和它底下 | 不可 | 可 | 可 |
| `/admin/conversation-search` 和它底下、`/admin/conversation-history` | 不可 | 可 | 可 |
| `/admin/usage-stats` | 不可 | 可 | 可 |
| `/admin/mcp-servers` | 不可 | 不可 | 可 |
| `/threads`、`/auth/accounts` 底下不在表上的路由 | 不可 | 不可 | 可 |

角色不夠時回 `403 forbidden`。登入仍然有效。

### 對話權限

路由權限之外，對話還看是誰開的。

| 對話是誰開的 | 誰能打開 | 誰能檢索和唯讀查看 | 誰能下載會話日誌 |
| --- | --- | --- | --- |
| 一般使用者帳號 | 開的人 | 買方管理員、開發者管理員 | 買方管理員、開發者管理員 |
| 買方管理員帳號 | 開的人 | 開的人、開發者管理員 | 開發者管理員 |
| 開發者管理員帳號 | 開的人 | 開發者管理員 | 開發者管理員 |
| 嵌入身分 | 同一個嵌入方的同一個使用者 | 開發者管理員 | 開發者管理員 |
| 沒有擁有者的舊對話 | 開發者管理員 | 開發者管理員 | 開發者管理員 |

- 「打開」包括列表、搜尋、`@` 引用、歷史、事件、送話、子代理、軌跡、分支、改名、釘選、封存、刪除、還原和附件。
- 開發者管理員也打不開別人的對話，只能唯讀查看。
- 「檢索和唯讀查看」是[使用統計頁的對話檢索](conversation-search.md)，已刪除的對話也查得到。每看一次別人的對話都記稽核。
- 一般使用者不能下載會話日誌，自己的也不行。
- 別人的對話不會出現在列表上。直接打開時，HTTP 狀態碼是 `200`，本文的 `error` 是 `thread_not_owned`。
- 分支出來的對話歸做分支的人。
- 已刪除清單只列自己刪的對話，也只能還原自己刪的。

## 帳號格式

帳號是小寫英文、數字、`.`、`_` 和 `-`，開頭是小寫英文或數字，最長 64 字。

## `nexus-account` 指令

`nexus-account add --id <帳號> --role <角色>` 建立一個帳號。發佈包裡的檔案是 `lib/account-cli.js`。只有 `add` 一個命令。

| 選項 | 說明 |
| --- | --- |
| `--id <帳號>` | 必填 |
| `--role <角色>` | 必填，`user`、`buyer-admin` 或 `developer-admin` |
| `--patch <檔>` | 可多次。帶跟 serve 同一組 |
| `--workspace <目錄>` | 帶跟 serve 同一個 |
| `--help`、`--version` | 印用法或版本 |

密碼從終端讀兩次。標準輸入不是終端時，整個標準輸入是密碼，結尾的一個換行會去掉。

| 結束碼 | 意思 |
| --- | --- |
| 0 | 成功 |
| 1 | 帳號或密碼被拒，或檔案讀寫失敗 |
| 2 | 用法錯誤、兩次密碼不一樣，或按 Ctrl+C 取消 |

## 設定

兩列都在啟動時讀一次，改了要重啟。欄位名或值不對時，serve 起不來。沒有另外說明的欄位，值是 1 以上的整數。

`account-policy`：

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `minPasswordLength` | 12 | 密碼最短幾個字 |
| `passwordHistoryDepth` | 3 | 新密碼不能跟目前的和再往前這幾次相同 |
| `passwordMaxAgeDays` | `null` | 超過這麼多天沒改密碼，登入後要先改。`null` 是不強制 |
| `lockoutThreshold` | 5 | 連續失敗幾次就鎖定 |
| `lockoutMinutes` | 15 | 鎖幾分鐘 |
| `resetTokenTtlHours` | 24 | 重設符記幾小時後過期 |
| `idleDisableDays` | 90 | 超過這麼多天沒登入就不能登入。沒登入過的從建立時算 |
| `scryptCost` | 16384 | 密碼雜湊成本，要是 2 的次方，最小 1024。只影響之後設的密碼 |

`account-session`：

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `idleTimeoutMinutes` | 30 | 這麼久沒有請求，登入失效 |
| `maxSessionHours` | 12 | 登入滿這麼久就失效，不管有沒有活動 |
| `loginAttemptsPerWindow` | 60 | 每個時間窗最多幾次登入嘗試，密碼和符記登入合計，全站共用 |
| `loginWindowSeconds` | 60 | 時間窗有幾秒 |

## 登入會失效的情況

- 登出。
- 閒置逾時，或登入滿最長時間。[MCP 連線](mcp-connections.md#端點)頁自動更新的請求不算活動。
- 在別的登入改了密碼。改密碼的那一次登入會留著。
- 帳號被停用、閒置過久，或不在帳號簿裡。
- serve 重啟。所有人都要重新登入。

## 不用登入的路徑

- `/login` 和 `dist` 底下 `index.html` 以外的靜態檔。
- `/auth/login`、`/auth/token-login` 和 `/auth/logout`。
- `/livez` 和 `/readyz`，見[監看查閱表](monitoring.md#端點)。
- 設定了 `embed-login` 時的 `/embed/exchange` 和 `/embed/session`，見[兌換](embed-login.md#兌換)。

沒登入時，`/` 和 `/index.html` 回 `303` 到 `./login`，`/threads` 底下回 `401`。要先改密碼的登入，在這幾條路徑上當作沒登入。`/metrics` 只認自己的 bearer token。

網址後面加 `?token=` 不能登入。

## 登入端點

全部是 `POST`，本文是 JSON，要帶 `content-type: application/json`。回應都帶 `cache-control: no-store`。

| 路徑 | 本文 | 作用 |
| --- | --- | --- |
| `/auth/login` | `{ id, password }` | 用密碼登入 |
| `/auth/token-login` | `{ id, token }` | 用重設符記登入。登入後要先改密碼 |
| `/auth/password` | `{ password }` | 改自己的密碼。要帶登入 cookie |
| `/auth/logout` | `{}` | 登出，清掉 cookie |

登入成功回 `{ id, role, mustChangePassword }` 和 cookie。`mustChangePassword` 是 `true` 時，這次登入只能打 `/auth/password` 和 `/auth/logout`。

重設符記用過一次、重發，或帳號改了密碼，就作廢。

| 狀態碼 | 意思 |
| --- | --- |
| `400` | 本文不合格式。改密碼時，新密碼太短是 `too_short`，用過是 `reused` |
| `401` | 登入失敗。密碼錯、帳號不存在、停用、閒置過久和鎖定都是這一個。改密碼時是沒登入 |
| `403` | `Host` 或 `Origin` 不受信任 |
| `405` | 方法不是 `POST` |
| `429` | 登入嘗試太多次。`retry-after` 是要等幾秒 |
| `500` | 稽核紀錄寫不進去。登入時不會發 cookie。改密碼和登出已經生效 |
| `503` | 同時存在的登入滿 10,000 個 |

## 帳號管理端點

本文是 JSON。全部要帶 `content-type: application/json`，`GET` 也要。回應都帶 `cache-control: no-store`。

| 方法與路徑 | 本文 | 作用 |
| --- | --- | --- |
| `GET /auth/accounts` | 無 | 列出全部帳號，格式是 `{ accounts, creatableRoles }`。`creatableRoles` 是你能建哪些角色 |
| `POST /auth/accounts` | `{ id, role, password }` | 建帳號。第一次登入要先改密碼 |
| `POST /auth/accounts/<id>/disable` | `{}` | 停用，那個帳號的登入全部失效 |
| `POST /auth/accounts/<id>/enable` | `{}` | 啟用。閒置過久的帳號仍不能登入 |
| `POST /auth/accounts/<id>/reset-token` | `{}` | 發重設符記，舊的作廢。回 `{ token, expiresAt }`，符記只在這裡出現一次 |

`accounts` 每一項的欄位：

| 欄位 | 說明 |
| --- | --- |
| `id`、`role` | 帳號和角色 |
| `disabled` | 被管理員停用 |
| `idle` | 閒置過久 |
| `lastLoginAt`、`createdAt` | 最近登入和建立時間，毫秒時間戳。沒登入過的 `lastLoginAt` 是 `null` |
| `hasPendingResetToken` | 有還沒用、還沒過期的重設符記 |
| `canManage` | 你能不能管理這個帳號。自己是 `false` |

| 狀態碼 | 意思 |
| --- | --- |
| `400` | 本文不合格式，多了欄位也算。建帳號時還有 `invalid_id`、`too_short` |
| `401` | 沒登入，或這次登入要先改密碼 |
| `403` | 你的角色不能用這個端點，或不能建那個角色。對單一帳號操作時，帳號不存在、不歸你管或是你自己，回應都一樣。`Host` 或 `Origin` 不受信任也是 `403` |
| `409` | 帳號已經存在，`exists` |
| `415` | 列帳號時沒有帶 `content-type: application/json` |
| `500` | 稽核紀錄寫不進去，但帳號的改動已經生效。發符記時不會回符記，要再發一次 |

## 事件與會話日誌端點

兩個端點都要登入，也要帶 `content-type: application/json`。能不能用見[對話權限](#對話權限)，事件照「誰能打開」判斷。

| 方法與路徑 | 作用 |
| --- | --- |
| `GET /threads/<id>/events?from=<seq>&limit=<n>` | 從 `from` 起回日誌的事件，內容原樣。`from` 必填，一頁最多 500 筆 |
| `GET /threads/<id>/log` | 下載會話日誌檔，內容原樣。檔名是 `<id>.session.v<版號>.jsonl`，類型是 `application/x-ndjson` |
| `HEAD /threads/<id>/log` | 只問能不能下載，不記稽核 |

讀事件成功時，本文是 `{ type: "success", result: { events, next } }`。`next` 是下一頁的 `from`，到底是 `null`。`from` 或 `limit` 不對時，狀態碼仍是 `200`，本文的 `error` 是 `invalid_argument`。

下載日誌的回應帶 `cache-control: no-store` 和 `x-content-type-options: nosniff`。狀態碼：

| 狀態碼 | 意思 |
| --- | --- |
| `400` | 對話編號不合格式。編號是英數開頭，只含英數、`.`、`_` 和 `-`，最長 128 字 |
| `403` | 一般使用者是 `forbidden`。角色夠但不能下載這條對話是 `thread_not_owned` |
| `404` | 找不到對話 |
| `500` | 日誌讀不到，或稽核紀錄寫不進去。不會給檔案 |

## 檔案

| 檔案 | 內容 |
| --- | --- |
| `$NEXUS_AGENT_HOME/accounts.json` | 帳號、角色、密碼雜湊和鎖定狀態。權限 `0600` |
| `$NEXUS_AGENT_HOME/account-audit.jsonl` | 稽核紀錄，只增不改。權限 `0600` |

## 稽核事件

每一筆都有 `v`（格式版本）、`at`（UTC 時間）和 `event`。紀錄不含密碼、符記和 cookie。

| `event` | 什麼時候 | 其他欄位 |
| --- | --- | --- |
| `login` | 登入成功 | `outcome` 是 `success`、`method`、`id`、`loginId` |
| `login` | 登入失敗 | `outcome` 是 `failure`、`method`、`reason`，帳號存在時有 `id` |
| `logout` | 登出 | `id`、`loginId` |
| `lock` | 帳號鎖定 | `id`、`lockedUntil` |
| `unlock` | 帳號解鎖 | `id`、`how`。`expired` 是時間到，`token` 是用了符記 |
| `password_change` | 改密碼 | `id`、`loginId` |
| `account_create` | 用網頁建帳號 | `id`、`role`、`by`、`byLoginId` |
| `account_disable`、`account_enable` | 停用、啟用 | `id`、`by`、`byLoginId` |
| `reset_token_issue` | 發重設符記 | `id`、`by`、`byLoginId`、`expiresAt` |
| `log_download` | 下載會話日誌 | `threadId`、`bytes`、`by`、`byLoginId`。不是帳號下載的只有 `byHostOwner` |
| `mcp_control` | 要對 MCP 連線做動作 | `server`、`action`、`by`、`byLoginId`。查狀態的 `action` 是 `status`，同一次登入查同一台，10 分鐘內只記第一次 |
| `mcp_control_result` | MCP 動作做完 | 同上，加 `outcome`。`ok` 有 `connections`，`refused` 和 `unavailable` 有 `message` |
| `conversation_search` | 看到一批含別人對話的檢索結果 | `searchId`、`filter`（全部條件，含關鍵字）、`offset`（這一批從第幾段起）、`threadIds`（這一批列出的每一段）、`by`、`byLoginId` |
| `conversation_turns` | 展開別人的對話，看命中的題目 | `searchId`、`threadId`、`turnSeqs`、`by`、`byLoginId` |
| `conversation_view` | 唯讀查看別人的對話，每載入一頁一筆 | `threadId`、`by`、`byLoginId`。從哪一題點進來是 `turnSeq`，往前翻的那一頁有 `beforeSeq` |
| `turn_topics_update`、`turn_label_correct`、`turn_label_backfill` | 改每輪標籤 | 見[每輪標籤查閱表](turn-labels.md#端點) |

- `id` 是被改的帳號，`by` 是動手的帳號，`loginId` 和 `byLoginId` 是哪一次登入。
- `method` 是 `password` 或 `token`。
- 登入失敗的 `reason` 是 `invalid_credentials`、`disabled`、`locked`、`rate_limited` 或 `bad_request`。閒置過久也記成 `disabled`。
- 超過登入次數上限時，那一段時間只記第一筆。
- 用 `nexus-account` 建的帳號不記在這裡。
- 時間到的鎖，等下一次登入時才記 `unlock`。
