# 管理行程模型

行程模型決定 `serve` 怎麼把對話分到行程裡。這一頁給主機管理者。設定值、名額公式、結束碼見[行程模型查閱表](../reference/process-model.md)。

| 模型 | 一條對話出事時 | 用在哪裡 |
| --- | --- | --- |
| `per-thread`（出貨） | 只斷那一條 | 正式部署 |
| `single` | 所有對話一起斷 | 開發，或沒有監督行程的環境 |

正式部署一律用 [Docker 映像](docker.md)。

下面的改設定都要重啟 `serve`。重啟會斷開進行中的對話，先挑沒有人在用的時候做。

## 照你的部署方式做

後面說重啟、改 `--patch` 檔、用 `serve` 的帳號執行時，照這張表做。systemd 和 Docker 的名稱與路徑，照[用 systemd 安裝](systemd.md)和[用 Docker 安裝](docker.md)的範例。

| 要做的事 | systemd | Docker | 自己在終端機起的 |
| --- | --- | --- | --- |
| 找 `serve` 的資料夾，也就是 `$NEXUS_AGENT_HOME` | `/var/lib/nexus-agent` | 容器裡的 `/var/lib/nexus-agent`，不是主機上的路徑 | 沒設定過就是 `~/.nexus-agent` |
| 只重啟 | `sudo systemctl restart nexus-agent` | `docker restart -t 45 nexus-agent` | 按 Ctrl-C，再用原本的指令啟動 |
| 改啟動旗標或環境變數 | 改單元檔，執行 `sudo systemctl daemon-reload`，再重啟 | `docker restart` 會沿用舊的，要換容器：`docker stop -t 45 nexus-agent`、`docker rm nexus-agent`，再用改好的整份參數 `docker run` | 改好再重啟 |
| 改 `--patch` 檔 | 第一次要在 `ExecStart` 加 `--patch <檔>`，照上一列做。之後只改內容的，重啟就好 | 檔案是 `COPY` 進映像的，每次都要重建映像，再照上一列換容器。第一次要在 `docker run` 的參數加 `--patch <檔>` | 第一次要在指令加 `--patch <檔>`。之後只改內容的，重啟就好 |
| 用 `serve` 的帳號執行，先開這個 shell | `sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent bash` | `docker exec -it nexus-agent bash` | 原本的 shell，先執行 `export NEXUS_AGENT_HOME="${NEXUS_AGENT_HOME:-$HOME/.nexus-agent}"` |

- 資料夾裡的檔只有 `serve` 的帳號讀得到。不要改成在指令前面加 `sudo`，路徑裡的 `*` 會由你自己的 shell 展開，讀不到。
- Docker 映像裡沒有 `jq` 和 `curl`。`jq` 的指令改在主機上跑，檔案從容器接出來：`docker exec nexus-agent cat <容器裡的檔> | jq …`。
- `docker rm` 之前，先確認資料夾和工作區都掛了 volume。沒掛的話，資料會跟著容器不見。
- `--patch` 檔的擁有者要是 `serve` 的帳號。檔案和上面每一層資料夾，群組和其他人都不能寫，不然 `serve` 拒絕啟動。用 systemd 時可以這樣放，`patch.yml` 是你寫好的檔：

  ```bash
  sudo install -d -m 0755 /etc/nexus-agent
  sudo install -m 0600 -o nexus-agent -g nexus-agent patch.yml /etc/nexus-agent/patch.yml
  ```

- `--patch` 檔不能是空的，也不能只剩註解，不然 `serve` 起不來。最後一列也拿掉時，內容寫 `[]`。要刪掉檔案，先從啟動指令拿掉 `--patch`。

## 換成 `single`

1. 在啟動旗標加上 `--process-model single`，照[你的部署方式](#照你的部署方式做)重啟。原本的旗標和環境變數都要留著，不然起來的是另一台空的 `serve`。

   - systemd：加在 `ExecStart` 的 `serve.js` 後面。
   - Docker：加在 `docker run` 的映像名稱後面。
   - 自己在終端機起的：加在原本的指令後面。下面三個例子只適用這一種：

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

2. 看啟動日誌。Linux 上有 `thread 上限：` 那一行，就是換成 `single` 了，`per-thread` 不會印。macOS 上看的是只給開發用的那行提醒不再出現。

要換回來，拿掉旗標，再照同樣的方式重啟。旗標會蓋過設定檔。

## 改 `per-thread` 的設定

1. 在 serve 的 `--patch` 檔寫上整列。`mode` 和 `composition` 一定要寫，漏寫 `composition` 等於把它關掉。

   ```yaml
   - id: process-model
     config:
       mode: per-thread
       composition: true
       startTimeoutMs: 60000
   ```

2. [重啟 `serve`](#照你的部署方式做)。
3. 看啟動日誌，確認沒有 `process-model` 的「設定驗不過」。Linux 上這一列寫壞時，`serve` 不會停下，會改跑 `single`：所有對話共用一個行程，也沒有寫入限制。有這個警告就照訊息改好，再重啟一次。

全部欄位見[行程模型的設定](../reference/process-model.md#行程模型的設定)。

## 調整能同時開幾條對話

名額出廠時照主機或容器的記憶體算。滿了又騰不出來時，新對話會收到 `thread_at_capacity`。

1. 看啟動日誌裡 `容量 N 個對話行程` 那一行，知道現在是多少。
2. 算新的名額要多少記憶體。每個對話行程用 209 MiB 估，另外留給主機上的其他程式。這個數字是量單一 Node 行程得到的，還沒照出貨的組合模式重量。另一次在 2 GiB 的容器裡量到約 260 到 280 MiB，長對話可能吃更多，所以要多留一些。
3. 在 serve 的 `--patch` 檔寫上：

   ```yaml
   - id: thread-capacity
     config:
       maxProcesses: 6
   ```

   這一列已經改過別的欄位時，也要一起寫。沒寫的會回到出廠值。

4. [重啟 `serve`](#照你的部署方式做)，確認那一行變成 `容量 6 個對話行程（--capacity 給的，不照記憶體算）`。

記憶體控制器是 cgroup v1 的主機，出廠會拿整台主機的記憶體算，名額會太多。這種主機一定要自己寫 `maxProcesses`。

## `serve` 起不來

1. 看終端機或伺服器日誌最後幾行，再看結束碼。
2. 照結束碼處理：

   | 結束碼 | 要做的事 |
   | --- | --- |
   | 1 | 照訊息修。常見的是這個平台不支援、找不到執行檔、`thread-capacity` 那一列寫壞 |
   | 2、3 | 執行檔的版本不一致。四支原生執行檔要一起換，再檢查 `supervisorBinary` 有沒有指到舊版 |
   | 4 | 宿主連續起不來。看日誌裡 `nexus-host` 的錯 |
   | 5 | `host-plugins.json` 壞了。照訊息看是哪一列。這個檔每次啟動都會重寫，不要手改。裡面可能有代理的帳密和 MCP 網址裡的 token，不要貼給別人 |
   | 6 | 前台起不來。照訊息修，例如 port 被佔、TLS 憑證、token 檔權限、資料夾已經被另一個 `serve` 用 |

3. 修好再[重啟](#照你的部署方式做)。systemd 連續失敗太多次就不再重試，要先執行 `sudo systemctl reset-failed nexus-agent`。

訊息說執行檔不能帶 setuid 或 setgid，或 node 不能帶 capability 時，把那個權限拿掉。要用 1024 以下的 port，改[放在反向代理後面](reverse-proxy.md)。

訊息是 `--run-dir 太長` 時，把 `NEXUS_AGENT_HOME` 換到比較短的路徑：

1. 建好新資料夾。擁有者要是 `serve` 的帳號，權限 `0700`。用 systemd 時：

   ```bash
   sudo install -d -m 0700 -o nexus-agent -g nexus-agent <新路徑>
   ```

2. 把 `NEXUS_AGENT_HOME` 改成新路徑，照[改環境變數](#照你的部署方式做)那一列重啟。新資料夾是空的，舊資料不會跟過來。

## 對話中途斷掉

1. 查那條對話的行程為什麼結束，[用 `serve` 的帳號執行](#照你的部署方式做)。`t1` 換成對話編號。

   ```bash
   jq -c 'select(.thread == "t1")' "$NEXUS_AGENT_HOME/supervisor-audit.jsonl" | tail -n 5
   ```

2. 看 `cause`，對照[對話行程的死因](../reference/process-model.md#對話行程的死因)。
3. `cause` 是 `crash` 時，到伺服器日誌找同一時間的錯誤。那一筆的 `exit_code` 是 70 或 71，是對話行程和組合行程斷線，往前找組合行程的錯。
4. `cause` 是 `host-oom` 時，調低[名額](#調整能同時開幾條對話)，或加記憶體。
5. `cause` 是 `heap` 時，是那個 Node 行程用完了自己的 heap。調低名額或只加記憶體都沒有用，要調高 `--max-old-space-size`，再照[改啟動旗標](#照你的部署方式做)那一列重啟。每個對話行程各有一份這個上限，調高後整台可能用更多記憶體。

   - systemd：改 `ExecStart` 裡的數字，跟 `MemoryMax` 一起調。算法見[用 systemd 安裝](systemd.md)。
   - Docker：改 Dockerfile 的 `ENTRYPOINT`，重建映像。有設 `--memory` 的一起調。
   - 自己在終端機起的：加在 `node` 後面，或啟動前設 `NODE_OPTIONS=--max-old-space-size=<MiB>`。

同一條對話一直死時，每次重起會隔更久，最長 30 秒。其他對話不受影響。

## 對話卡在插件載入

日誌有 `內核要殺世代 … 的葉子（整棵樹逾時），斷橋` 時，有插件 30 秒內沒有載完或收完。

1. 往上一行找 `卡住 N 列`。它寫出是哪個插件，和它卡在程式的哪一行。
2. 停用或修好那個插件。沒有修的話，下一次多半還是會卡住。
3. 再送一句話。`serve` 會替那條對話重起行程。

## 宿主一直重起

日誌一再出現 `宿主 30000 ms 後重起` 時：

1. 查宿主的紀錄，[用 `serve` 的帳號執行](#照你的部署方式做)：

   ```bash
   jq -c 'select(.role == "host") | {ts_ms, pid, ready, exit_code, signal, error}' "$NEXUS_AGENT_HOME/supervisor-audit.jsonl" | tail -n 20
   ```

2. `ready` 是 `false`，`error` 寫 `宿主設定壞了：…` 時，`host-plugins.json` 被改壞了。照 `error` 修好檔案，不用重啟，下一次重起就會接上。
3. `ready` 是 `true`，每隔 30 秒多就有一筆，`exit_code` 或 `signal` 每次都一樣時，是程式的錯。把這幾筆回報給維護者。重啟 `serve` 沒有用。

## 前台一直重起

日誌一再出現 `前台結束了` 時，多半是設定在 `serve` 跑著時被改壞，前台又因故重起。對話照常跑。

1. 看 `前台結束了` 前面那幾行，找出是哪個設定的錯。
2. 改好那個設定。不用重啟 `serve`，下一次重起就會接上。

## 換代理或 CA 憑證之後

宿主只在 `serve` 啟動時拿到代理和憑證的設定。

1. 改設定：

   - 代理：改啟動環境的 `HTTP_PROXY` 這類變數，或寫在 `$NEXUS_AGENT_HOME/.env`。兩邊都有時用啟動環境的。
   - `.env` 只有帶 `--live` 的 `serve` 才讀。目前資料夾不是 `$NEXUS_AGENT_HOME` 時，那裡的 `.env` 不能寫代理，寫了 `serve` 拒絕啟動。
   - CA 憑證：改啟動環境的 `NODE_EXTRA_CA_CERTS`。不能寫在 `.env`。

2. [重啟 `serve`](#照你的部署方式做)。只改 `.env` 的，重啟就好。改了啟動環境的，照「改啟動旗標或環境變數」那一列。只重起宿主或前台不夠，兩邊會用不同的設定。

沒設 `NODE_EXTRA_CA_CERTS` 時，網址是 `https` 的 MCP server 都連不上。要走 `https` 代理的 `http` server 也連不上。

改了 MCP 那一列的設定，也要[重啟 `serve`](#照你的部署方式做) 才會連到新的。

## MCP server 被核心殺掉之後沒有回來

stdio 的 MCP server 吃光記憶體被殺掉時，會照那一列的 `reconnect` 設定自己重連，出廠是連續失敗 10 次就放棄。放棄之後，還有拿到這台工具的對話開著時，會每隔 `reconnect.maxDelayMs`（出廠 30 秒）自己再試，對話用到它的工具時也會先重連，見[斷線時的呼叫](../reference/mcp-tools.md#斷線時的呼叫)。`reconnect.enabled` 是 `false` 的都不會。連線細節見[宿主的 MCP 連線](../internals/mcp-host.md#stdio)。主行程死了、它的子行程還在時，狀態可能一直是「已連線」，但叫不動。

1. 用開發者管理員登入，照[處理 MCP 連線問題](mcp-connections.md)按那一台的重連。

## 清監督行程的稽核檔

`supervisor-audit.jsonl` 只會變大，不會自己清。

1. 停掉 `serve`。systemd 用 `sudo systemctl stop nexus-agent`，Docker 用 `docker stop -t 45 nexus-agent`。
2. 把檔案搬走或刪掉。systemd：

   ```bash
   sudo rm /var/lib/nexus-agent/supervisor-audit.jsonl
   ```

   Docker 的容器停了就進不去，用同一個 volume 和映像起一個臨時容器來刪：

   ```bash
   docker run --rm -v nexus-home:/var/lib/nexus-agent --entrypoint rm nexus-agent:<版本> /var/lib/nexus-agent/supervisor-audit.jsonl
   ```

3. 啟動 `serve`。systemd 用 `sudo systemctl start nexus-agent`，Docker 用 `docker start nexus-agent`。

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

1. 照[在 macOS 上試用](#在-macos-上試用)的第 1 步編執行檔，再照第 2 步的 `export` 設好 `NEXUS_COMPOSITION_BIN`。Linux 也一樣。
2. 執行：

   ```bash
   pnpm --filter @nexus/harness run cli --composition "看一下工作區。"
   ```

MCP server 的憑證要寫在 `$NEXUS_AGENT_HOME/.credentials.yaml`。只放在環境變數或 `.env` 的，加了這個旗標就連不上。

MCP server 要在 5 秒內連上，超過的這一次就沒有它的工具。啟動慢的 server 不要加這個旗標。跟出廠模式的差別見 [CLI 的組合模式](../reference/process-model.md#cli-的組合模式)。
