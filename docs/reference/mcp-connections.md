# MCP 連線查閱表

操作步驟見[處理 MCP 連線問題](../operations/mcp-connections.md)，宿主怎麼連、怎麼重試見[宿主怎麼連 MCP server](../internals/mcp-host.md)。

## 狀態

| 網頁 | `status` | 意思 |
| --- | --- | --- |
| 還沒連線 | `connections` 是空的 | 還沒有人用過或試連過這台，或設了 `failOnStartupError` 的這台第一次就在 5 秒內連線失敗。過了 5 秒還在連的會留著，顯示連線中 |
| 連線中 | `connecting` | 還沒連上過，正在連或等著重試 |
| 已連線 | `connected` | 可以用 |
| 重連中 | `reconnecting` | 斷線後正在重試。工具還在，呼叫時會馬上重連 |
| 連不上 | `gave-up` | 重試次數用完；`reconnect.enabled` 是 `false` 而連不上或斷線；或設了 `failOnStartupError` 而沒連上，又不是上面的還沒連線。`reconnect.enabled` 沒關，而開的時候拿到這台工具的對話還開著時，會[定時再試](mcp-tools.md#放棄之後)，呼叫時也會重連，試的期間都顯示這個，連上才變。後面接的字見[會不會再試](#會不會再試) |
| 沒關乾淨 | `unclosed` | 舊連線 5 秒內沒有收完。重連和啟用會被拒絕 |
| 已停用 | `disabled` | 管理員停用。宿主重啟後失效 |

- 停用和沒關乾淨時，模型看不到這台的工具。`reconnect.enabled` 是 `false` 而連不上時也看不到。其他時候，連上過的都看得到。
- 同一台 server 可以有好幾份連線，例如換過憑證。停用只管當下那幾份，之後用新設定建的連線不受影響。
- 清單上設成 `disabled: true` 的 server 不會出現。

### 會不會再試

只有 `gave-up` 有 `retry`：

| 網頁 | `retry` | 條件 |
| --- | --- | --- |
| 連不上，已停止重試 | `stopped` | `reconnect.enabled` 是 `false`。開新對話或按重連仍會連一次 |
| 連不上，仍在定時重試 | `scheduled` | 有對話握著這份連線，或有人正在等它 |
| 連不上，有人使用時再試 | `on-demand` | 沒有對話握著，也沒有人在等 |
| 連不上 | 沒有 | 宿主沒給，或給了不認得的值 |

### 上次失敗的原因

連線中、重連中、連不上、沒關乾淨時，網頁寫出最後一次失敗的時間和原因。連上就清掉。原因只有固定的幾種，不含錯誤原文；原文在伺服器日誌。

| `failure.code` | 網頁 | 什麼時候 |
| --- | --- | --- |
| `refused` | 連線被拒，服務或代理可能沒有啟動 | 連線被拒 |
| `unreachable` | 建立連線失敗，請檢查主機名稱、網路、TLS 與代理 | 其他建立連線的失敗 |
| `timeout` | 連線逾時，對方沒有在期限內回應 | 建立連線或握手到期限 |
| `auth` | 認證失敗（HTTP 401），請檢查這台的憑證與權限 | HTTP 401、403 |
| `http` | 對方回了錯誤（HTTP 503） | 其他 HTTP 錯誤 |
| `command-not-found` | 啟動不了：指令、工作目錄或直譯器不存在 | 起 stdio 指令時系統回找不到檔案 |
| `spawn-failed` | 指令啟動不了 | 起 stdio 指令的其他失敗，例如沒有執行權限 |
| `closed` | 還沒連好，對方就中斷了 | 連好之前對方就斷了 |
| `protocol` | 對方的回應不能用 | 對方有回，但內容不能用，或回了 MCP 的錯誤 |
| `lost` | 連上之後斷線 | 連上之後斷線或沒有回應 |
| `unclosed` | 舊連線沒有關乾淨 | 舊連線 5 秒內沒有收完 |
| `other` 或不認得的 | 連線失敗，詳細原因在伺服器日誌 | 分不出來 |

- 錯誤回應的本文超過 64 KiB，而且不是 429 或 5xx 時，拿不到狀態碼：算 `http`，不寫數字。沒帶 `WWW-Authenticate` 的 401、403 也是。
- 除了 401、403，錯誤回應的本文是 JSON-RPC 錯誤時也拿不到狀態碼，算 `protocol`；429 例外，照寫狀態碼。
- 原因只在宿主的記憶體裡，宿主重啟就沒了。還沒連線的 server 沒有原因。
- 自動更新不是健康檢查。HTTP server 關了而沒有人呼叫時，宿主還不知道，仍是已連線。

## 端點

只給開發者管理員。全部要帶 `content-type: application/json`。

| 方法與路徑 | 本文 | 作用 |
| --- | --- | --- |
| `HEAD /admin/mcp-servers` | 無 | 這次登入能不能管理，能就回 `204`。不查宿主，也不記稽核 |
| `GET /admin/mcp-servers` | 無 | 照清單順序列出每台的連線，格式是 `{ servers: [{ name, connections }] }` |
| `POST /admin/mcp-servers` | `{ server, action }` | `action` 是 `reconnect`、`disable` 或 `enable`。對這台的每一份連線做，回 `{ name, connections }` |

`connections` 每一項的欄位：

| 欄位 | 說明 |
| --- | --- |
| `label` | 這份連線的名稱 |
| `status` | 上面的狀態 |
| `attempt` | 第幾次重試，`0` 是還在第一次嘗試。只有 `connecting` 和 `reconnecting` 有，其他是 `null` |
| `maxAttempts` | 最多重試幾次 |
| `retry` | [會不會再試](#會不會再試)。只有 `gave-up` 有 |
| `failure` | [最後一次失敗](#上次失敗的原因)：`{ code, httpStatus?, at }`。`at` 是失敗當下的 epoch 毫秒，照宿主的系統時鐘。沒失敗過、已連線、已停用時沒有 |

同一台的幾份照建立順序排。

`GET` 照樣驗登入，但不延長閒置時間：網頁開著時每 5 秒讀一次，算活動的話閒置登出就不會發生。`HEAD` 和 `POST` 照舊算活動。

`POST` 不等連線完成就回應，所以重連和啟用後常看到 `connecting`。放棄之後 stdio 正在再試時按重連，要等那一次結束才重新連，最久 30 秒，這段時間是 `connecting`、`attempt` 是 `0`。

| 狀態碼 | `error` | 意思 |
| --- | --- | --- |
| `400` | `invalid` | 本文不合格式，原因在 `message` |
| `401` | 無 | 沒登入，或這次登入要先改密碼 |
| `403` | `forbidden` | 不是開發者管理員。`Host` 或 `Origin` 不受信任也是 `403`，但沒有 `error` |
| `404` | `server_not_found` | 清單上沒有這台，或這台設成 `disabled: true` |
| `409` | `refused` | 宿主拒絕，原因在 `message`。例如停用中重連，或這台還沒連線 |
| `409` | `unsupported` | macOS 原生的開發路徑（不經監督行程） |
| `415` | 無 | 沒有帶 `content-type: application/json` |
| `503` | `unavailable` | 動作前的稽核寫不進去，或連不上宿主，原因在 `message` |

## 稽核

`POST` 每次都記。`GET` 對每台各記一次，同一次登入讀同一台，10 分鐘內只記第一次。每次記兩筆，動作前是 `mcp_control`，做完是 `mcp_control_result`。`connections` 只記 `label`、`status`、`attempt`、`maxAttempts`，不記原因。欄位見[稽核事件](accounts.md#稽核事件)。
