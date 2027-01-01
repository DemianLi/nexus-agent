# 管理插件清單

插件清單決定 agent 有哪些功能、每個功能怎麼設。這一頁給主機管理者。

有哪些列、每一列能設什麼，見[插件清單查閱表](../reference/plugins.md)。指令和檔案的細節見[插件清單的檔案與指令](../reference/plugin-files.md)。

## 先準備指令

下面的步驟用 `nexus-plugin` 和 `nexus-dump` 這兩個短指令。每次打開新的終端，先照你的部署貼一次。

1. 貼上你的部署那一段。

   用 systemd 部署：

   ```bash
   nexus-plugin() { sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/plugin-cli.js "$@" --workspace /srv/nexus-agent/workspace; }
   nexus-dump() { sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/serve.js --dump-config "$@"; }
   ```

   用 Docker 部署：

   ```bash
   nexus-plugin() { docker exec -i nexus-agent node /opt/nexus-agent/current/lib/plugin-cli.js "$@" --workspace /srv/nexus-agent/workspace; }
   nexus-dump() { docker exec -i nexus-agent node /opt/nexus-agent/current/lib/serve.js --dump-config "$@"; }
   ```

   在原始碼目錄開發：

   ```bash
   nexus-plugin() { pnpm --silent --filter @nexus/harness run plugin "$@"; }
   nexus-dump() { pnpm --silent --filter @nexus/harness run serve --dump-config "$@"; }
   ```

2. serve 啟動時帶了 `--patch`，就在兩段的 `"$@"` 後面都加上同一組 `--patch`，順序也要一樣。
3. serve 的 `--workspace` 不是上面那個目錄，就換成你的。沒帶就拿掉。

這一頁其他的指令照 systemd 部署寫。

## 看現在的清單

1. 印出清單。

   ```bash
   nexus-dump | less
   ```

2. 找到你要的 `id`。`# ==` 開頭的行寫著這一段來自哪個檔、被哪個檔改過。

想知道哪些改動還沒生效，先裝 `jq`。開一條新對話並送出一句話，讓 serve 更新對照檔，再看它：

```bash
sudo jq '.rows[] | select(.sync != "same")' /var/lib/nexus-agent/plugin-snapshot.json
```

`next-thread` 是新對話就會用，`restart` 是要重啟 serve。組合模式（Linux 出貨就是）下，沒停用的 MCP 列只要改過設定、是新增的、啟動時停用現在啟用，或同名的第一列停用或改名後由它接手，就是 `restart`。

## 停用或啟用一列

1. 停用。`todo` 換成你要的 `id`。

   ```bash
   nexus-plugin disable todo
   ```

   要打開就用 `enable`：

   ```bash
   nexus-plugin enable todo
   ```

2. 看 `生效：` 那一行。

   - 寫「新對話生效」：開一條新對話就會用。已經開著的對話不變。
   - 寫「待重啟」：[重啟 serve](#重啟-serve)。組合模式開著時，MCP 列除了停用以外都是這一種，因為 MCP server 只照 serve 啟動時的名單連。組合模式是指 `process-model` 那一列寫 `mode: per-thread` 加 `composition: true`。`nexus-plugin` 照疊好的設定判斷（含你帶的 `--patch`），看不到 serve 實際在哪個平台跑。指令也看不到 serve 啟動時的清單，例如啟動時就開著的列停用再啟用，它照樣講待重啟。要確認是不是真的要重啟，照[看現在的清單](#看現在的清單)先更新對照檔再看，那一列是 `restart` 才要。
   - 寫「何時生效要看對照快照」：`process-model` 那一列改過、`serve` 還沒重啟，指令不知道實際跑的是哪個行程模型。照[看現在的清單](#看現在的清單)開一條新對話後看對照檔，這一列的 `sync` 是 `restart` 才要重啟。
   - 組合模式開著時，兩列 MCP 的 `serverName` 相同時，名單只收第一列。停用第一列之後，接手的那一列要重啟才會連到自己的網址；重啟前新對話連的是啟動時收的那一列。指令會多印一行警告，對照檔上另一列是 `restart`。
   - `process-model` 有改動還沒重啟時停用同名的第一列，不論組合模式現在寫開或關，警告都改成請你看對照檔上接手那一列的 `sync`。
   - 寫「被 --patch 蓋掉」：改那個 `--patch` 檔才有用。

3. 看到「沒有 plugin-snapshot.json」的警告，表示 serve 沒跑過，或你改到別的 home。先確認 `NEXUS_AGENT_HOME` 跟 serve 用的一樣。

還有別的列要用它提供的服務時，`disable` 會被拒絕，什麼都不寫，訊息列出是哪幾列。先停用那幾列，再停用這一列。一次可能要等幾秒，因為寫進去之前會先試掛一次。有 MCP server 連不上時會更久。這一筆（含停用）會讓幾列的必要依賴新繞成一圈時也會被拒絕，清單不變，訊息列出圈上每一列要哪個服務；這種組合開不了新對話。本來就有的圈、帶選配依賴的圈不擋。serve 帶的 `--patch` 沒一起帶，看不到那裡的列。

帶 `--workspace` 的 serve 不能停用 `sandbox-policy` 和 `permission-presets`。`nexus-plugin` 帶著同一個 `--workspace` 時會拒絕，什麼都不寫。漏帶 `--workspace` 時只會警告、照樣寫進去，之後每條新對話都開不起來，重啟後 serve 也起不來。

救回時，指令要拿掉 `--workspace`，不然兩列都停用時，啟用哪一列都會被拒絕。下面兩道都跑，本來就啟用的那一列不會變。

用 systemd 部署：

```bash
sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/plugin-cli.js enable sandbox-policy
sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/plugin-cli.js enable permission-presets
```

用 Docker 部署，容器還在跑：

```bash
docker exec -i nexus-agent node /opt/nexus-agent/current/lib/plugin-cli.js enable sandbox-policy
docker exec -i nexus-agent node /opt/nexus-agent/current/lib/plugin-cli.js enable permission-presets
```

用 Docker 部署，容器已經起不來：先停掉它，再用同一個映像和同一個 home volume 跑。映像和 volume 的名字換成你的。

```bash
docker stop -t 45 nexus-agent
docker run --rm -v nexus-home:/var/lib/nexus-agent --entrypoint node nexus-agent:0.8.0 /opt/nexus-agent/current/lib/plugin-cli.js enable sandbox-policy
docker run --rm -v nexus-home:/var/lib/nexus-agent --entrypoint node nexus-agent:0.8.0 /opt/nexus-agent/current/lib/plugin-cli.js enable permission-presets
```

serve 還在跑的話，新對話就開得起來。已經起不來的話，再[重啟 serve](#重啟-serve)。

## 改一列的設定

改設定是整份換掉。沒寫的欄位不會留著原本的值，所以要留的都要一起寫。

1. 找出這一列現在的設定。

   ```bash
   nexus-dump | grep -A 20 'id: thread-title$'
   ```

2. 把整份新設定交給 `config set`。只寫 `config` 裡面的內容。

   ```bash
   nexus-plugin config set thread-title --file - <<'EOF'
   maxWords: 8
   maxBytes: 60
   maxTitleBytes: 80
   EOF
   ```

3. 看 `改了：` 列出的欄位對不對，再看 `生效：`，做法同上一節。

要回到出貨的值：

```bash
nexus-plugin config reset thread-title
```

不要把出貨的值照抄一份當作恢復。用 `config reset`，升級之後才會跟著新版的值走。

常改的設定：

| 想做的事 | 改哪一列 | 查閱 |
| --- | --- | --- |
| 換端點、換模型、調重試 | `live-model` | [模型連線](../reference/live-model.md) |
| 限制同時的模型請求數 | `live-model` 的 `maxConcurrentRequests` | [同時請求數](../reference/live-model.md#同時請求數) |
| 調對話數、閒置回收、會話日誌額度 | `thread-capacity` | [容量與記憶體](../reference/capacity.md) |
| 讓側欄搜得到對話內容 | `thread-search`，`openAt: first-search` | [`thread-search`](../reference/plugins.md#thread-search) |
| 固定模型看到的時區 | `time-context`，`timeZone: Asia/Taipei` | [時間讀數](../reference/time-context.md) |
| 在日誌記錄記憶體用量 | `memory-gauge`，`reportIntervalMs: 60000` | [記憶體讀數與警告](../reference/capacity.md#記憶體讀數與警告) |

## 重啟 serve

重啟會斷開進行中的對話，所有人也要重新登入。先挑沒有人在用的時候做。

改了啟動參數（例如加 `--patch`、`--live`）、環境變數、掛載或記憶體上限時，只重啟不夠：

- 用 systemd 部署：改單元檔，執行 `sudo systemctl daemon-reload`，再做下面的重啟。
- 用 Docker 部署：`docker restart` 沿用當初 `docker run` 的參數。要用 `docker stop -t 45 nexus-agent` 停掉、`docker rm nexus-agent` 移除，再照[加 patch 或 MCP server](docker.md#加-patch-或-mcp-server)帶新參數重新 `docker run`，原本有的參數和掛載都要帶。移除前先確認 home 和工作區都掛在 volume 上，不然資料會跟著不見。

1. 重啟。

   用 systemd 部署：

   ```bash
   sudo systemctl restart nexus-agent
   ```

   用 Docker 部署：

   ```bash
   docker restart -t 45 nexus-agent
   ```

2. 看日誌有沒有 `警告：N 列沒有掛上`。有的話，下面會寫是哪一列、為什麼。

   ```bash
   sudo journalctl -u nexus-agent -n 100
   ```

   Docker 用 `docker logs --tail 100 nexus-agent`。

## 用 patch 檔加一列

`nexus-plugin` 只能改已經有的列。要加新的列，用 patch 檔。

1. 建一個放設定的目錄。放在工作區外面，擁有者是跑 serve 的帳號。

   ```bash
   sudo install -d -m 0755 /etc/nexus-agent
   sudo install -d -m 0700 -o nexus-agent -g nexus-agent /etc/nexus-agent/plugins
   ```

2. 在裡面建 patch 檔。

   ```bash
   sudo -u nexus-agent "${EDITOR:-vi}" /etc/nexus-agent/plugins/extra.yml
   ```

   內容例如：

   ```yaml
   - insert:
       - id: my-probe
         name: './my-probe.mjs'
   ```

   `my-probe.mjs` 放在同一個目錄，要用 `export default` 匯出插件。只想試一次步驟的，用這個什麼都不做的：

   ```js
   export default { name: 'my-probe', apply() {} };
   ```

   它的擁有者也要是 `nexus-agent`，可以用 `sudo install -m 600 -o nexus-agent -g nexus-agent my-probe.mjs /etc/nexus-agent/plugins/` 放進去。

3. 把裡面的檔案設成只有那個帳號能讀寫。別人寫得動的話，serve 會拒絕啟動。

   ```bash
   sudo find /etc/nexus-agent/plugins -type f -exec chmod 600 {} +
   ```

4. 在 serve 的啟動指令加上 `--patch /etc/nexus-agent/plugins/extra.yml`。
5. 印一次清單，確認新的列在裡面。

   ```bash
   nexus-dump --patch /etc/nexus-agent/plugins/extra.yml | tail -n 20
   ```

6. [重啟 serve](#重啟-serve)。第 4 步改了啟動參數，照那一節開頭的做法。日誌要有 `有未稽核的覆蓋層在作用`，後面寫著你的檔和 `my-probe`。那是提醒，不是錯誤。沒有 `列沒有掛上`，就是生效了。

Docker 的 patch 檔要放進映像，擁有者是 uid 10001，做法見[加 patch 或 MCP server](docker.md#加-patch-或-mcp-server)。

patch 檔的改動不會記進變更紀錄。能用 `nexus-plugin` 改的，就不要寫在 patch 檔。

### 拿掉用 patch 檔加的一列

先拿掉 `--patch`，再刪檔。順序反了，清單會讀不起來，serve 也起不來。

檔裡還有別的列要留時，不要照下面做：只從檔裡刪掉那一列，留著 `--patch`，再重啟 serve。

1. 從 serve 的啟動指令拿掉 `--patch /etc/nexus-agent/plugins/extra.yml`。
2. [重啟 serve](#重啟-serve)。上一步改了啟動參數，照那一節開頭的做法。
3. `nexus-plugin` 和 `nexus-dump` 裡加過這個 `--patch` 的話，也拿掉。
4. 印一次清單，確認那一列不在了。沒有印出東西才對。

   ```bash
   nexus-dump | grep 'id: my-probe$'
   ```

5. 刪掉 patch 檔和它的模組檔。

   ```bash
   sudo rm /etc/nexus-agent/plugins/extra.yml /etc/nexus-agent/plugins/my-probe.mjs
   ```

用 Docker 部署時，檔在映像裡，第 5 步改成從 Dockerfile 拿掉放這些檔的 `COPY`，下次建映像就沒有。檔裡還有別的列要留時，改完檔要重建映像，再照[重啟 serve](#重啟-serve)開頭的做法用新映像重新 `docker run`。

## 接一台 MCP server

同一台 server 由所有使用者共用一條連線。先確認它不會把某個人的登入或資料留在連線上。

1. 照[用 patch 檔加一列](#用-patch-檔加一列)建 patch 檔，內容像這樣：

   ```yaml
   - insert:
       - id: mcp-crm
         name: '@nexus/plugin-mcp'
         config:
           serverName: crm
           connection:
             transport: stdio
             command: /usr/local/bin/crm-mcp
           approval:
             exempt: [get_order]
   ```

2. 決定哪些工具不用先問人，寫進 `exempt`。只列只讀資料的工具，名字照 server 公告的寫。沒列的每次都會先問。
3. server 需要金鑰時，不要寫在這個檔，做法見[把憑證交給 MCP server](shared-host.md#把憑證交給-mcp-server)。
4. 在啟動指令加上 `--patch`，再照[重啟 serve](#重啟-serve)開頭的做法讓它生效。
5. 開一條新對話，請模型用那台的工具。沒有工具的話，在伺服器日誌找 `mcp-client(crm)` 或 `警告：`。server 當時沒起來的話，起來之後在同一條對話再問一次就有工具，不用開新對話，也不用重啟 serve。連上過一次之後才斷線的，叫它的工具時會先重連。

要撤掉 `exempt`，讓工具恢復成先問人：

1. 在 patch 檔的 `exempt` 刪掉那個工具的名字。一個都不留時，整個 `approval` 刪掉。
2. [重啟 serve](#重啟-serve)。重啟之前，已經開著的對話用那個工具還是不會問。用 Docker 部署時，改完檔要重建映像，再照那一節開頭的做法用新映像重新 `docker run`。

哪些工具重做一次也沒關係，可以寫在同一列的 `repeatable`，跟 `approval` 平行。現在只記下來，還不影響任何呼叫。標錯的話，同一個動作以後可能做兩次，規則見[標出可以重做的工具](../reference/mcp-tools.md#標出可以重做的工具)。核准、重連和時限的規則，見 [MCP 工具查閱表](../reference/mcp-tools.md)。

手上是 server 說明文件給的 `mcpServers` JSON 時，第 1 步的內容可以用指令轉：

1. 存成 `snippet.json`，執行 `nexus-plugin import-mcp --file - < snippet.json > extra.yml`。指令不寫任何檔；有一台或一格轉不了，整段都不轉。
2. 打開 `extra.yml` 檢查一次再放上主機。沒有出現下面那些字、也不是網址帶 `@` 的明文，會原樣印出。
3. 畫面上列出的名字，照[把憑證交給 MCP server](shared-host.md#把憑證交給-mcp-server)寫進憑證檔。然後從上面的第 2 步繼續。

只收 `stdio`、`http`、`streamable-http`，不收 `sse`、VS Code 的 `servers` 和別的欄位。`env` 整格是 `${NAME}`、header 是「前綴接 `${NAME}`」時轉成憑證引用，別處的 `${` 一律拒絕。名字含 KEY、TOKEN、SECRET、PASSWORD、AUTHORIZATION（不分大小寫）的 `env`、header 直接寫了值，拒絕；這種 header 的前綴只收 `Bearer` 這類一個詞。憑證值不到 8 個字元連不上，不是秘密的短值自己改寫成字面值。

`command`、`args`、`url`、其他 `env` 與 header 的值和前綴，只要出現 KEY、TOKEN、SECRET、PASSWORD、AUTHORIZATION（不分大小寫，`%XX` 先還原也算），或 `://` 後面任何地方有 `@`，整串拒絕（前綴是一個詞加空格的不算）。擋錯了而且確定不是金鑰（例如 `--token-file`、`file://` 路徑裡的 `套件@版本`），照上面的樣子自己寫那一列。

## 改 persona 和組織規則

1. 把整份設定寫好。`core: true` 要留著，不然核心規則會不見。

   ```bash
   nexus-plugin config set system-prompt --file - <<'EOF'
   includeHarnessIdentity: false
   core: true
   agentName: 小幫手
   organizationName: 範例公司
   tenantConfig: |
     超過 10 萬元的採購要先請主管核准。
   personaSuffix: 請用繁體中文回答。
   EOF
   ```

2. 開一條新對話試問幾句。已經開著的對話不變。

每一格放什麼、會排在哪裡，見[系統提示詞查閱表](../reference/system-prompt.md)。寫了 `{{` 開頭的變數時，只能用表上的兩個。

### 加上判斷方法

判斷方法是一份技能，模型需要時才會讀。

1. 找出安裝包裡的資料夾。

   ```bash
   find -L /opt/nexus-agent/current -type d -name judgment-method
   ```

2. 把它複製到工作區的 `skills/` 底下。`<資料夾>` 換成上一步印出來的路徑。

   ```bash
   sudo -u nexus-agent mkdir -p /srv/nexus-agent/workspace/skills
   sudo -u nexus-agent cp -r <資料夾> /srv/nexus-agent/workspace/skills/
   ```

3. 開一條新對話，問模型有哪些技能，確認有 `judgment-method`。

工作區有任何一份技能時，系統提示詞會多一段技能的說明。

## 找出還在用舊設定的對話

改了設定，開著的對話還在用舊的。要知道是哪些：

1. 開一條新對話並送出一句話，讓 serve 更新對照檔。
2. 列出對話 `id`。`mcp-crm` 換成你改的那一列。

   ```bash
   sudo jq -r '.rows[] | select(.id == "mcp-crm") | .live[]? | select(.current | not) | .threads[]' /var/lib/nexus-agent/plugin-snapshot.json
   ```

3. 請那些人開新對話，或[重啟 serve](#重啟-serve)。那一列的 `sync` 是 `restart` 時，只有重啟有用。

想讓一條對話從頭到尾都用同一份設定，把 `thread-capacity` 的 `idleEvictAfterMs` 設成 0。不然它閒置被收掉後，再打開就會用新的設定。

## patch 沒有生效

1. 印清單，看標準錯誤有沒有 `找不到 id` 或 `name 對不上`。

   ```bash
   nexus-dump > /dev/null
   ```

2. 沒有的話，看那一列上面的 `# ==` 有沒有寫到你的檔。
3. 連清單都印不出來時，訊息會寫是哪個檔、哪一行壞了。先印出貨的清單來對照：

   ```bash
   sudo -u nexus-agent node /opt/nexus-agent/current/lib/serve.js --dump-default-config
   ```

寫 patch 檔之前想先檢查欄位，印一份欄位規格給編輯器用：

```bash
sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/serve.js --dump-config-schema > nexus-config.schema.json
```

結束碼是 1 也沒關係，檔案可以用。

## 變更紀錄壞了

serve 起不來，訊息寫 `plugin-journal.jsonl 第 N 行` 時：

1. 停掉 serve。

   ```bash
   sudo systemctl stop nexus-agent
   ```

2. 備份整個檔。要印 `備份好了` 才往下做。

   ```bash
   sudo cp -p /var/lib/nexus-agent/plugin-journal.jsonl /var/lib/nexus-agent/plugin-journal.jsonl.bak-$(date +%s) && echo 備份好了
   ```

3. 看從壞掉那一行開始有哪些改動，等一下要重做。`N` 換成訊息裡的行號。

   ```bash
   sudo tail -n +N /var/lib/nexus-agent/plugin-journal.jsonl
   ```

4. 從第 N 行刪到最後，只留前面好的部分。

   ```bash
   sudo sed -i 'N,$d' /var/lib/nexus-agent/plugin-journal.jsonl
   ```

5. 確認檔案的擁有者還是 `nexus-agent`，再啟動 serve。

   ```bash
   sudo chown nexus-agent:nexus-agent /var/lib/nexus-agent/plugin-journal.jsonl
   sudo systemctl start nexus-agent
   ```

6. 用 `nexus-plugin` 把第 3 步看到的改動重做一次。

不要只刪中間的一行。編號要連續，少一號一樣起不來。這個檔可能有設定裡的秘密，備份也不要給別人看。

### 換回舊版之後讀不懂變更紀錄

整台退回舊版時，還原升級前的 home 備份就好，見[退回舊版](upgrade.md#退回舊版)。沒有備份時：

1. 看訊息指的第幾行，通常是舊版不認得的 `op`。
2. 列出每一筆，記下從那一行開始有哪些 `disable`、`enable`、`config-set` 和 `config-reset`。它們會一起被刪掉。

   ```bash
   sudo jq -c '[.seq,.op,.id]' /var/lib/nexus-agent/plugin-journal.jsonl
   ```

3. 照[變更紀錄壞了](#變更紀錄壞了)的步驟，從那一行刪到最後，再用舊版的 `nexus-plugin` 重做那些改動。

## 清掉留下來的 MCP server

serve 被強制結束後，有些 MCP server 會留下來繼續跑。

1. 找出父行程編號是 1 的行程。

   ```bash
   ps -axo pid,ppid,etime,command | awk '$2 == 1'
   ```

2. 跟 patch 檔裡 MCP server 的 `command` 比對，記下對得上的 `pid`。別的行程不要動。
3. 結束它。

   ```bash
   sudo kill <pid>
   ```

4. 過幾秒還在的話，用 `sudo kill -9 <pid>`。

容器裡有 `tini` 這類程式時，父行程編號不是 1，改比對那個程式的 `pid`。
