# HTTP 查閱表

serve 監聽、標頭、下行連線、壓縮和對話列表的值。操作步驟見[在多人共用的主機上部署](../operations/shared-host.md)和[放在反向代理後面](../operations/reverse-proxy.md)。帳號和登入端點見[帳號密碼登入](../operations.md#帳號密碼登入)，`/livez`、`/readyz` 和 `/metrics` 見[探針與指標](../operations.md#探針與指標)。

## 監聽的旗標

都是 `serve` 的旗標，啟動時決定，改了要重啟。

| 旗標 | 預設 | 說明 |
| --- | --- | --- |
| `--port <n>` | `8787` | 0 到 65535 |
| `--host <ip>` | `127.0.0.1` | 只收具體的 IPv4 或 IPv6。主機名、帶 `%zone` 的寫法、`0.0.0.0` 和 `::`（含 `::ffff:0.0.0.0`）都拒絕 |
| `--tls-cert <檔>` | 無 | PEM 憑證鏈。相對路徑從 serve 的目前資料夾算 |
| `--tls-key <檔>` | 無 | PEM 私鑰，不能加密 |
| `--trusted-host <host[:port]>` | 無 | 瀏覽器網址列上的主機名，可多次。寫了 port 就只認那個 port，沒寫就認任何 port |
| `--public-url <網址>` | serve 自己的位址 | 啟動時印的網址。只收 `http`、`https`，不能帶帳密、query 和片段。它不會放行任何主機名 |
| `--unix-socket <路徑>` | 無 | 改聽這個 Unix socket，不綁 port |
| `--socket-group <gid>` | 無 | 代理所在群組的數字 gid，不收群組名 |

這些組合會讓 serve 起不來：

- `--tls-cert` 和 `--tls-key` 只給一個。
- `--host` 不是 loopback，又沒給憑證。
- `--unix-socket` 沒有配 `--socket-group` 和 `--public-url`。
- `--socket-group` 沒有配 `--unix-socket`。
- `--unix-socket` 配了 `--port`、`--host`、`--tls-cert` 或 `--tls-key`。

### socket 的目錄

`--unix-socket` 所在的目錄要符合這四項，不然 serve 起不來，home 底下也不會寫任何檔。

| 項目 | 要求 |
| --- | --- |
| 種類 | 真的目錄，不能是符號連結 |
| 擁有者 | serve 的帳號 |
| 群組 | `--socket-group` 給的那一個 |
| 權限 | `0750` 或 `0710` |

socket 檔本身是 `0666`。誰連得進來看目錄，不看這個檔。

啟動時路徑上已經有東西的話：

| 路徑上是什麼 | 結果 |
| --- | --- |
| 沒有行程在聽的 socket | 刪掉，照常啟動 |
| 有行程在聽的 socket | 起不來 |
| 別種檔 | 起不來，不動那個檔 |

正常停掉 serve 時，socket 檔會一起刪掉。

## 信任檢查

每個請求都要過這一關，`/livez`、`/readyz` 和 `/metrics` 也一樣。不合就回 `403`。本文超過上限的請求在這之前就回 `413`，見[共通的狀態碼](#共通的狀態碼)。

- `Host` 要是 loopback、`--host` 綁的 IP（任何 port）或 `--trusted-host` 列的名字。
- `Sec-Fetch-Site` 不能是 `cross-site`。
- 有 `Origin` 時，要跟 `Host` 是同一個主機名和 port。`Origin: null` 一律不行。

`X-Forwarded-*` 標頭 serve 不讀。

## 共通的狀態碼

`/threads` 底下的路由依這個順序檢查。

| 狀態碼 | 意思 |
| --- | --- |
| `413` | JSON 路由的本文超過 300 MiB。還沒做下面的檢查就回。上傳附件的路由 serve 不設上限 |
| `403` | 沒過信任檢查 |
| `401` | 沒有有效的登入 |
| `403` | 帳號的角色不能用這條路由 |
| `415` | `content-type` 不對。JSON 路由的 `GET` 也要帶 `application/json` |
| `400` | 請求有問題或處理失敗。回應有本文時看本文，例如 `body is not JSON`。本文是空的，原因在伺服器日誌 |

沒登入開 `/` 或 `/index.html` 會回 `303`，轉到 `./login`。

## 回應標頭

### 安全標頭

| 標頭 | 哪些回應 | 值 |
| --- | --- | --- |
| `x-content-type-options` | 全部，下面兩種除外 | `nosniff` |
| `x-frame-options` | HTML，含登入頁 | `DENY` |
| `content-security-policy` | HTML，含登入頁 | `script-src` 只有 `'self'` 和頁內腳本的雜湊，另有 `object-src 'none'`、`base-uri 'self'`、`frame-ancestors 'none'` |

沒有 `nosniff` 的兩種是：請求到 serve 之前，Node 自己回的 `400`、`408`、`413`、`431`；以及 WebSocket 握手時，函式庫自己回的 `101`、`400`、`405`、`503`。

### 快取標頭

| 檔案 | `cache-control` | 其他 |
| --- | --- | --- |
| HTML | `no-store` | |
| `assets/` 底下檔名帶雜湊的檔 | `public, max-age=31536000, immutable` | 內容一變，檔名就換 |
| 其他檔，例如 `embed.js` | `no-cache` | 有弱 `ETag`。瀏覽器每次都會問，沒變就回 `304` |

## Cookie

登入的 cookie 是 `HttpOnly`、`SameSite=Strict`、`Path=/`。serve 自己走 TLS（`--tls-cert`）時才有 `Secure`。放在反向代理後面時，由代理加上。

簽章密鑰在 `<home>/browser-session.json`，檔案 `0600`。帳號的登入狀態只在 serve 的記憶體裡，所以重啟後帳號使用者要重新登入。嵌入元件的 cookie 不受重啟影響，到期前一直有效，見[強制登出所有人](../operations/shared-host.md#強制登出所有人)。

serve 的輸出不印登入憑證，網址上的 `?token=` 沒有作用。

## 下行連線

下行是 serve 推事件給瀏覽器的連線。

- 網頁的一個分頁用一條 WebSocket，路徑是 `/threads/mux`。嵌入元件用 `/embed/threads/mux`。
- 握手失敗時，那一頁改用 SSE，30 秒後再試 WebSocket。
- 用 SSE 時，一個分頁最多佔兩條連線。瀏覽器走 HTTP/1.1 時，對同一個主機和 port 最多開 6 條，所以開到第三個分頁，送訊息和載入都會排隊，看起來像按了沒反應。關掉多的分頁就好。走 WebSocket 沒有這個限制。

WebSocket 握手的回應：

| 狀態碼 | 意思 |
| --- | --- |
| `101` | 成功 |
| `401` | 沒有有效的登入 |
| `403` | 沒有帶 `Origin`，或沒過信任檢查 |
| `404` | 不是上面兩條路徑 |
| `503` | 一台 serve 的 WebSocket 滿 1,024 條 |

### `downlink` 設定

寫在 `--patch` 檔的 `downlink` 那一列，改了要重啟。這一列不能關，寫 `disabled: true` 會讓 serve 起不來。要放寬就把數值調大。

`--patch` 檔裡一列都不剩時，內容要寫成 `[]`。空檔或只剩註解的檔會讓 serve 起不來。

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `heartbeatIntervalMs` | `2000` | 心跳間隔，1 到 2147483647 毫秒 |
| `maxQueuedBytes` | `2097152` | 每條下行排著等送的事件上限，單位是位元組 |
| `webSocketCompression` | `false` | WebSocket 要不要壓縮，見[壓縮下行 WebSocket](#壓縮下行-websocket) |

serve 會切斷這幾種下行。網頁會自己重連，並重讀歷史。

| 情況 | 怎麼判斷 |
| --- | --- |
| WebSocket 沒有回應 | 連兩次心跳都沒有回應，下一次心跳時切斷 |
| SSE 卡住 | 有資料送不出去，連兩次心跳都沒有進展，下一次心跳時切斷 |
| 對方收得太慢 | 排著的事件超過 `maxQueuedBytes`。只切斷那一條，其他分頁不受影響 |

- SSE 閒著、沒有資料要送時，serve 看不出對方已經斷了。那條對話要等連線斷掉才會撤出記憶體。用 SSH 轉 port 的，要靠 sshd 的 `ClientAliveInterval` 收。
- **單一事件本身超過 `maxQueuedBytes`，連線也會被切斷**，例如很大的工具結果。調大 `spill-policy` 或讀檔的上限時，這個值要跟著調大。
- 被切斷時，伺服器日誌會有 `[下行]` 開頭的一行，不含對話內容。

## 壓縮 HTTP 回應

出廠不壓縮。頻寬小的網段，例如跨廠區或 VPN，才需要打開。

| 旗標 | 預設 | 說明 |
| --- | --- | --- |
| `--compression <none\|gzip>` | `none` | `gzip` 是打開 |
| `--compression-level <0-9>` | `1` | gzip 等級 |
| `--compression-threshold <位元組>` | `1024` | 已知長度小於這個值就不壓 |

值不合格式時，serve 起不來。沒打開 `gzip` 時，另外兩個旗標會檢查格式，但沒有作用。

| 回應 | 壓不壓 |
| --- | --- |
| 網頁的 JS、CSS、HTML，和 JSON（歷史、列表） | 壓。瀏覽器要在 `Accept-Encoding` 接受 gzip，而且沒有更偏好不壓縮 |
| SSE 下行 | 不壓，壓了就不能即時送 |
| 帶 `Content-Range` 的 | 不壓 |

- `--compression-threshold` 目前沒有效果，因為 serve 的回應都不帶長度。很短的回應也會壓，例如探針的 `ok`。探針或指標的抓取端不要壓縮，就不要送 `Accept-Encoding: gzip`。
- 前面有反向代理時，代理和 serve 只要一邊壓縮。

## 壓縮下行 WebSocket

由 `downlink` 的 `webSocketCompression` 決定，出廠是關的。跟 `--compression` 是兩件事。

```yaml
- id: downlink
  config:
    webSocketCompression: true
```

打開之後不用改網頁。瀏覽器握手時自己會提出壓縮，沒提的照原樣收送。SSE 下行不受影響。

**使用者到 serve 之間的頻寬不夠，而且主機的 CPU 有餘裕，才打開。** 它省頻寬，用 CPU 和記憶體去換。

| 項目 | 打開之後 |
| --- | --- |
| 下行的流量 | 少九成以上 |
| 整台主機的 CPU | 1,024 條連線同時收回覆時，是不壓縮的約 2.9 到 3.6 倍 |
| serve 主執行緒 | 同樣情況下，92% 到 99% 的時間在忙。不壓縮是 44% 到 71% |
| 回覆送完的時間 | 1,024 條連線每輪都重連時，是不壓縮的約 1.8 倍。連線留著時沒有差別 |
| 記憶體 | 每條連線多一份壓縮狀態，不算在 `--max-old-space-size` 裡 |

倍數是在 4 vCPU 的 Linux 上量的，你的主機會不同。

壓縮參數寫死，不能設定：等級 1，伺服器視窗 12，`memLevel` 5。瀏覽器要求更小的伺服器視窗時，握手會失敗，那一頁改用 SSE。

前面有 TLS 代理時，壓縮後的長度可能洩漏內容（CRIME、BREACH 這一類攻擊）。攻擊者要能反覆塞內容進對話，又看得到加密後的長度。

## 對話列表

`GET /threads` 回對話列表，要帶 `content-type: application/json`。參數都是選填，都不帶就回整份。

| 參數 | 說明 |
| --- | --- |
| `limit` | 一頁幾條，1 到 200 |
| `cursor` | 上一頁回的 `nextCursor`，原樣送回 |
| `q` | 只列標題含這段字的，不分大小寫 |
| `archived` | `exclude` 不列封存的，`only` 只列封存的 |
| `id` | 只回這幾條，可多次，最多 200 個。不能跟別的參數一起用 |

參數不合時回 `invalid_argument`。

| 回應欄位 | 說明 |
| --- | --- |
| `items` | 這一頁的對話 |
| `nextCursor` | 還有下一頁時才有 |
| `pinnedThreadIds`、`archivedThreadIds` | 釘選和封存的對話 |
| `unreadable` | 列不出來的會話日誌有幾份 |

網頁側欄一次載 50 條，按「載入更多」再 50 條。釘選的、打開的、在跑的對話沒載到也會補上。

### 列表什麼時候更新

serve 啟動後會把會話日誌讀一遍，建好之前打開側欄要等。對話很多時會等幾秒。

| 改動 | 什麼時候看得到 |
| --- | --- |
| 在這台 serve 上新開、說話、改名、分支、刪除、還原 | 下一次列表 |
| `per-thread` 下，一輪跑完之後才寫進日誌的，例如模型產生的標題 | 同下一列 |
| 手動搬檔，或別的程式寫的 | 離上一次重掃滿 30 秒後，有人列表就在背景重掃。掃完之後的下一次列表 |

### 「N 份無法顯示」

側欄最下面的數字就是 `unreadable`。這些對話列不出來，也搜不到。檔案原樣留著，serve 不會改也不會刪。

| 原因 | 處理 |
| --- | --- |
| 日誌的格式比這台 serve 新，通常是升級後又退回舊版 | 換回寫它的版本，或更新的版本 |
| 檔案開頭壞了 | 見[升級與回滾](../operations.md#升級與回滾) |
| `sessions/` 底下的檔名跟內容對不上，例如手動改過名字，或同一條對話有新舊兩種放法 | 見[升級與回滾](../operations.md#升級與回滾) |

## 釘選、封存與改名

釘選和封存存在 `<home>/thread-organization.json`，檔案 `0600`，換瀏覽器也還在。會話日誌關掉落盤時沒有這兩個功能。

封存的對話：

- 不會送出任何模型請求。往裡面送話、排著的輸入、目標續行和背景子代理的來信，都會開一輪再以 `blocked` 結束。
- 封存時送進去的話，模型看不到，取消封存之後也看不到。畫面的歷史會留著。
- 進行中的目標會停下。取消封存不會自己接回來，要打 `/goal resume`。
- 還在跑的對話不能直接封存，會回 `thread_active`，`activity` 是哪幾類工作在跑。帶 `stopActivity: true` 會先封存，再停掉那一輪和全部背景子代理。

改名（`thread.rename`）：

- 手動取的標題會固定住，自動產生的標題不會蓋過它。
- 標題會照 `thread-title` 的 `maxTitleBytes` 截短。整理完是空的，回 `title_invalid`，標題不變。
- 標題寫在會話日誌裡。關掉落盤時，serve 重啟就沒了。
- 寫進磁碟失敗時，改名仍算成功，伺服器日誌會記一行，下次寫入時再試。
