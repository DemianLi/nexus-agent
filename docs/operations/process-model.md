# 管理行程模型

行程模型決定 `serve` 怎麼把對話分到行程裡。這一頁給主機管理者。設定值、名額公式、結束碼見[行程模型查閱表](../reference/process-model.md)。

| 模型 | 一條對話出事時 | 用在哪裡 |
| --- | --- | --- |
| `per-thread`（出貨） | 只斷那一條 | 正式部署 |
| `single` | 所有對話一起斷 | 開發，或沒有監督行程的環境 |

正式部署一律用 [Docker 映像](../operations.md#在-docker-裡跑)。

下面的改設定都要重啟 `serve`。重啟會斷開進行中的對話，先挑沒有人在用的時候做。指令裡的 `$NEXUS_AGENT_HOME` 是 `serve` 的資料夾，沒設定過就是 `~/.nexus-agent`。

## 換成 `single`

1. 啟動時加上旗標：

   ```bash
   nexus-serve --process-model single
   ```

   從 tar.gz 安裝的：

   ```bash
   node <安裝樹>/lib/serve.js --process-model single
   ```

   在原始碼目錄開發的：

   ```bash
   pnpm --filter @nexus/harness run serve --process-model single
   ```

2. 看到 `nexus-agent 在 http://…` 就是起來了。

要換回來，拿掉旗標再啟動。旗標會蓋過設定檔。

## 改 `per-thread` 的設定

1. 在 serve 的 `--patch` 檔寫上整列。`mode` 和 `composition` 一定要寫，漏寫 `composition` 等於把它關掉。

   ```yaml
   - id: process-model
     config:
       mode: per-thread
       composition: true
       startTimeoutMs: 60000
   ```

2. 重啟 `serve`。

全部欄位見[行程模型的設定](../reference/process-model.md#行程模型的設定)。

## 調整能同時開幾條對話

名額出廠時照主機或容器的記憶體算。滿了又騰不出來時，新對話會收到 `thread_at_capacity`。

1. 看啟動日誌裡 `容量 N 個對話行程` 那一行，知道現在是多少。
2. 算新的名額要多少記憶體。每個對話行程用 209 MiB 估，另外留給主機上的其他程式。長對話可能吃更多。
3. 在 serve 的 `--patch` 檔寫上：

   ```yaml
   - id: thread-capacity
     config:
       maxProcesses: 6
   ```

   這一列已經改過別的欄位時，也要一起寫。沒寫的會回到出廠值。

4. 重啟 `serve`，確認那一行變成 `容量 6 個對話行程（--capacity 給的，不照記憶體算）`。

記憶體控制器是 cgroup v1 的主機，出廠會拿整台主機的記憶體算，名額會太多。這種主機一定要自己寫 `maxProcesses`。

## `serve` 起不來

1. 看終端機或伺服器日誌最後幾行，再看結束碼。
2. 照結束碼處理：

   | 結束碼 | 要做的事 |
   | --- | --- |
   | 1 | 照訊息修。常見的是這個平台不支援、找不到執行檔、設定列寫壞 |
   | 2、3 | 執行檔的版本不一致。四支原生執行檔要一起換，再檢查 `supervisorBinary` 有沒有指到舊版 |
   | 4 | 宿主連續起不來。看日誌裡 `nexus-host` 的錯 |
   | 5 | `host-plugins.json` 壞了。照訊息看是哪一列。這個檔每次啟動都會重寫，不要手改 |
   | 6 | 前台起不來。照訊息修，例如 port 被佔、TLS 憑證、token 檔權限、資料夾已經被另一個 `serve` 用 |

3. 修好再啟動。

訊息說執行檔不能帶 setuid 或 setgid，或 node 不能帶 capability 時，把那個權限拿掉。要用 1024 以下的 port，改[放在反向代理後面](../operations.md#放在反向代理後面)。

訊息是 `--run-dir 太長` 時，把 `NEXUS_AGENT_HOME` 換到比較短的路徑。

## 對話中途斷掉

1. 查那條對話的行程為什麼結束。`t1` 換成對話編號。

   ```bash
   jq -c 'select(.thread == "t1")' "$NEXUS_AGENT_HOME/supervisor-audit.jsonl" | tail -n 5
   ```

2. 看 `cause`，對照[對話行程的死因](../reference/process-model.md#對話行程的死因)。
3. `cause` 是 `crash` 時，到伺服器日誌找同一時間的錯誤。那一筆的 `exit_code` 是 70 或 71，是對話行程和組合行程斷線，往前找組合行程的錯。
4. `cause` 是 `memory`、`heap` 或 `host-oom` 時，調低[名額](#調整能同時開幾條對話)，或加記憶體。

同一條對話一直死時，每次重起會隔更久，最長 30 秒。其他對話不受影響。

## 對話卡在插件載入

日誌有 `內核要殺世代 … 的葉子（整棵樹逾時），斷橋` 時，有插件 30 秒內沒有載完或收完。

1. 往上一行找 `卡住 N 列`。它寫出是哪個插件，和它卡在程式的哪一行。
2. 停用或修好那個插件。沒有修的話，下一次多半還是會卡住。
3. 再送一句話。`serve` 會替那條對話重起行程。

## 宿主一直重起

日誌一再出現 `宿主 30000 ms 後重起` 時：

1. 查宿主的紀錄：

   ```bash
   jq -c 'select(.role == "host") | {ts_ms, pid, ready, exit_code, signal, error}' "$NEXUS_AGENT_HOME/supervisor-audit.jsonl" | tail -n 20
   ```

2. `ready` 是 `false`，`error` 寫 `宿主設定壞了：…` 時，`host-plugins.json` 被改壞了。照 `error` 修好檔案，不用重啟，下一次重起就會接上。
3. `ready` 是 `true`，每隔 30 秒多就有一筆，`exit_code` 或 `signal` 每次都一樣時，是程式的錯。把這幾筆回報給維護者。重啟 `serve` 沒有用。

## 換代理或 CA 憑證之後

宿主只在 `serve` 啟動時拿到代理和憑證的設定。

1. 改好 `HTTP_PROXY` 這類環境變數、`.env` 或 `NODE_EXTRA_CA_CERTS`。
2. 重啟 `serve`。只重起宿主或前台不夠，兩邊會用不同的設定。

沒設 `NODE_EXTRA_CA_CERTS` 時，網址是 `https` 的 MCP server 都連不上。要走 `https` 代理的 `http` server 也連不上。

改了 MCP 那一列的設定，也要重啟 `serve` 才會連到新的。

## MCP server 被核心殺掉之後沒有回來

stdio 的 MCP server 吃光記憶體被殺掉時，通常會自己重連。主行程死了、它的子行程還在時，狀態可能一直是「已連線」，但叫不動。

1. 用開發者管理員登入，照 [MCP 連線管理](../operations.md#mcp-連線管理)按那一台的重連。

## 清監督行程的稽核檔

`supervisor-audit.jsonl` 只會變大，不會自己清。

1. 停掉 `serve`。
2. 把檔案搬走或刪掉。
3. 啟動 `serve`。

## 在 macOS 上試用

macOS 只給開發和試用，不能拿來部署。所有對話共用一個行程，一條出事全部一起斷。

1. 在原始碼目錄編兩支執行檔：

   ```bash
   (cd harness/native/sandbox-spawner && cargo build -p nexus-host)
   ```

2. 指到編好的組合行程，再啟動 `serve`。宿主會在它旁邊找到。

   ```bash
   export NEXUS_COMPOSITION_BIN="$PWD/harness/native/sandbox-spawner/target/debug/nexus-composition"
   pnpm --filter @nexus/harness run serve
   ```

不想編的話，照[換成 `single`](#換成-single) 啟動。

`serve` 結束後還有 MCP server 留著時，手動清：

1. 找父行程是 1、命令是那台 MCP server 的那一行，記下 `PGID`：

   ```bash
   ps -A -o pid,ppid,pgid,command
   ```

2. 結束那一組。`-` 後面接剛才的 `PGID`。

   ```bash
   kill -TERM -- -<PGID>
   ```

3. 還在的話改用 `kill -KILL -- -<PGID>`。

## 讓 CLI 用組合模式

CLI 出廠是一個 Node 行程。加 `--composition` 會改用跟 `serve` 組合模式一樣的方式載入插件和連 MCP。

1. 照[在 macOS 上試用](#在-macos-上試用)的第 1 步編執行檔，並設好 `NEXUS_COMPOSITION_BIN`。Linux 也一樣。
2. 執行：

   ```bash
   pnpm --filter @nexus/harness run cli --composition "看一下工作區。"
   ```

MCP server 要在 5 秒內連上，超過的這一次就沒有它的工具。啟動慢的 server 不要加這個旗標。跟出廠模式的差別見 [CLI 的組合模式](../reference/process-model.md#cli-的組合模式)。
