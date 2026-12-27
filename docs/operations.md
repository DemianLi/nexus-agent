# 操作指南

跑起來之後會撞到的事：圍堵、會話日誌、瀏覽器會話的安全約束、執行上限、評測。
怎麼安裝與怎麼起一條 agent 見 [README.md](../README.md)；提交規則見 [contributing.md](development/contributing.md)。

## 檔案圍堵

步驟見[管理檔案權限與核准](operations/permissions.md)，數值見[權限查閱表](reference/permissions.md)，原理見[檔案圍堵與沙箱怎麼運作](internals/sandbox.md)。

## 多人共用主機的部署清單

見[在多人共用的主機上部署](operations/shared-host.md)。

## 會話日誌

見[保管會話日誌](operations/session-log.md)、[會話日誌查閱表](reference/session-log.md)與[會話日誌怎麼運作](internals/session-log.md)。

## 已刪除存放區

見[復原刪掉的對話](operations/session-log.md#復原刪掉的對話)、[刪除與復原的錯誤碼](reference/session-log.md#刪除與復原的錯誤碼)與[刪除與復原怎麼運作](internals/session-log.md#刪除與復原)。

## 接著上一次跑下去

見[接著上一次的對話](operations/session-log.md#接著上一次的對話)、[接續對話的條件](reference/session-log.md#接續對話的條件)、[工具結果](reference/limits.md#工具結果)、[附件與圖片的上限](reference/limits.md#附件與圖片)與[附件怎麼運作](internals/session-log.md#附件)。

## 瀏覽器會話的安全約束

見[選使用者怎麼連進來](operations/shared-host.md#6-選使用者怎麼連進來)和 [HTTP 查閱表](reference/http.md)。

## 帳號密碼登入

<a id="帳號管理與角色"></a><a id="mcp-連線管理"></a>怎麼做：[管理帳號](operations/accounts.md)、[處理 MCP 連線問題](operations/mcp-connections.md)。查閱：[帳號查閱表](reference/accounts.md)、[MCP 連線查閱表](reference/mcp-connections.md)。內部：[帳號與登入怎麼運作](internals/accounts.md)。

## 嵌入方換票登入

[#2370](https://github.com/DemianLi/nexus-agent/issues/2370)，地圖 [#2365](https://github.com/DemianLi/nexus-agent/issues/2365) 第 4 點。
嵌入 `<nexus-chat>` 的系統（嵌入方）用自己後端手上的服務憑證，替一位已經登入它的使用者，向 serve 換一張只能用一次的短效登入票；
瀏覽器裡的元件再拿這張票兌換一顆**只能打嵌入路由**的 cookie。

**現況**：表上有的人換得到票、兌換得到嵌入 cookie，只打得開自己開的對話（下面〈對話歸誰〉）。元件用 `el.signIn(ticket)` 兌換，快到期或被 `401` 擋下時發 `nexus-ticket-needed` 通知宿主頁換新票，見 [`embed-chat.md`](embed-chat.md) 的〈換票登入〉。

### 設定

`embed-login` 那一列，起動期讀一次，改了要重啟。出廠值：

```yaml
- id: embed-login
  name: '#settings/embed-login'
  config:
    embedders: []          # 出廠沒有嵌入方：沒有換票的路由
    ticketTtlSeconds: 60   # 票多久沒兌換就作廢，10 到 300
    cookieMaxAgeSeconds: 900   # 兌換出來的嵌入 cookie 多久失效，60 到 86400
```

加一個嵌入方，在自己的 `--patch <檔>`（或 `plugin config set embed-login --file -`）整份寫出 `config`（patch 是整份替換）：

```yaml
- id: embed-login
  config:
    embedders:
      - id: crm                                   # 小寫英數與 -，最長 32 字；寫進稽核與預設的憑證檔名
        # credentialFile: /var/lib/nexus-agent/embed-credential-crm   # 絕對路徑；不寫就是 <home>/embed-credential-<id>
    ticketTtlSeconds: 60
    cookieMaxAgeSeconds: 900
```

- **服務憑證檔**：serve 啟動時讀，沒有就建（目錄 `0700`、檔 `0600`，內容是 43 字元的 base64url 加換行）；權限過寬或內容認不得就**起不來**。把檔的內容交給嵌入方的後端，只放在後端，不能進瀏覽器。要換憑證就刪掉檔再重啟。
- `id` 不能重複；每個嵌入方的憑證檔（含預設路徑）各自一個，也不能跟指標的 token 檔同一個：撞到就**起不來**，訊息指名兩邊。比的是絕對路徑，經 symlink 換了名字的同一個檔看不出來。
- **有嵌入方就要有身分對應表**（下一節），沒有就**起不來**。
- 啟動日誌印一行 `嵌入換票：開 POST /embed/exchange（嵌入方 crm，憑證在 …；稽核記在 …）；兌換 POST /embed/session，嵌入 cookie 900 秒；身分對應表 <路徑>（N 筆）`，**不印憑證本身**。沒有嵌入方時印 `嵌入換票：關（embed-login 沒有嵌入方）`。

### 身分對應表

#1827 D231：嵌入方說「這是我的使用者 alice」，要照管理者寫的表對到 nexus 的使用者代號，不在表上就拒；服務憑證外洩時，只能冒充表上的人。
換票、兌換、每一個帶嵌入 cookie 的請求都查這張表。

`<home>/embed-identities.json`，權限 `0600`，**由管理者寫**，serve 不會替你建。位置固定，不能在設定裡改：表是憑證層級的東西，不跟插件設定放在一起。

```json
{
  "version": 1,
  "mappings": [
    { "embedder": "crm", "subject": "alice", "userId": "alice" },
    { "embedder": "erp", "subject": "A12345", "userId": "alice" }
  ]
}
```

- `embedder`：`embed-login` 設定裡有的嵌入方 id。
- `subject`：嵌入方換票時送的對方帳號，1 到 256 字，**照原樣比**（大小寫不同就是不同的人）。
- `userId`：nexus 這邊的使用者代號，小寫英數開頭、只含小寫英數與 `. _ -`，最長 64 字。帳號系統（#1428）上線時，這一欄要遷成帳號 id。
- 同一組 (`embedder`, `subject`) 只能出現一次；不同系統的帳號可以對到同一個 `userId`（同一個人從兩個系統進來）。
  **從兩個系統進來看到的對話是分開的**：對話歸「使用者代號＋嵌入方」，同一個人從另一個系統進來看不到這邊的對話，見〈對話歸誰〉。
- 不認得的欄位、多的欄位都算不合規，不默默忽略。檔不能超過 1 MiB。
- **啟動時**：檔不在、權限過寬、不合規就**起不來**。訊息指名檔與第幾筆，**不印 `subject`、`userId` 的值**。
- **跑著時改表不用重啟**：查表前先看檔的修改時間、大小、inode 與權限（最多每秒一次），變了才重讀。
  - 從表上拿掉一個人：之後他換不到票，手上還沒到期的嵌入 cookie 最多晚一秒，下一個請求就是 `401`，已經開著的多工連線下一條串流也是。
    **已經開著的下行最多晚兩秒切掉**（看檔最多晚一秒、重驗每秒一輪，見〈兌換成嵌入 cookie〉），還沒送出的事件不送。
  - 改壞了（不合規、權限變寬、被刪）：**一律拒**，換票與兌換回 `403 identity_rejected`（稽核的 `reason` 是 `identity_table_invalid`），嵌入 cookie 一律 `401`，已經開著的嵌入版下行同樣切掉；伺服器日誌記一行（原因變了再記），不印 `subject`、`userId` 的值。修好之後下一次查表自動恢復，日誌記一行恢復。

### 換票

```
POST /embed/exchange                 # 代理後面是 /nexus/embed/exchange
Authorization: Bearer <服務憑證>
Content-Type: application/json

{ "subject": "<對方帳號>", "sessionId": "<對方的登入 session id>" }
```

| 回應 | 什麼時候 |
| --- | --- |
| `200 { "ticket", "expiresAt" }` | 發票。`expiresAt` 是毫秒時間戳 |
| `401 unauthorized` | 缺憑證、憑證錯、不是 `Bearer <值>` 的形狀：**一律同一個回應**，看不出是哪一種、也看不出有哪些嵌入方 |
| `403 { "error": "identity_rejected" }` | 這個嵌入方的這個對方帳號不在對應表上（稽核的 `reason` 是 `not_mapped`），或對應表跑著時壞了（`identity_table_invalid`） |
| `400 { "error": "bad_request", "reason" }` | Content-Type 不是 `application/json`、本文不是 UTF-8 或 JSON、不是剛好這兩個欄位、欄位空或超過 256 字、本文超過 4096 位元組 |
| `503 { "error": "capacity" }` | 還沒兌換、還沒過期的票已有 1024 張 |
| `500` | 稽核紀錄寫不進去：不發票 |
| `403`（純文字） | Host 不是 loopback 也不是 `--trusted-host` 指名的，或 `Sec-Fetch-Site: cross-site`、Origin 跟 Host 不同源；同 wire |
| `405` | 不是 `POST` |

- 憑證決定是哪一個嵌入方，本文裡沒有嵌入方 id。serve 拿請求帶的值跟每一個嵌入方的憑證各比一次（比雜湊，長度固定、不提早結束）。
- **票只放在記憶體**：只能兌換一次，到期或用過就刪，serve 重啟就全部作廢。續期就是用同一個 `sessionId` 再換一張。
- 瀏覽器的會話 cookie 換不到票；服務憑證也打不了 wire 與指標。

### 兌換成嵌入 cookie

元件在瀏覽器裡拿票打（同源，經代理）：

```
POST /embed/session                  # 代理後面是 /nexus/embed/session
Content-Type: application/json

{ "ticket": "<票>" }
```

| 回應 | 什麼時候 |
| --- | --- |
| `200 { "expiresAt", "identityFingerprint", "threadId"? }` 加 `Set-Cookie` | 兌換成功。`expiresAt` 是 cookie 失效的毫秒時間戳；`identityFingerprint` 見下面「身分指紋」；`threadId` 見下面「回到上一條」 |
| `401 { "error": "ticket_invalid" }` | 沒有這張票、用過了、serve 重啟過：**一律同一個回應** |
| `401 { "error": "ticket_expired" }` | 票過了 `ticketTtlSeconds` 才來兌換 |
| `403 { "error": "identity_rejected" }` | 換票之後對應被撤掉、或對到了別的使用者：兌換時會再對一次 |
| `400 { "error": "bad_request", "reason" }` | Content-Type 不是 `application/json`、本文不是 UTF-8 或 JSON、不是剛好一個 `ticket` 欄位、票不是 1 到 256 字的字串、本文超過 1024 位元組 |
| `500` | 稽核紀錄寫不進去：不設 cookie |
| `403`（純文字）、`405` | 同換票 |

- **嵌入 cookie 跟獨立頁面那顆是兩顆**：名字是 `nexus-embed-…`（獨立頁面的帳號登入 cookie 是 `nexus-acct-…`），簽章用從同一把密鑰導出的另一把，值搬到對方的名字底下也驗不過。屬性同獨立頁面那顆（`HttpOnly`、`SameSite=Strict`、`Path=/`、不設 `Domain`，serve 自己的 listener 走 TLS 才加 `Secure`），經代理照樣由 `proxy_cookie_path` 改成 `/nexus/`。
- **只打得到 `/embed/…`**：帶嵌入 cookie 打 `/threads`、`/threads/mux` 是 `401`，打獨立頁面（`/`、`/index.html`）被轉到登入頁（`303`），跟沒帶 cookie 一樣。獨立頁面的帳號登入 cookie 照舊打得到嵌入路由。
- cookie 裡帶著身分（嵌入方、對方帳號、nexus 使用者、session id 的 sha256），伺服器不留狀態：到期前、對應還在表上就一直有效，重啟 serve 也不會作廢。把某個嵌入方從設定拿掉再重啟，它簽出去的嵌入 cookie 就驗不過；要讓所有 cookie（含獨立頁面那顆）一起失效，換掉 home 裡的瀏覽器會話密鑰。
- **續期**：快到期時嵌入方的後端用同一個 `sessionId` 再換一張票，元件再兌換一次；新的 cookie 同名，蓋掉舊的。身分指紋跟上一次一樣時元件不重接，已經開著的下行留在原本的 WebSocket 上不斷，之後新開的下行才走帶新 cookie 的連線（[`embed-chat.md`](embed-chat.md)〈續期〉）；不一樣才改接 serve 回的那一條。
- **身分指紋**（`identityFingerprint`）：讓元件分得出續期的是同一個人還是換了人。同一個嵌入方＋使用者代號就相同，跟「對話歸誰」的範圍一樣（換 `sessionId`、表上另一個對方帳號對到同一個使用者代號，都算同一個人）。它是用瀏覽器會話密鑰導出的另一把子鑰算的 HMAC：反查不回使用者代號，不同的 serve 算出來不同，換掉密鑰之後全部改變（那時所有 cookie 也一起失效）。
- 多工連線（`/embed/threads/mux`）建立時看 cookie；連線上每開一條串流，都用那顆 cookie 再查一次對應表與對話歸誰。兌換或續期之後，新開的串流要走新的連線，新的 cookie 才帶得上：舊連線上新開的串流，舊 cookie 過期之後就是 `401`。
- **已經開著的下行每秒重驗一次**（[#2489](https://github.com/DemianLi/nexus-agent/issues/2489)，#1827 D239）：拿開線時那顆 cookie（多工連線上是連線建立時那顆）照上面的規則再驗一次，SSE 與多工連線上的都算。
  - 從表上拿掉、對到別的使用者、表改壞了：切掉，還沒送出的事件不送，稽核記一筆 `cut`（〈稽核紀錄〉）。
  - 只是過期：同一條登入（同一個嵌入方、對方帳號、使用者代號、`sessionId`）已經兌換到一顆還沒到期的 cookie，就不切；沒有就切。
  - 「續上了沒」只記在 serve 的記憶體裡，兌換的稽核寫好之後才記；serve 重開就清空：**只認重開之後的兌換**，重開之後還沒再兌換過的登入，開線那顆 cookie 一到期，下行就被切。
  - 切掉之後元件照下行結束處理：重開下行時 cookie 已經失效就是 `401`，元件發 `nexus-ticket-needed`（[`embed-chat.md`](embed-chat.md)〈續期〉）。
  - 獨立頁面那顆 cookie（主機擁有者）開的下行不重驗。
- **回到上一條**：這一次登入（同一個人、同一個嵌入方、同一個 `sessionId`）開過、已經落盤的對話，`threadId` 是最新開的那一條，元件接著開它；沒開過、還沒落盤、會話不落盤、或查不到（伺服器日誌記一行）就不帶。換人登入、或同一個人換了 `sessionId`，都不帶。
- **`sessionId` 要是猜不到的隨機值**：它記進稽核檔與對話（只記 sha256，不加鹽，兩邊同一個值），「回到上一條」也照它找。用使用者帳號、遞增的號碼這類猜得到的值，讀得到這兩份檔的人就反查得回來。

### 對話歸誰

#1827 D231 Q3。嵌入 cookie 開的新對話，記下開它的人（使用者代號、嵌入方、哪一次登入），寫在會話日誌的 header（格式 54 起），之後不改。

- **嵌入 cookie 只打得開自己開的對話**：使用者代號與嵌入方都要對上；同一個人另一次登入（`sessionId` 不同）也打得開。不是自己的回 `thread_not_owned`，訊息不說是誰的。
- **獨立頁面的 cookie（主機擁有者）打得開任何一條**；嵌入路由照舊只打得開嵌入版開的。主機擁有者從嵌入路由開的對話不記開它的人。
- **沒記開它的人的嵌入版對話，嵌入 cookie 一律打不開**：主機擁有者從嵌入路由開的，和格式 53 以前開的都是。
- 續接不補開它的人；分叉出來的不抄（只有主機擁有者分叉得了）。
- 同一個新 id 兩個人同時開：先建起來的那位擁有它，晚到的回 `thread_not_owned`。
- 元件收到 `thread_not_owned` 不重試，跟使用者說這不是他的對話、請按「新對話」。換過票的元件只接 `threadId`，不接瀏覽器上記著的那一條，所以換人登入不會碰到上一位的對話。

### 稽核紀錄

`<home>/embed-audit.jsonl`，一行一筆、只追加、`0600`。過了服務憑證的每筆寫好（`datasync`）才回應；憑證錯的不等落盤。

```json
{"v":1,"at":"2026-11-06T08:00:00.000Z","event":"exchange","outcome":"issued","embedder":"crm","subject":"alice","sessionIdSha256":"…","userId":"alice"}
```

- 換票（`event: "exchange"`）的 `outcome`：`issued` 與 `capacity`（帶 `userId`）、`identity_rejected`、`bad_request`（帶 `reason`）、`capacity`、`unauthenticated`。
- 兌換（`event: "redeem"`）的 `outcome`：`redeemed`（帶 `userId` 與 `cookieExpiresAt`）、`ticket_expired`、`identity_rejected`（帶 `reason`，對應被撤或對到別人是 `user_changed`），都帶票上的嵌入方、對方帳號與 session id 的 sha256；票不存在、用過、本文不對的兌換認不出是誰，記成 `unauthenticated`。
- 嵌入版下行（`event: "stream"`，#2489）：都帶嵌入方、對方帳號、使用者代號、session id 的 sha256、`threadId` 與 `streamId`（每條下行一個隨機值）。
  - `opened`：**寫好才開線**；寫不進去回 `500`、不開線，伺服器日誌記一行。主機擁有者開的下行不記。
  - `closed`（帶 `by`）：`client` 是請求被中止（瀏覽器關掉、斷線、多工連線上收掉這一條）；`server` 是 serve 這一側收掉（對話收掉、積壓太多被斷開）。serve 收尾時還開著的：多工連線上的先被關掉連線，記 `client`；SSE 上的實測記 `server`（看時序，不保證）。
  - `cut`（帶 `reason`）：重驗沒過被切掉。`reason` 是 `not_mapped`（從表上拿掉或對到別人）、`table_invalid`、`expired`（過期而且沒續上）。系統時鐘往回撥到簽發時間之前時是 `bad_cookie`。
  - 每一筆 `opened` 最多配一筆同 `streamId` 的 `closed` 或 `cut`（同一人可以對同一條對話開好幾條，要靠 `streamId` 配）；serve 被強制結束、或那一筆寫不進去時就缺。`opened` 寫好時請求已經中止、或 serve 正在收尾的，不開線、回 `503`，緊接著記同 `streamId` 的 `closed`（`client`／`server`）。`closed`、`cut` 寫不進去只記伺服器日誌，不影響下行。`opened` 的 `at` 是開始寫那一筆的時間，線在它寫好之後才開。
- 嵌入身分碰到不是自己的對話（`event: "access"`，`outcome: "refused"`）：帶身分、`threadId`、`route`（`stream`、`history`、`attachment`、`command`）與 `reason`（`thread_not_owned`：別人開的；`not_embedded`：不是嵌入版開的，見〈對話歸誰〉）。寫不進去照樣回拒絕，只記伺服器日誌。主機擁有者從嵌入路由被拒的不記。
- **不記秘密**：服務憑證與票都不記，對方的 session id 只記 sha256。
- **認不出是誰的請求會合併**（換票時憑證錯、兌換時票不存在或用過或本文不對，兩種 `event` 各自一個時間窗）：它們不知道是誰打的，也最容易被大量打。每 60 秒的時間窗裡，第一次照記一行（`count: 1`），之後只計數；時間窗過了之後**再有**一次同一類的請求、或 serve 收尾時，把計到的寫成一行（`count` 是第一行之後的次數，`from` 是這個時間窗第一次的時間，`to` 是最後一次）。serve 被強制結束時這段計數遺失。所以每一類每個時間窗最多兩行，檔案不會因為有人一直打錯憑證或亂丟票而無上限地長。
- 過了服務憑證的換票、找得到票的兌換一筆一行：打的人是設定裡指名的嵌入方。

## 放在反向代理後面

見[放在反向代理後面](operations/reverse-proxy.md)。

## 直接綁內網位址（`--host` 加 TLS）

見[直接綁內網位址](operations/shared-host.md#直接綁內網位址)。

## 金鑰放哪裡

步驟見[放金鑰](operations/credentials.md)，順序與格式見[金鑰查閱表](reference/credentials.md)。

## 經代理連外

見[經代理連外](operations/outbound-proxy.md)。

## 核對安裝內容

步驟見[核對安裝內容](operations/verify-install.md)，每個檔是什麼、漏洞掃描怎麼判見[發版檔案查閱表](reference/release-files.md)。

## 伺服器日誌的等級與格式

操作步驟見[看伺服器日誌](operations/monitoring.md#看伺服器日誌)，等級、格式與欄位見[監看查閱表](reference/monitoring.md)。

## 探針與指標

操作步驟見[監看 serve](operations/monitoring.md)，端點、指標與設定見[監看查閱表](reference/monitoring.md#端點)。

## 壓縮 HTTP 回應（gzip）

見[壓縮 HTTP 回應](reference/http.md#壓縮-http-回應)。

## 下行 WebSocket 的壓縮

見[壓縮下行 WebSocket](reference/http.md#壓縮下行-websocket)。

## 行程模型：`single` 與 `per-thread`

操作步驟見[管理行程模型](operations/process-model.md)，設定、名額與結束碼見[行程模型查閱表](reference/process-model.md)，運作方式見[行程模型怎麼運作](internals/process-model.md)。

## 用 systemd 常駐

步驟見[用 systemd 安裝](operations/systemd.md)，每個值見 [systemd 查閱表](reference/systemd.md)。

## 在 Docker 裡跑

步驟見[用 Docker 安裝](operations/docker.md)，支援的主機與參數見 [Docker 查閱表](reference/docker.md)。

## 升級與回滾

步驟見[升級與回滾](operations/upgrade.md)，資料目錄裡有什麼見[資料目錄查閱表](reference/home-files.md)。

## 執行上限

見[調整執行上限](operations/limits.md)與[執行上限查閱表](reference/limits.md)。

## 前景子代理的核准

見[核准結果的代碼](reference/subagents.md#核准結果的代碼)與[前景子代理怎麼運作](internals/subagents.md#前景子代理)。

## 背景子代理

見[限制背景子代理](operations/limits.md#限制背景子代理)、[子代理查閱表](reference/subagents.md)與[背景子代理怎麼運作](internals/subagents.md#背景子代理)。

## plugin 清單

[管理插件清單](operations/plugins.md)、[插件清單查閱表](reference/plugins.md)、[插件清單的檔案與指令](reference/plugin-files.md)、[系統提示詞](reference/system-prompt.md)、[模型連線](reference/live-model.md)、[每輪標籤](reference/turn-labels.md)、[時間讀數](reference/time-context.md)、[容量與記憶體](reference/capacity.md)、[MCP 工具](reference/mcp-tools.md)、[插件清單怎麼運作](internals/plugin-list.md)、[容量與記憶體怎麼運作](internals/capacity.md)、[模型請求怎麼運作](internals/model-requests.md)

## 核准

步驟見[試一次核准](operations/permissions.md#試一次核准)，各入口的差別見[哪些入口會停下來問人](reference/permissions.md#哪些入口會停下來問人)。測試會讀下面這道指令：

```bash
pnpm --filter @nexus/harness run serve --patch src/approval.patch.yml --process-model single
```

## 評測

見[評測的量測規矩](development/eval.md)。

## 點名子代理

見[點名子代理](reference/subagents.md#點名子代理)與[點名怎麼運作](internals/subagents.md#點名)。

## 瀏覽器時區（`client_time_zone`）

見[瀏覽器時區怎麼運作](internals/client-requests.md#瀏覽器時區)與[升 Node 之前檢查時區名稱](operations/session-log.md#升-node-之前檢查時區名稱)。

## 重送同一句話（請求編號）

見[請求編號怎麼運作](internals/client-requests.md#請求編號)。

## 成本與觀測分頁的口徑與限制

見[成本與觀測分頁查閱表](reference/usage-pages.md)。
