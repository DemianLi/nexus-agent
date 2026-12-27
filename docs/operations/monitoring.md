# 監看 serve

這一頁給主機管理者。欄位、狀態碼與指標名稱見[監看查閱表](../reference/monitoring.md)。

下面的改設定都要重啟 `serve`。重啟會斷開進行中的對話，先挑沒有人在用的時候做。patch 檔怎麼帶給 `serve`，見 [plugin 清單](../operations.md#plugin-清單)。

指令裡的 `$NEXUS_AGENT_HOME` 是 `serve` 的資料夾，用 systemd 部署時是 `/var/lib/nexus-agent`。沒設定過就是 `~/.nexus-agent`。裡面的檔只有跑 `serve` 的使用者讀得到，要用那個使用者執行。

## 看伺服器日誌

`serve` 只把日誌寫到標準輸出與標準錯誤，不寫檔，也不送到別的地方。出貨的 `per-thread` 寫標準錯誤，`single` 寫標準輸出。兩個都要收。

1. 用 systemd 部署時，看最近的日誌：

   ```bash
   journalctl -u nexus-agent -n 200
   ```

   用 Docker 部署時：

   ```bash
   docker logs --tail 200 nexus-agent
   ```

2. 先看 `[E]` 和 `[W]` 的行。`[W]` 是要人處理的事，每種開頭的意思見[日誌的等級](../reference/monitoring.md#日誌的等級)。

## 改日誌的門檻或格式

1. 在 serve 的 `--patch` 檔加上這一列。沒寫的欄位會回到出廠值，之前改過的也要一起寫。

   ```yaml
   - id: logger-console
     config:
       format: json      # 不寫就是 text
       levels:
         default: warn   # 只留警告以上
         serve: info     # serve 自己的行照樣留到 info
       showTime: ''      # 文字格式不印時間，用在 journald 已經有時間的主機
   ```

2. 重啟 `serve`。
3. 看啟動日誌有沒有 `logger-console` 的「設定驗不過」。有的話整列沒有生效，日誌照出廠值印。最常見的是等級寫錯，例如 `warning` 要寫成 `warn`。

要從日誌找網址，就把 `serve` 或 `default` 留在 `info`。門檻設成 `warn` 之後，網址那一行也不印。

這一列不能停用。要少印，把門檻調高。全部欄位見[日誌的設定](../reference/monitoring.md#日誌的設定)。

## 從使用者的回報追到模型請求

使用者說「剛剛那句話失敗了」時：

1. 用大概的時間或對話編號，在伺服器日誌找 `[回合]` 的行：

   ```text
   2026-10-20 10:00:00 [W] serve [回合] thread "t1" run "9f0c…" 失敗（日誌第 4 筆）：SERVER status=502 request_id=gw-123
   ```

2. 找到那條對話的會話日誌。資料夾裡有好幾個 `session.v<N>.jsonl` 時，用 `N` 最大的那個。

   ```bash
   ls "$NEXUS_AGENT_HOME"/sessions/*/t1/
   ```

3. 用「日誌第 N 筆」的數字讀出那一筆。失敗訊息在 `data.message`。

   ```bash
   jq -c 'select(.seq == 4)' "$NEXUS_AGENT_HOME"/sessions/<專案目錄>/t1/session.v<N>.jsonl
   ```

4. 要看重試過的失敗，列出每一次。每一次各有自己的請求編號。

   ```bash
   jq -c 'select(.type == "llm/retry") | .data.failure' "$NEXUS_AGENT_HOME"/sessions/<專案目錄>/t1/session.v<N>.jsonl
   ```

5. 拿 `request_id` 去問模型閘道是哪一次請求。

那一行寫的是 `子代理日誌 "t1/bg-1" 第 N 筆` 時，第 2 步改找子代理自己的資料夾。資料夾名稱把 `/` 寫成 `~002F`，太長的會截短，所以照開頭找：

```bash
ls -d "$NEXUS_AGENT_HOME"/sessions/*/t1~002Fbg-1*
```

會話日誌有使用者的內容，誰能讀照[會話日誌](../operations.md#會話日誌)的規矩。

## 用探針看 serve 活著沒

1. 在主機上打兩個探針。不用登入。

   ```bash
   curl -i http://127.0.0.1:8787/livez
   curl -i http://127.0.0.1:8787/readyz
   ```

2. 把 `/livez` 接到會重啟 `serve` 的監控。它連不上或逾時，就該重啟。
3. 把 `/readyz` 接到決定能不能送新請求的監控。它不是 `200`，就先別送。
4. 不想讓網路上的人看到探針，就不要用 `--host`，改走[反向代理](../operations.md#放在反向代理後面)，在代理擋掉這兩個路徑。

對話數到上限時，`/readyz` 照樣回 `200`。要看有沒有到上限，用[指標](#打開指標)。

用 Unix socket 接反向代理時，探針的打法見[放在反向代理後面](../operations.md#放在反向代理後面)。

## 讓監控看得到正在關機

`serve` 收到停止訊號後，`/readyz` 會先回一小段時間的 `503 closing`，才關掉。出廠是 500 毫秒。監控抓得比這慢，就只會看到連不上。

1. 在 serve 的 `--patch` 檔把時間調長，最多 2000 毫秒：

   ```yaml
   - id: ops-endpoints
     config:
       probes:
         drainMs: 2000
   ```

   已經打開指標的，`metrics` 那幾行也要留著。

2. 重啟 `serve`。

這段時間也算在收尾的 5 秒上限裡。抓取間隔是 5 秒的監控，調到最長還是可能漏掉。

## 磁碟滿了

`/readyz` 回 `503 storage-full` 時：

1. 在伺服器日誌找 `[儲存]` 的行，看是哪一區滿了。`home` 是 `$NEXUS_AGENT_HOME`、會話日誌與工具結果暫存；`thread-roots` 是各對話的工作資料夾。
2. 用 `df -h` 和 `df -i` 看那一區的磁碟。空間或 inode 用完都算滿。
3. 清出空間。最多 5 秒後的下一次探針就會回 `200`，不用重啟。

磁碟配額用完時，`/readyz` 仍然回 `200`，只有工具和對話會報空間用完。有設配額的主機要另外監看配額。

## 打開指標

1. 在 serve 的 `--patch` 檔加上：

   ```yaml
   - id: ops-endpoints
     config:
       metrics:
         enabled: true
   ```

2. 重啟 `serve`。它會自動建立 `$NEXUS_AGENT_HOME/metrics-token`，裡面是抓指標要用的 token。
3. 看啟動日誌。有 `指標：開 /metrics` 就是開了，那一行也寫了 token 檔在哪裡。
4. 抓一次試試：

   ```bash
   curl -s -H @<(printf 'Authorization: Bearer %s\n' "$(cat /var/lib/nexus-agent/metrics-token)") http://127.0.0.1:8787/metrics
   ```

不要把 token 直接寫在 `-H "Authorization: …"`，同一台主機的人用 `ps` 看得到。上面的寫法要用 bash 或 zsh。別的 shell 就把那一行標頭寫進一個 `0600` 的檔，再用 `curl -H @標頭檔`。

## 接上 Prometheus

token 檔只有跑 `serve` 的使用者讀得到。放寬權限的話，`serve` 會拒絕啟動。

1. Prometheus 用同一個使用者跑時，跳到第 3 步。
2. Prometheus 用別的使用者跑時，複製一份給它：

   ```bash
   sudo install -m 0600 -o prometheus /var/lib/nexus-agent/metrics-token /etc/prometheus/nexus-agent-token
   ```

3. 在 Prometheus 的設定加上這一段。第 2 步有複製的，`credentials_file` 改成複本的路徑。

   ```yaml
   scrape_configs:
     - job_name: nexus-agent
       metrics_path: /metrics
       authorization:
         type: Bearer
         credentials_file: /var/lib/nexus-agent/metrics-token
       static_configs:
         - targets: ['127.0.0.1:8787']
   ```

4. 重新載入 Prometheus，確認這個目標是 `UP`。

告警規則和門檻寫在 Prometheus 那一側。

## 換指標的 token

1. 刪掉 token 檔：

   ```bash
   sudo rm /var/lib/nexus-agent/metrics-token
   ```

2. 重啟 `serve`，它會建一個新的。
3. 有複本的，照[接上 Prometheus](#接上-prometheus) 第 2 步再複製一次。沒換的話，Prometheus 會一直收到 `401`。
