# 會話日誌查閱表

操作步驟見[保管會話日誌](../operations/session-log.md)。寫入與復原的做法見[會話日誌怎麼運作](../internals/session-log.md)。每種事件的欄位見[持久化型別目錄](persistence-catalog.md)。

## 檔案位置

沒有設 `NEXUS_AGENT_HOME` 時，harness home 是 `~/.nexus-agent`。serve 與 CLI 自己建的目錄是 `0700`、檔案是 `0600`，已經存在的目錄不改權限。

| 位置 | 內容 |
| --- | --- |
| `sessions/` | 會話日誌。`--session-log <目錄>` 可以換位置 |
| `sessions-deleted/` | 刪掉的對話。可以用 `thread-deletion-store` 的 `path` 換位置 |
| `thread-roots/thread-<雜湊>/` | `serve` 有給 `--workspace` 時，每條對話自己的檔案。刪除對話不會搬走它 |
| `thread-deletions.json` | 刪掉了哪些對話 |
| `thread-deletions.log.jsonl` | 每次刪除與復原的紀錄 |
| `tool-results/` | 太長的工具結果全文 |
| `attachments/v1/file-objects/<前兩碼>/<sha256>` | 上傳的檔案與圖，檔案是唯讀的 `0400` |
| `attachments/v1/files/<前兩碼>/<sha256>/<檔名>` | 同一個檔的別名，給模型用檔名讀 |
| `cache/attachments/request-images/` | 送給模型的圖。可以刪 |
| `config-hash-key.json` | 設定雜湊的金鑰 |
| `serve.lock` | 同一個 home 只能起一台 serve |

harness home 與會話日誌的目錄都不能在 `--workspace` 底下，否則啟動失敗。會話日誌的檢查只比路徑文字，不解開符號連結。

### 一份會話的檔案

| 檔案 | 內容 |
| --- | --- |
| `<會話>/session.v<格式版本>.jsonl` | 第一行是 header，之後一行一筆事件。現在的格式版本是 58 |
| `<會話>/session.lock` | 寫租約，同一時間只有一個行程能寫 |
| `<會話>.header.json` | 給舊版看的標記，讓舊版拒絕打開 |

- CLI 每次啟動建一個以時間開頭的目錄，會話放在裡面。
- `serve` 照執行目錄分資料夾，名稱以 `--` 開頭，每條對話一個會話目錄，子代理各自一個。
- 目錄名裡的特殊字元寫成 `~` 加四位十六進位。太長的名字會截短，後面加一段摘要。空的 id 是 `~`。
- 比現在新的格式拒讀，也不會改讀同一個目錄裡較舊的檔。舊版程式打不開被新版寫過的對話。
- v0.5.19 以前的格式（`<會話>.header.json` 與 `<會話>.jsonl` 兩個檔）不再讀。
- 同一個編號的新格式檔與舊兩檔同時存在時，算讀不懂：列表兩份都不列，打開會失敗。

## 設定

`session-checkpoint-policy` 改了對新對話生效，其他的要重啟。

| 列 | 欄位 | 出廠值 | 說明 |
| --- | --- | --- | --- |
| `session-persistence` | `windowMs` | 10 | 隔多久寫一批，毫秒。組合模式由組合行程寫，固定是 10 |
| `session-checkpoint-policy` | 無 | 開 | 叫模型與動工具之前，先把日誌寫進磁碟 |
| `thread-deletion-store` | `path` | `sessions-deleted/` | 存放區，要寫絕對路徑 |
| `thread-deletion-store` | `graceDays` | 30 | 幾天內可以復原，1 到 3650 |

`session-persistence` 設成 `disabled: true` 時，對話不寫到磁碟。這時給 `--resume` 或 `--session-log` 會啟動失敗，`serve` 給 `--sandbox` 也會啟動失敗，`GET /threads` 與刪除回 `not_supported`。

有給 `--workspace` 的 `serve`，這時每條對話的可寫根只在記憶體裡，模型寫的檔案重啟就沒了。`--workspace` 掛成唯讀的 `/shared`。`present`、`@` 列檔、改動摘要與 `/permission` 的檔案政策不適用。

一次讀進記憶體的日誌總量由 `thread-capacity` 決定，見[會話日誌額度](capacity.md#會話日誌額度)。

## header 的欄位

| 內容 | 說明 |
| --- | --- |
| 程式版本 | commit，以及有沒有未提交的改動。拿不到是 `null` |
| 插件清單 | 每一列的 `name`、`id` 與是否停用。不含設定內容 |
| 設定雜湊 | 整份設定的雜湊。只能跟同一個 home 寫的日誌比，看不出設定的值 |
| 模型 | 主對話用的模型 `id`。只有 `--live` 才有 |
| 執行目錄、工作區 | 接續時拿來比對，見下一節。`serve` 新對話的工作區記的是它自己的根 |
| `eventsBeforeV58` | 開頭有幾筆是格式 58 以前的版本寫的。沒有就是 0 |

- 接續時不改這些欄位，一直是最初那一次的值。只有 `eventsBeforeV58` 在舊檔換成新格式時寫上。
- 刪掉 `config-hash-key.json` 再重啟，之後的雜湊就換一套，跟以前的比不起來。
- `eval:sessions scan` 印「—」是沒有記，印「取不到」是記的時候拿不到。

## 接續對話的條件

| 條件 | 對不上時 |
| --- | --- |
| 執行目錄相同 | 拒絕。日誌沒有記也拒絕 |
| CLI：工作區相同 | 拒絕，訊息會寫該用哪一個。日誌沒有記就放行 |
| `serve`，有給 `--workspace`：日誌記的根是這個 `--workspace`，或在這個 harness home 的 `thread-roots/` 底下。日誌沒有記就放行 | 拒絕，回應只有 `thread_root_mismatch`。兩個根寫在伺服器日誌 |
| 日誌記著沙箱模式時，這次有給 `--workspace` | 拒絕 |
| 沒有別的行程正在寫 | 拒絕 |

| 會回來 | 不會回來 |
| --- | --- |
| 對話內容、沙箱模式、核准政策、計劃模式、目標、太長的工具結果 | 沒有給 `--workspace` 時模型寫的檔案、停在核准還沒答的卡 |

太長的工具結果只在日誌目錄沒換過時讀得回來。換過 `--session-log` 之後，讀它會得到 `FS_NOT_FOUND`。

目標回來後是停著的，要打 `/goal resume`。

`serve` 的新對話各有自己的根（`thread-roots/thread-<雜湊>`），日誌記的是它。換了 `--workspace` 再打開，這種對話照樣接上，`/shared` 變成這一次的工作區。會被拒絕的是換過 harness home 的對話，以及以 `--workspace` 本身當根的舊對話。沒給 `--workspace` 的 `serve` 不比對工作區。

網頁一次顯示最後 50 則，按**載入更早的對話**往前翻。資料很大時，一頁會少於 50 則。

## 打開對話的錯誤碼

| 錯誤碼 | 意思 |
| --- | --- |
| `thread_writer_held` | 另一個行程正開著這條對話。它關掉之後再試 |
| `thread_root_mismatch` | 對話屬於另一個 harness home，或它以另一個 `--workspace` 本身當根（舊對話）。要用原本的那個打開，重試沒有用 |
| `thread_history_too_deep` | 日誌裡有一筆資料超過 600 層巢狀，訊息會寫第幾筆。重試沒有用 |
| `thread_log_too_large` | 日誌比額度大 |
| `thread_log_busy` | 額度被別的對話占滿，稍後再試 |
| `thread_at_capacity` | 開著的對話太多 |
| `thread_deleted` | 對話正在刪除，或已經刪除 |
| `thread_is_subagent` | 這是子代理的會話，不能當對話打開 |
| `unknown_error` | 其他原因，寫在伺服器日誌 |

`unknown_error` 的訊息只說是哪件事失敗，不帶原因，因為原因可能有主機路徑。伺服器日誌裡是一行 `warn`，打開對話失敗的開頭是 `[thread] "<對話編號>" 建不起來：`。其他動作的開頭是 `[上傳]`、`[讀圖]`、`[附件]`、`[技能]`、`[回饋]`、`[子代理]`、`[thread]`、`[列表]`、`[搜尋]`、`[軌跡]`、`[檔案]`、`[會話]` 或 `[已刪除存放區]`。只有「評分紀錄壞了：…」會直接回給網頁。

模型回的工具參數超過 600 層時，那一輪以 `NESTING_TOO_DEEP` 失敗，不會重試。

## 刪除與復原的錯誤碼

| 錯誤碼 | 意思 |
| --- | --- |
| `thread_not_found` | 沒有這條對話 |
| `thread_busy` | 正在做另一件刪除或復原 |
| `thread_deleted` | 已經刪除 |
| `thread_not_deleted` | 要復原的對話不在已刪除清單 |
| `restore_expired` | 超過可以復原的天數 |
| `restore_conflict` | 原處已經有同名的對話 |
| `not_supported` | 對話沒有寫到磁碟 |
| `unknown_error` | 其他原因，包括還有話排在後面 |

`thread-deletions.json`：

| 欄位 | 說明 |
| --- | --- |
| `version` | 1 |
| `intent` | 做到一半的那一件，沒有是 `null` |
| `deleted` | 已刪除的對話。有專案格名、對話編號、標題、時間、誰刪的，以及搬了哪些檔（`items`） |

- 這個檔壞掉時，serve 起不來，也不會覆寫它。
- `thread-deletions.log.jsonl` 每次刪除或復原一行。標題只有刪除那一行才有，而且要當時讀得到。
- 刪除會搬走主對話與它的子代理。分叉出去的對話、附件與工具結果不搬。

## `serve` 的退出碼

| 情形 | `per-thread`（Linux 出廠） |
| --- | --- |
| Ctrl-C | `0` |
| `SIGTERM` | `0` |
| 收尾失敗 | `0`，看伺服器日誌與 `supervisor-audit.jsonl` |
| 沒有處理的例外 | 不結束。只有那條對話中斷，或前台 1 秒後重起 |
| 起不來 | `1` 啟動前就停下（例如行程模型寫錯），`3` 版本對不上，`4` 宿主起不來，`5` 宿主設定壞了，`6` 前台起不來 |

每個 Node 行程收尾最多 5 秒，`per-thread` 整台最久 41 秒。沒有處理的例外最多再等 2 秒收尾。

| 標準錯誤的訊息 | 意思 |
| --- | --- |
| `serve 收尾逾時（5000 毫秒）：還有沒排空的…` | 時間到了還沒寫完。同一行也以 `warn` 記進伺服器日誌；日誌門檻調到 `error` 時只剩標準錯誤這一行 |
| `停機中又收到停止訊號，所有對話行程與宿主當場 SIGKILL` | 停止途中又收到訊號 |
| `nexus-agent serve: fatal load failure: …` | 沒有處理的 rejection |
| `nexus-agent serve: fatal uncaught exception: …` | 沒有接住的例外 |

## 附件端點

| 方法與路徑 | 說明 |
| --- | --- |
| `POST /threads/<id>/uploads?name=<檔名>` | 上傳一個檔，`content-type` 要是 `application/octet-stream`，否則 `415`。回一張收據 |
| `GET /threads/<id>/attachments/<附件編號>` | 讀一張圖，回 `{ attachment, data }`，`data` 是 base64。附件編號是 `sha256:<雜湊>`，整段要 URL 編碼。要帶 `content-type: application/json` |

- 收據只能在上傳它的那條對話用一次。對話從記憶體撤掉或 serve 重啟後失效。那句話被拒絕時，收據可以再用。
- 讀圖時，對話沒有引用過、不是圖、編號錯誤或對話沒有載入，都回 `attachment_not_found`。引用過但檔案不在，回 `unknown_error`。
- `run.start` 與 `slash.run` 的 `attachments` 收收據或內嵌的 base64 圖。有一張圖不合格，整句都不收，回 `invalid_argument`。
- 收附件的命令是 `/plan`、`/goal <目標>` 與 `/goal edit <目標>`。`/goal` 出廠停用。其他命令帶附件會回 `error`，收據不會用掉。

圖與檔案的大小上限見[附件與圖片](limits.md#附件與圖片)。

### 模型看到的替代文字

| 文字 | 意思 |
| --- | --- |
| `is no longer available in attachment storage` | 圖不在，或內容壞了 |
| 說圖還在，但轉不出能送的格式 | 請使用者改用 PNG 或 JPEG |
| `[image omitted to fit request image limits; …]` | 圖太多，舊的先省略 |

`ATTACHMENT_CORRUPT` 是存下來的檔跟紀錄對不上，包括內容的雜湊、大小、圖片格式與寬高。

## 讀回被摘掉的對話

對話太長時會摘要，原文仍在會話日誌。`summarization` 關掉時沒有這兩個工具。

| 工具 | 說明 |
| --- | --- |
| `history_read` | 照摘要 `<index>` 的序號讀一段，每頁最多 16,000 字元 |
| `history_search` | 在被摘掉的段落找字，不分大小寫。預設 20 筆，最多 100 筆 |

工具結果當時已經外溢的話，讀回來的也是預覽。

## 各注入源的用量

工作區的指示檔、技能目錄與 system prompt 也會放進送給模型的請求。`context/measure` 事件的 `sources` 記著每個來源佔幾個 UTF-8 位元組：

```json
"sources": [
  { "id": "agent-instructions", "bytes": 13107, "limit": 13107, "deferredBytes": 35574 },
  { "id": "sandbox:policy", "bytes": 512 },
  { "id": "skill-catalog", "bytes": 1893, "limit": 6553 }
]
```

| 欄位 | 說明 |
| --- | --- |
| `id` | 下表的 `id`，或 system prompt 中段的段名，例如 `sandbox:policy`、`nexus:approval-policy`、`file-reference` |
| `bytes` | 這次請求裡佔的大小 |
| `limit` | 這次請求的上限。下表沒有的來源，以及「每台」那一類，沒有這一格 |
| `deferredBytes` | 放不下、沒有放進請求的大小。沒有延後就沒有這一格 |

- 照 `id` 排序，沒有出現的來源不列。
- `mcp:servers` 是所有 server 合起來的大小。
- 這一格只寫進日誌，不送到網頁。叫模型失敗的那一次沒有紀錄。

預算表：

<!-- injection-source-budgets:start -->

| `id` | 來源 | 類別 | 絕對上限（位元組） | 佔窗口比例 |
| --- | --- | --- | --- | --- |
| `agent-instructions` | 工作區的指示檔（`AGENTS.md` 等） | 可延後 | 65,536 | 10% |
| `skill-catalog` | 技能目錄 | 可延後 | 32,768 | 5% |
| `skill-invocation` | `/名字` 叫用的技能正文 | 可延後 | 65,536 | 10% |
| `memory` | 記憶檔 | 可延後 | 32,768 | 5% |
| `system-prompt-prefix` | system prompt 頭段 | 必帶 | 16,384 | — |
| `system-prompt-suffix` | system prompt 尾段 | 必帶 | 16,384 | — |
| `plan:policy` | 計劃模式指引 | 必帶 | 16,384 | — |
| `mcp:servers` | MCP server 的指示 | 每台 | 32,768 | — |

<!-- injection-source-budgets:end -->

| 類別 | 上限怎麼算 | 超過時 |
| --- | --- | --- |
| 可延後 | `min(絕對上限, floor(模型窗口 × 4 × 比例))`，一個 token 估 4 個位元組。不知道窗口時用絕對上限 | 放不下的換成一行英文，寫明多大、上限多少、用什麼工具讀 |
| 必帶 | 絕對上限 | system prompt 超過時 serve 起不來。計劃模式的 `guidance` 超過時，只有 `plan-mode` 那一列不掛，印警告 |
| 每台 | 每台 MCP server 各一個絕對上限 | 那一台算連線失敗 |

- 各來源的上限不共用。總量由摘要的門檻管。
- 必帶的 system prompt 在組裝對話時量一次，之後換模型不再檢查。
- 技能目錄的每條描述最多 1,024 個字元，跟這張表無關。
- 窗口是這條對話下一步要用的模型。窗口 32,768 時，10% 是 13,107，5% 是 6,553。出廠預設的 live 模型是絕對上限生效。
- `agent-instructions` 與 `skill-invocation` 那兩列可以改 `maxBytes` 與 `contextFraction`（大於 0、不超過 1），對新對話生效。MCP 的上限在每台那一列的 `maxInstructionBytes`。其他的不能改。
- 出廠清單沒有 `memory`，要另外掛 `@nexus/plugin-memory`。
- 技能目錄與記憶檔各有一段固定的說明文字不會縮，所以窗口很小時，`bytes` 可能大於 `limit`。
- `deferredBytes` 一直出現在同一個來源時，縮短那份檔，或調高上限。模型不一定會去讀被延後的內容。

### 可延後的來源怎麼省略

| 來源 | 做法 |
| --- | --- |
| `agent-instructions` | 越具體的越先放。放不下的裡面，最具體的那一份留開頭，至少 256 位元組，其他的整份不放。最前面有一行說明，開頭是 `Workspace instruction budget` |
| `skill-catalog` | 從清單尾端往前留，放不下的條目不列。最後一行寫還有幾個技能沒有列 |
| `skill-invocation` | 整份不放，換成 `Skill "report" is 91200 bytes, over the 65536-byte budget: read … with read_file and follow it.` |
| `memory` | 照登記順序放，放不下的那一份換成 `(Not loaded: 48210 bytes, memory section budget 6553 bytes. Read it with read_file when you need it.)` |

- 預算小到連開頭都留不下時，指示檔整份不放，只留那行說明。說明本身超過上限時也會截斷。
- 指示檔的順序是 `AGENTS.md`、`CLAUDE.md`、`AGENTS.local.md`、`CLAUDE.local.md`，後面的比較具體。內容相同的只放一次。
- 單一指示檔超過 1,048,576 位元組時不讀，而且沒有任何說明。上限是 `maxSourceBytes`。
