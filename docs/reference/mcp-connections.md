# MCP 連線查閱表

操作步驟見[處理 MCP 連線問題](../operations/mcp-connections.md)，宿主怎麼連、怎麼重試見[宿主怎麼連 MCP server](../internals/mcp-host.md)。

## 狀態

| 網頁 | `status` | 意思 |
| --- | --- | --- |
| 還沒連線 | `connections` 是空的 | 還沒有人用過或試連過這台，或設了 `failOnStartupError` 的這台第一次就在 5 秒內連線失敗。過了 5 秒還在連的會留著，顯示連線中 |
| 連線中 | `connecting` | 還沒連上過，正在連或等著重試 |
| 已連線 | `connected` | 可以用 |
| 重連中 | `reconnecting` | 斷線後正在重試。工具還在，呼叫時會馬上重連 |
| 放棄重連 | `gave-up` | 重試次數用完；`reconnect.enabled` 是 `false` 而連不上或斷線；或設了 `failOnStartupError` 而沒連上，又不是上面的還沒連線。`reconnect.enabled` 沒關，而開的時候拿到這台工具的對話還開著時，會[定時再試](mcp-tools.md#放棄之後)，呼叫時也會重連，試的期間都顯示這個，連上才變 |
| 沒關乾淨 | `unclosed` | 舊連線 5 秒內沒有收完。重連和啟用會被拒絕 |
| 已停用 | `disabled` | 管理員停用。宿主重啟後失效 |

- 停用和沒關乾淨時，模型看不到這台的工具。`reconnect.enabled` 是 `false` 而放棄重連時也看不到。其他時候，連上過的都看得到。
- 同一台 server 可以有好幾份連線，例如換過憑證。停用只管當下那幾份，之後用新設定建的連線不受影響。
- 清單上設成 `disabled: true` 的 server 不會出現。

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

`POST` 不等連線完成就回應，所以重連和啟用後常看到 `connecting`。放棄之後 stdio 正在再試時按重連，要等那一次結束才重新連，最久 30 秒，這段時間是 `connecting`、`attempt` 是 `0`。

| 狀態碼 | `error` | 意思 |
| --- | --- | --- |
| `400` | `invalid` | 本文不合格式，原因在 `message` |
| `401` | 無 | 沒登入，或這次登入要先改密碼 |
| `403` | `forbidden` | 不是開發者管理員。`Host` 或 `Origin` 不受信任也是 `403`，但沒有 `error` |
| `404` | `server_not_found` | 清單上沒有這台，或這台設成 `disabled: true` |
| `409` | `refused` | 宿主拒絕，原因在 `message`。例如停用中重連，或這台還沒連線 |
| `409` | `unsupported` | 行程模型是 `single` |
| `415` | 無 | 沒有帶 `content-type: application/json` |
| `503` | `unavailable` | 動作前的稽核寫不進去，或連不上宿主，原因在 `message` |

## 稽核

`GET` 對每台各記一次，`POST` 記一次。每次記兩筆，動作前是 `mcp_control`，做完是 `mcp_control_result`。欄位見[稽核事件](accounts.md#稽核事件)。
