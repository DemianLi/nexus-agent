# 監看查閱表

操作步驟見[監看 serve](../operations/monitoring.md)。

## 日誌寫到哪裡

| 誰寫的 | 寫到 | 格式 |
| --- | --- | --- |
| `single` 的 `serve` | 標準輸出 | 照 `logger-console` |
| `per-thread` 的前台與對話行程 | 標準錯誤 | 照 `logger-console` |
| 監督行程、宿主、組合行程 | 標準錯誤 | 一律純文字，沒有等級，不看門檻 |
| 起不來、收尾失敗 | 標準錯誤 | 一律純文字，不看格式與門檻 |

- 不寫檔、不輪替，也不轉送到 syslog、OTLP 或 HTTP。
- 命令列的 `--help`、`--version`、`--dump-config`、`--dump-config-schema` 不是日誌。它們照原樣寫標準輸出，不加前綴，不看門檻。
- CLI 的輸出不歸這裡管。

## 文字格式

```text
2026-10-19 10:00:00 [W] serve [組裝] thread "x" 這一條沒掛上：…
```

依序是時間、等級、logger 名和訊息。等級是 `[E]`、`[W]`、`[I]`、`[D]`。訊息有好幾行時，第二行起會縮排。

## 日誌的等級

| 等級 | 放什麼 |
| --- | --- |
| `error` | 起不來時收尾也出錯（`[啟動失敗]`）、插件關不掉、MCP 連線的錯誤 |
| `warn` | 要人處理的事，見下表 |
| `info` | 目前的狀態：網址、模型、插件清單、會話日誌的位置、上限、閒置逐出、遙測、`[會話日誌] … 接回來了`、`[對照快照]` 的摘要 |
| `debug` | 給開發者看的細節，出廠不印 |

常見的 `warn`：

| 開頭 | 意思 |
| --- | --- |
| `[組裝]` | 某條對話有插件沒掛上，或掛上時有警告 |
| `[外掛]` | 插件要講的話，包括 MCP 斷線重連的進度 |
| `[權限]` | 某條對話的權限被收窄 |
| `[清單]` | 插件清單有問題 |
| `[請求]` | 一個請求處理失敗，回了 `400`。寫出方法和路徑，不寫 `?` 後面的部分 |
| `[回合]` | 一輪對話失敗，見[回合失敗那一行](#回合失敗那一行) |
| `[會話日誌]`、`[對照快照]`、`[變更紀錄]` | 檔案寫不進去或讀不了 |
| `[儲存]` | 磁碟滿了、又有空間了，或查不到 |
| `[輪次]` | 一輪失敗的原因，例如空間用完 |
| `[指標]` | 前台收不到某條對話的失敗計數，會自己重連 |
| `[home 鎖]` | 這個平台鎖不住資料夾，擋不了第二個 `serve` |
| `代理：` | 代理設定不能用 |
| `serve 收尾逾時` | 收尾超過 5 秒，被強制結束。可能有沒寫進會話日誌的內容 |

## 日誌的設定

`logger-console`。只有 `serve` 有這一列。啟動時讀一次，改了要重啟，不能停用。

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `format` | `text` | `text` 或 `json` |
| `levels` | `{ default: info }` | 以 logger 名為鍵。`default` 給沒有單獨寫的 logger。值是 `error`、`warn`、`info`、`debug`，不收數字 |
| `showTime` | `'yyyy-MM-dd hh:mm:ss '` | 文字格式的時間樣板。空字串不印時間 |
| `colors` | `false` | 文字格式的顏色，`false` 或 0 到 3。JSON 一律沒有顏色 |
| `maxLength` | 10240 | 每一行最多幾個字元，超過的截斷並接 `...`。JSON 的 `msg` 也會截 |

設定驗不過時整列不生效，全部回到出廠值，啟動日誌會有一段警告。

## JSON 格式

一行一個 JSON 物件。訊息裡的換行留在字串裡，不會多出一行。

| 欄位 | 內容 |
| --- | --- |
| `ts` | UTC 時間，例如 `2026-10-19T02:00:00.000Z` |
| `level` | `error`、`warn`、`info`、`debug` |
| `logger` | logger 名，例如 `serve`、`mcp`、插件名 |
| `msg` | 訊息。錯誤物件放 `stack`，沒有 `stack` 就放 `message` |

`[回合]` 那一行另外帶下面幾個欄位，沒有值的不出現。其他行都沒有。

| 欄位 | 內容 |
| --- | --- |
| `thread_id` | 對話編號 |
| `run_id` | 那一句話的編號 |
| `session_id` | 子代理日誌的編號，只有背景子代理有 |
| `seq` | 會話日誌的第幾筆 |
| `code` | 失敗碼 |
| `status` | HTTP 狀態碼 |
| `provider_request_id` | 模型供應商的請求編號。超過 200 字元會截斷並接 `…` |

## 回合失敗那一行

```text
[回合] thread "t1" run "9f0c…" 失敗（日誌第 4 筆）：SERVER status=502 request_id=gw-123
```

| 這一段 | 意思 |
| --- | --- |
| `thread "t1"` | 對話編號。會話日誌在 `$NEXUS_AGENT_HOME/sessions/<專案目錄>/t1/session.v<N>.jsonl` |
| `run "…"` | 那一句話的編號，就是 `run.start` 回的 `run_id`。核准後接著跑的輪沒有這一段。背景子代理失敗時是子代理的編號 |
| `日誌第 N 筆` | 會話日誌裡 `seq` 是 N 的那一筆，類型是 `turn/failed` |
| `子代理日誌 "t1/bg-1" 第 N 筆` | N 是子代理自己那份日誌的 `seq`，不是 `t1` 的 |
| `SERVER`、`status=502` | 失敗碼和 HTTP 狀態碼。沒有狀態碼就省略 |
| `request_id=gw-123` | 模型供應商回應標頭裡的請求編號。依序看 `request-id`、`x-request-id`、`x-deepseek-request-id`，取第一個出現的標頭。都沒有，或那個標頭是空的，就省略 |

- 這一行不寫失敗訊息的內容，因為訊息可能帶路徑或使用者的話。內容在會話日誌。
- 回應是 `200`、串流途中才送來錯誤時，失敗碼和狀態碼照錯誤的內容判斷，不會寫 `200`，請求編號也在。

## 端點

| 路徑 | 出廠 | 登入 | 回應 |
| --- | --- | --- | --- |
| `GET /livez` | 開 | 不用 | 一律 `200 ok` |
| `GET /readyz` | 開 | 不用 | 見下表 |
| `GET /metrics` | 關 | `Authorization: Bearer <token>` | Prometheus 文字格式 0.0.4 |

`/readyz` 的回應，由上往下判斷：

| 回應 | 意思 |
| --- | --- |
| `503 closing` | 已經開始關機 |
| `503 storage-full` | 寫資料的地方滿了 |
| `200 ok` | 可以接新請求 |

三個路徑共用的狀態碼：

| 狀態碼 | 意思 |
| --- | --- |
| `401` | `/metrics` 沒帶 token，或 token 不對。登入的 cookie 沒有用 |
| `403` | 來源不受信任：`Host` 不是本機、`--host` 綁的 IP 或 `--trusted-host` 指名的；跨站的請求；`Origin` 和 `Host` 不一致 |
| `404` | 這個端點關著 |
| `405` | 不是 `GET` 或 `HEAD` |

- `serve` 不會主動送資料出去，只等人來抓。
- 出廠只有本機連得到。用了 `--host`，網路上也連得到探針；指標仍然要 token。
- 指標的 token 只能抓指標，不能當登入用。

## 磁碟滿的判斷

| 區 | 查哪些地方 |
| --- | --- |
| `home` | `$NEXUS_AGENT_HOME`、會話日誌的資料夾、工具結果暫存 |
| `thread-roots` | 各對話工作資料夾的上一層 |

- 非 root 使用者可用的區塊是 0，或 inode 用完，就算滿。檔案系統不回報 inode 總數的（btrfs、部分 NFS），只看區塊。
- 最多每 5 秒查一次。1 秒內查不到就沿用上一次的結果，記一行警告，不會因此回 `503`。
- 看不到磁碟配額。
- 不查 `--workspace`。舊對話會寫那裡，滿了只有工具和那一輪會報錯。

## 探針與指標的設定

`ops-endpoints`。啟動時讀一次，改了要重啟。停用這一列等於回到出廠值：探針開、指標關。

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `probes.enabled` | `true` | `false` 時 `/livez` 和 `/readyz` 回 `404` |
| `probes.drainMs` | 500 | 關機前 `/readyz` 回 `503 closing` 的毫秒數，0 到 2000。0 是不等 |
| `metrics.enabled` | `false` | 開 `/metrics` |
| `metrics.tokenFile` | `$NEXUS_AGENT_HOME/metrics-token` | token 檔，要絕對路徑 |

token 檔：

- 沒有就自動建立，檔案 `0600`，新建的資料夾 `0700`。
- 內容是 43 字元加一個換行，不是 JSON。
- 群組或其他人有任何權限，或內容不合格，`serve` 就拒絕啟動，也不會覆寫它。

## 指標

| 指標 | 型別 | 說明 |
| --- | --- | --- |
| `nexus_threads` | gauge | 開著的對話數。`per-thread` 是活著的對話行程數，不含預熱的 |
| `nexus_threads_closing` | gauge | 正在收、還佔著名額的對話數。`per-thread` 一律是 0 |
| `nexus_threads_max` | gauge | 對話數上限。前兩個加起來到這個數，就不收新對話。`per-thread` 沒有這一個，上限見[名額](process-model.md#名額) |
| `nexus_storage_full{area}` | gauge | `area` 是 `home` 或 `thread-roots`，滿了是 1。探針關掉也有 |
| `nexus_http_requests_total{surface,code_class}` | counter | 回完的請求數。`surface` 是 `wire`（`/threads` 底下）、`ops`（上面三個路徑）、`web`（其他）。`code_class` 是 `2xx` 到 `5xx` |
| `nexus_turn_failures_total{code}` | counter | 失敗的回合數，含背景子代理。`code` 同 `[回合]` 那一行，超過 64 種的歸 `OTHER` |
| `nexus_event_loop_delay_seconds{quantile}` | gauge | 上次抓取以來的事件圈延遲，`quantile` 是 `0.5` 和 `0.99` |
| `nexus_event_loop_delay_max_seconds` | gauge | 上次抓取以來的最大延遲 |
| `process_start_time_seconds` | gauge | 行程啟動的 Unix 時間 |
| `nexus_memory_rss_bytes` | gauge | 行程佔用的記憶體 |
| `nexus_memory_heap_used_bytes` | gauge | 行程的 V8 heap 用量 |
| `nexus_cgroup_memory_current_bytes` | gauge | cgroup 的記憶體用量 |
| `nexus_cgroup_memory_max_bytes` | gauge | cgroup 的記憶體上限 |

- `per-thread` 時，事件圈、啟動時間、RSS 和 heap 都是前台一個行程的，不含對話行程。整台的用量看 cgroup 那兩個。
- 讀不到的指標整個不出現，不會回 0。沒有 cgroup 或沒設上限時，對應的那一個不出現。
- counter 在 `serve` 重啟後從 0 開始。`per-thread` 的前台重起時也是。
- `per-thread` 的對話行程突然死掉，或跟前台的連線剛好斷掉時，`nexus_turn_failures_total` 可能少算。
- 標籤不帶對話編號、使用者或路徑。
- 沒有每個請求的延遲分布，也沒有推送。
- 記憶體用量的警告不在指標裡，由 `memory-gauge` 寫進日誌，見 [plugin 清單](../operations.md#plugin-清單)。

## 關機時會拒絕的請求

開始關機後，會開新一輪的命令回錯誤碼 `server_closing`，HTTP 狀態碼仍是 `200`。網頁顯示「伺服器正在重新啟動，這次沒有送出。請稍後再送一次。」，打好的字會留著。

| 命令 | 關機時 |
| --- | --- |
| `run.start`、`subagent.send`、分叉 | 拒絕 |
| `/plan <話>`、`/goal <目標>`、`/goal resume` | 拒絕 |
| `/goal edit` 進行中或已完成的目標、`/goal` 帶附件 | 拒絕 |
| `run.cancel`、`input.respond`、`queue.update` | 照常 |
| `/goal pause`、`/goal clear`、讀取、事件連線、探針 | 照常 |

- 被拒的命令沒有做任何事。重啟後可以帶同一個 `request_id` 重送。已經收過的重送，照樣拿到原本的 `run_id`。
- 上傳過的檔案在重啟後要重新上傳。圖片跟著請求走，重送就好。
- 已經在跑的那一輪，等待時間結束就會中斷，已送出的模型請求不會取消。`per-thread` 換前台時例外，見[前台重起](../internals/process-model.md#前台重起)。
