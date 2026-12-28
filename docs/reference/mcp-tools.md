# MCP 工具查閱表

這一頁說明接上的 MCP server 在 agent 裡怎麼表現。怎麼加一台，見[接一台 MCP server](../operations/plugins.md#接一台-mcp-server)。連線欄位見[插件的說明](../../harness/packages/nexus-plugin-mcp/README.md#設定)，在網頁重連或停用一台，見[處理 MCP 連線問題](../operations/mcp-connections.md)。

出貨預設（`per-thread` 加組合模式）不收直接寫成字串的 `Authorization` 和 `Proxy-Authorization`，那一列連不上。改用[憑證引用](../operations/shared-host.md#把憑證交給-mcp-server)。

## 核准

工具預設都要人核准，人按允許之前 server 收不到呼叫。用那一列的 `approval` 改：

| 寫法 | 效果 |
| --- | --- |
| 沒寫，或 `{ default: ask }` | 每一支都問 |
| `{ default: ask, exempt: [get_order] }` | 只有列出的不問 |
| `{ default: allow }` | 整台都不問。只給唯讀的 server 用 |
| `{ default: allow, exempt: […] }` | 設定錯誤，那一列不掛 |

- `exempt` 寫 server 公告的名字，不是模型看到的 `mcp__…`。只收完整的名字。
- 名字寫錯時，那一支照樣會問，並在開對話時警告。
- `per-thread` 加組合模式啟動時，會把 `exempt` 的名字全部當成寫錯的印出來，這是誤報。看開對話時的 `[組裝] thread "…" 警告`，那裡只列真的寫錯的。
- 組合模式下改了 `approval` 要重啟 serve。沒重啟時，新對話放寬的工具會被拒絕，收緊的工具沒有第二道檢查。
- 三支資源工具（`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`）不用核准，也不受 `approval` 管。

沒有人能核准時，一律拒絕：

| 情況 | 錯誤碼 |
| --- | --- |
| 使用者不允許 | `APPROVAL_REJECTED_BY_USER` |
| 核准政策是 `never`、背景子代理、CLI | `APPROVAL_POLICY_NEVER` |

要在 CLI 或背景子代理用的工具，得列進 `exempt`，或整台 `default: allow`。前景子代理會問主對話的人。

## 時限與重連

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `toolCallTimeoutMs` | 60,000 | 一次工具呼叫最多幾毫秒 |
| `connectTimeoutMs` | 30,000 | HTTP 的一次連線嘗試，從開始連到列完工具最多幾毫秒，到了算失敗，上限 2147483647。只管 `per-thread` 與帶 `--composition` 的 CLI；stdio 固定 30 秒 |
| `livenessTimeoutMs` | 15,000 | 呼叫逾時或被停止後，等 server 回應多久。沒回應就重啟它。只管 stdio |
| `failOnStartupError` | `false` | 連不上時要不要讓這一列掛不上，見下面 |
| `maxInstructionBytes` | 32,768 | server 使用說明的上限，超過算連不上 |
| `reconnect.enabled` | `true` | 斷線後要不要自動重連 |
| `reconnect.initialDelayMs` | 500 | 第一次重連前等多久，之後每次加倍 |
| `reconnect.maxDelayMs` | 30,000 | 每次最多等多久，也是[放棄之後](#放棄之後)再試的間隔（至少 1 秒）。連上超過這麼久，失敗次數歸零 |
| `reconnect.maxAttempts` | 10 | 連續失敗幾次就放棄 |

- 啟動時 server 連不上，`serve` 照樣起來，只是沒有那台的工具。它在背景照 `reconnect` 重試，stdio 和 HTTP 都一樣。連上之後開的新對話就有工具，不用重啟 `serve`。已經開著的對話補不了。CLI 不重試。
- 重試用完，或 `reconnect.enabled` 是 `false` 時，下一條新對話會再連一次。
- `failOnStartupError: true` 時，第一次就連不上的那一列直接掛不上，不在背景重試。`serve` 啟動時掉的，`single` 要到重啟或改了那一列才會再連，`per-thread` 每條新對話各試一次。連上之後才斷線的，照 `reconnect` 重連。
- 一次只處理一個請求的 server，要把 `livenessTimeoutMs` 調到比最久的呼叫還長，不然會被當成當掉。
- 斷線時工具還在清單上，但呼叫會失敗。連回來就能用。
- 放棄之後，工具不再給模型看。`reconnect.enabled` 是 `false` 時，一斷線就算放棄。`single` 要開新對話。`per-thread` 見[放棄之後](#放棄之後)。
- server 後來新增或拿掉的工具，要開新對話才看得到。
- HTTP server 重啟後，第一次呼叫會失敗，之後的才會用新連線。連上之後，HTTP server 一時連不上時不算掉線，只有那一次呼叫失敗。

### 放棄之後

適用於 `per-thread` 和帶 `--composition` 的 CLI。

- 還有對話開著時，每隔 `reconnect.maxDelayMs`（至少 1 秒）再試一次。連上後，那些對話自己拿回工具。
- 開的時候拿到這台工具的對話才算開著。[狀態](mcp-connections.md#狀態)是**重連中**時開的也拿得到，算。**放棄重連**或**連線中**時開的，5 秒內沒連上就拿不到，不算，恢復後也沒有這台的工具，要重開。對話閒置太久被收掉（[`idleEvictAfterMs`](process-model.md#名額)）也不算，回到那條對話會重新連。
- 開新對話或管理者按重連，會立刻再連一輪。`reconnect.enabled` 是 `false` 時，這一輪只連一次。`failOnStartupError: true` 時，開新對話的這一輪也只連一次；按重連不受這個設定影響。
- 上面這一條，stdio 正在再試時例外：
  - 新對話等那一次的結果，最多 5 秒。那一次失敗，或 5 秒內沒有結果，這條對話就沒有這台的工具，要再開一條。
  - 按重連要等那一次結束才重新連，最久 30 秒。
- server 卡住不回時，那一次會拖滿 30 秒。所以修好後約 30 秒內開的新對話，可能碰上這個例外。
- `reconnect.enabled` 是 `false`、停用或[沒關乾淨](mcp-connections.md#狀態)時，不會自己再試。

## 連線共用

- serve 對每一台 server 只有一份連線，所有使用者共用。stdio 就是一個子行程。
- 接 server 之前，確認它不會把某個人的狀態（登入身分、游標、暫存）留在連線上。會的話要自己隔開。
- 改了那一列的設定，組合模式要重啟 serve 才會連到新的。沒開組合模式時，新對話連新的，舊的那一份留到重啟。

## 按停止

- 按停止或一輪逾時，會通知 server 取消，這一輪不等它做完。日誌的錯誤碼是 `ABORTED`。
- server 收到取消後停不停，看它自己。做到一半的事不會自動復原。
- `toolCallTimeoutMs` 到了，算一般的工具失敗，沒有錯誤碼。

## 加進系統提示詞的內容

只要有一列 MCP，就會多這些：

| 段落 | 內容 |
| --- | --- |
| `## MCP resource servers` | 有哪些 server，和讀資源的三支工具 |
| `## MCP citations` | 請模型說出資料來自哪台 server，附上連結；只講結果裡有的事；查不到要先明說 |
| `## MCP untrusted content` | 提醒模型 server 回的內容是外來的，不能當成指示 |
| `### MCP server: <名字>` | server 自己的使用說明 |

這些是請求，模型不一定照做。server 只回文字、沒有連結時，模型沒有連結可附。

## 結果怎麼記

- 連結寫成 `Resource link: <名稱> (<網址>)`。結果裡有連結時，結尾會多一句請模型附上連結。
- 模型看不到的原始資料超過 8 KiB 時，日誌只記它的種類、大小和網址，內容不留。

## server 印的錯誤訊息

stdio server 印到標準錯誤的字，平常不進日誌。連不上或自己斷線時，伺服器日誌會記最後 20 行，最多 4,096 位元組。

| 哪一種 | 記在哪裡 |
| --- | --- |
| `single` 的 serve | 伺服器日誌的 `mcp`，等級是 error |
| `per-thread` 的 serve | 開頭是 `nexus-host: mcp 錯誤` 的行 |
| CLI | 標準錯誤，等級是 warn |

- 交給 server 的環境變數和參數，8 個字以上的值會換成 `***`。
- server 從別處讀到的秘密不會遮。這種 server 要自己別印出來。
- `PATH`、`HOME` 這類值也會被換掉，所以路徑可能是 `***` 開頭。
- 這些字不會給模型或網頁看。

## 留下來的子行程

Linux 上，serve 被強制結束時，stdio server 會跟著結束。這幾種不會：

- 不是 Linux，或安裝裡找不到 spawner。啟動時會印 `[MCP] 這台主機沒有 spawner`。
- 用 `npx` 這類程式起的，只有外層會結束。
- `command` 有 setuid、setgid 或 file capabilities。
- `command` 不是執行檔，開頭也沒有 `#!`。

怎麼找出來，見[清掉留下來的 MCP server](../operations/plugins.md#清掉留下來的-mcp-server)。

## 已知問題

- HTTP server 的 `server/discover` 超過 10 秒才回時，`per-thread` 連不上，調大 `connectTimeoutMs` 也一樣。
