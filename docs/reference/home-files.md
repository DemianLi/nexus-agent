# 資料目錄查閱表

資料目錄（home）是 `NEXUS_AGENT_HOME`，沒設就是 `~/.nexus-agent`。照 [systemd](../operations/systemd.md) 或 [Docker](../operations/docker.md) 的步驟安裝的是 `/var/lib/nexus-agent`。

備份和還原的步驟見[備份與還原](../operations/backup.md)，修檔的步驟見[修好壞掉的狀態檔](../operations/upgrade.md#修好壞掉的狀態檔)。備份時整個目錄一起打包，不要挑檔。

## 要保護的檔

這幾份有秘密，權限要是 `0600`。別人讀得到時會怎樣，見[檔案壞了會怎樣](#檔案壞了會怎樣)。備份檔也要用一樣的權限保管。

| 檔 | 內容 |
| --- | --- |
| `.credentials.yaml` | API key 和 MCP 憑證，見[受管憑證檔](credentials.md#受管憑證檔) |
| `.env` | 代理設定等環境變數，可能有 key |
| `accounts.json` | 帳號、角色、密碼雜湊和鎖定狀態，見[帳號查閱表](accounts.md#檔案) |
| `browser-session.json` | 登入 cookie 的簽章密鑰 |
| `config-hash-key.json` | 會話日誌裡設定雜湊的密鑰 |
| `metrics-token` | 抓指標用的 token。打開指標才有 |
| `embed-credential-<id>` | 嵌入方 `<id>` 的服務憑證。設定了嵌入方才有 |

## 對話與紀錄

| 檔或目錄 | 內容 |
| --- | --- |
| `sessions/` | 會話日誌，每條對話一份，見[檔案位置](session-log.md#檔案位置) |
| `attachments/` | 上傳的檔案和圖。會話日誌只記它的編號 |
| `tool-results/` | 太長的工具結果原文，預設留 30 天 |
| `thread-roots/` | 每條對話自己的可寫目錄。不會自動清 |
| `thread-organization.json` | 側欄的釘選和封存 |
| `sessions-deleted/` | 刪掉的對話，見[復原刪掉的對話](../operations/session-log.md#復原刪掉的對話) |
| `thread-deletions.json` | 已刪除對話的索引。跟 `sessions-deleted/` 是一對，不要只還原其中一個 |
| `thread-deletions.log.jsonl` | 刪除和復原的紀錄，只增不改 |
| `plugin-journal.jsonl` | 插件清單的變更紀錄。`plugin-journal.jsonl.lock` 是它的鎖檔 |
| `turn-topics.json` | 每輪標籤的主題清單，含停用與併入。管理員改過才有 |
| `label-backfill/` | 補標籤的工作（`job.json`、`<id>.done.jsonl`）和命令列的收件匣。用過或打開每輪標籤才有 |
| `embed-identities.json` | 嵌入方的帳號對應表。由管理者自己寫，serve 不會建 |
| `account-audit.jsonl` | 登入、帳號管理、MCP 連線管理、每輪標籤、管理員讀別人的對話和下載會話日誌的稽核紀錄，只增不改。有檢索用的關鍵字 |
| `embed-audit.jsonl` | 嵌入登入的稽核紀錄，只增不改。設定了嵌入方才有 |
| `supervisor-audit.jsonl` | 行程結束、呼叫被拒的稽核紀錄。`per-thread` 才有。不會自動清，要清就先停 serve 再移走 |

## 不用在意的檔

serve 自己產生，還原時有沒有都可以。不要手動改。

| 檔或目錄 | 內容 |
| --- | --- |
| `plugin-snapshot.json` | 已儲存和執行中的插件清單對照。啟動時重寫 |
| `host-plugins.json` | 宿主行程的插件清單。`per-thread` 每次啟動重寫 |
| `composition-tree.json` | 組合行程要讀的服務清單。每次啟動重寫 |
| `mcp-approval-<雜湊>.json` | MCP 工具的核准設定，和標了可以重做的工具。設定一變就多一個檔，舊的不會自動清 |
| `turn-stats.sqlite` | 統計用的表，從會話日誌整理出來，另有 `-wal`、`-shm` 兩個附屬檔。**裡面有提問與回答的原文**，權限是 `0600`。serve 停著時可以刪，下次啟動會重建 |
| `run/` | 行程之間的 socket 和暫存。serve 停著時可以刪 |
| `cache/` | 縮圖等快取。serve 停著時可以刪 |
| `serve.lock` | 確保一個資料目錄只有一台 serve |

## 不在資料目錄裡的檔

改過這些設定的，檔案在你設定的位置，備份時要另外打包。

| 設定 | 移走的是 |
| --- | --- |
| serve 的 `--session-log <目錄>` | `sessions/` |
| `thread-deletion-store` 的 `path` | `sessions-deleted/` |
| `tool-result-stash` 的 `root` | `tool-results/` |
| `ops-endpoints` 的 `metrics.tokenFile` | `metrics-token` |
| `embed-login` 每個嵌入方的 `credentialFile` | `embed-credential-<id>` |

工作區（`--workspace`）和 patch 檔本來就不在資料目錄，也要自己備份。

## 檔案壞了會怎樣

「壞了」是內容認不得，或別人讀得到（權限不是 `0600`）。「起不來」是 serve 拒絕啟動，訊息會指名檔案。serve 啟動時不會改壞掉的檔。

| 檔 | 啟動時壞了 | 執行中壞了 | 刪掉的後果 |
| --- | --- | --- | --- |
| `.credentials.yaml` | 帶 `--live` 起不來。沒帶的照常起來，只有用到憑證的 MCP 連不上 | 沿用上一份，日誌警告一次 | 要重填 key |
| `plugin-journal.jsonl` | 起不來，訊息指名第幾行。最後一行沒寫完的會略過。權限只擋別人改得動，不擋別人讀得到 | 新對話開不起來，開著的不受影響 | 插件設定全部回到預設，變更紀錄也沒了 |
| `browser-session.json` | 起不來 | 沒有影響，啟動時才讀 | 換一把新密鑰，所有登入一起失效 |
| `accounts.json` | 起不來，訊息指名第幾筆 | 那一次登入或改帳號失敗 | **所有帳號都沒了**，要重建第一個 |
| `account-audit.jsonl` | 權限不對或打不開時起不來。內容不檢查 | 寫不進去時登入回 `500`，管理員看不到別人的對話 | 稽核紀錄沒了，不要刪 |
| `thread-organization.json` | 起不來 | 沿用記憶體裡的那一份，下次改釘選或封存時整份重寫 | 釘選和封存全部清空 |
| `thread-deletions.json` | 起不來 | 刪除、復原和已刪除清單失敗 | 已刪除的對話還在 `sessions-deleted/`，但網頁上看不到，要自己搬回 |
| `metrics-token` | 起不來 | 沒有影響，啟動時才讀 | 監控那一邊要換新的 token |
| `embed-credential-<id>` | 起不來 | 沒有影響，啟動時才讀 | 嵌入方要換新的憑證 |
| `embed-identities.json` | 起不來，不存在也一樣 | 嵌入登入一律拒絕，開著的嵌入對話會斷線。修好自動恢復 | 起不來，要重寫一份 |
| `embed-audit.jsonl` | 權限不對或打不開時起不來。內容不檢查 | 寫不進去時嵌入登入回 `500` | 稽核紀錄沒了，不要刪 |
| `supervisor-audit.jsonl` | 擁有者或權限（`0600`）不對時起不來。內容不檢查 | 寫不進去只記日誌 | 稽核紀錄沒了 |
| `run/` | 擁有者或權限（`0700`）不對時起不來 | | 沒有影響，啟動時重建 |
| `config-hash-key.json` | 照常起來，日誌警告。新的會話日誌不記設定雜湊 | 之後開的對話不記設定雜湊 | 之後的設定雜湊不能跟以前的比 |
| `turn-topics.json` | 照常起來 | 主題清單讀不到，也不會再自動貼標籤 | 回到預設的主題清單 |
| `label-backfill/job.json` | 照常起來，日誌警告，沒做完的補標不接著做 | 沒有影響，啟動時才讀 | 沒做完的補標不接著做，重新開始就好 |
| `.env` | 帶 `--live` 時，內容有不准設的變數就起不來。serve 不檢查它的權限 | 沒有影響，啟動時才讀 | 要重填 |

- `thread-organization.json`、`thread-deletions.json`、`config-hash-key.json` 在關掉會話日誌時不會讀。
- `thread-deletions.json` 不檢查權限。
- `turn-stats.sqlite` 壞了會自己刪掉重建，不影響啟動。1,000 條、共 1 GB 的日誌約要 10 秒，這段時間還查不到統計。
- `sessions/` 和 `attachments/` 用到才讀，壞了只影響那一條對話或那一個檔。
- `.credentials.yaml` 多了不認得的頂層欄位，或整份只有註解，不算壞。
