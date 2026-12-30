# 在多人共用的主機上部署

這一頁給主機管理者。部署的樣子是一台 serve、一個專屬帳號，很多人用瀏覽器連進來。

照下面七節做完再開放使用。安裝步驟見[用 systemd 安裝](systemd.md)，要做完才有這裡用到的帳號和目錄。指令以 Debian、Ubuntu 為準，其他發行版換成對應的指令。

這一頁的 `systemctl`、`journalctl` 和 `systemd-tmpfiles` 指令只適用 systemd 裝的主機。用 Docker 跑的見[用 Docker 安裝](docker.md)：要換啟動參數、環境變數或掛載時，移除容器再重新 `docker run`，原本有的參數和掛載都要帶。`docker restart` 沿用原本的參數。移除前先確認 home（`/var/lib/nexus-agent`）和工作區（`/srv/nexus-agent/workspace`）都掛了 volume 或主機目錄。沒掛的話，對話、帳號和金鑰會跟著容器一起不見。

`--patch` 檔裡一列都不剩時，內容要寫成 `[]`。空檔或只剩註解的檔會讓 serve 起不來。要刪掉整個檔的話，先從啟動指令拿掉 `--patch`。

先知道三個限制：

- serve 起的每個子行程都用 serve 的帳號，包括 git、`rg` 和用 stdio 起的 MCP server。[檔案圍堵](../internals/sandbox.md#兩層各擋什麼)防的是模型失手，擋不住惡意的程式。要隔離就靠下面的做法。
- 作業系統分不出網頁上的使用者。誰能看哪些對話，由[帳號與角色](../reference/accounts.md#對話權限)決定。
- 這一頁不管記憶體上限。做法見[改記憶體上限](systemd.md#改記憶體上限)。

## 1. 用專屬帳號跑 serve

這個帳號只給 serve 用。它沒有密碼，也不能登入。照[用 systemd 安裝](systemd.md)裝好的，帳號已經建好，從第 3 步確認起。

1. 建帳號。不要用 root，也不要跟別的服務共用。

   ```bash
   sudo useradd --system --home-dir /var/lib/nexus-agent --shell /usr/sbin/nologin nexus-agent
   ```

2. 安裝目錄 `/opt/nexus-agent` 的擁有者不要設成這個帳號，它只要讀得到。serve 的工作目錄設成這個帳號自己的目錄，不要設在安裝目錄裡。
3. 確認帳號。

   ```bash
   ps -o user:32= -p "$(systemctl show -p MainPID --value nexus-agent)"   # nexus-agent
   getent passwd nexus-agent                                           # 最後一欄是 nologin 或 false
   sudo passwd -S nexus-agent                                          # 第二欄是 L 或 LK。NP 是空密碼，要改
   su - nexus-agent                                                    # 被拒，不給 shell
   sudo -u nexus-agent test -w /opt/nexus-agent/current || echo 唯讀   # 印「唯讀」
   ```

4. 之後在主機上跑 nexus-agent 的指令，都用這個帳號，並帶 serve 用的那個 `NEXUS_AGENT_HOME`。這包括 `plugin`、`--dump-config`、`nexus-account` 和 `nexus-label-backfill`。用別的帳號跑，寫出來的檔 serve 可能讀不到。例如建帳號：

   ```bash
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/account-cli.js add --id admin --role developer-admin
   ```

外掛清單的變更紀錄會記是誰改的，但那是自報的，不能當成身分證明。要追究責任，就管好誰能登入主機、誰能用 `sudo`。

## 2. 收好 home

home 是 `NEXUS_AGENT_HOME` 指的目錄。會話日誌、帳號、金鑰和所有人的附件都在裡面。照[用 systemd 安裝](systemd.md)裝好的，前兩步已經做好。

1. 設定 `NEXUS_AGENT_HOME`。不設的話，home 會是帳號家目錄底下的 `.nexus-agent`，而系統帳號可能沒有家目錄。
2. 先用 `0700` 建好 home。**serve 不會收緊已經存在的目錄**，建成 `0755` 就會一直是 `0755`。

   ```bash
   sudo install -d -m 0700 -o nexus-agent -g nexus-agent /var/lib/nexus-agent
   ```

3. 金鑰寫進受管憑證檔。擁有者是 serve 的帳號，權限 `chmod 600`。用 `sudo` 直接建的檔屬於 root，serve 讀不到。做法見[放金鑰](credentials.md)。不要放 `.env`，也不要放 serve 的啟動環境。serve 讀 `.env` 時不檢查權限。
4. 要加外掛，優先裝成套件，用套件名引用。要用檔案路徑引用的模組和 `--patch` 檔，放在 home 與工作區以外的專用目錄。檔案的擁有者要是 serve 的帳號。檔案和每一層上層目錄，群組與其他人都不能寫，否則 serve 起不來。
5. 確認權限。

   ```bash
   sudo stat -c '%U %a %n' /var/lib/nexus-agent   # nexus-agent 700 /var/lib/nexus-agent
   sudo find /var/lib/nexus-agent -path '/var/lib/nexus-agent/thread-roots/*/*' -prune -o \( ! -user nexus-agent -o -perm /077 \) -print   # 沒有輸出
   ```

   `find` 跳過每條對話的私有目錄裡面。模型在那裡建的檔用預設權限，外面那一層的 `0700` 會保護它們。
6. 看 serve 啟動時「會話日誌：」那一行，印的目錄要在這個 home 底下。

一個 home 只能給一台 serve 用。要跑兩台，就各給一個 `NEXUS_AGENT_HOME` 和 port。

### 起不來：home 已經有另一個 serve 在用

1. 照錯誤訊息裡的路徑查是誰在用。`serve.lock` 是空的，裡面沒有行程編號。

   ```bash
   sudo lsof /var/lib/nexus-agent/serve.lock
   ```

2. 停掉多的那一台，或替它換一個 `NEXUS_AGENT_HOME`。
3. 找不到別的 serve 時，等 2 秒再啟動一次。serve 出錯結束後馬上重啟，舊的那個可能還在收尾。

不用刪 `serve.lock`。serve 不管怎麼結束，鎖都會自動放開。

日誌出現 `[home 鎖] 這個平台拿不到 home 鎖，不擋第二個 serve` 時，這台主機擋不住第二台 serve，要自己確認只起一台。不是 Linux，或安裝目錄裡找不到 `native/nexus-sandbox-spawner`，就會這樣。

### 起不來：`thread-organization.json` 的格式認不得或權限太寬

這個檔記側欄的釘選與封存，裡面只有對話編號，沒有對話內容。serve 不會覆寫壞掉的檔。

1. 訊息說其他使用者讀得到時，照訊息跑 `chmod 600`，再啟動。
2. 訊息說格式認不得時，先把整個檔備份到別處。
3. 能修就修。不能修就刪掉它再啟動，**所有人的釘選與封存會清空**。

## 3. 放好工作區

`--workspace` 是所有對話共用的唯讀參考區。放進去的東西，每個人的模型都讀得到。新對話寫檔寫在 home 底下自己的目錄。

1. 工作區的擁有者設成 serve 的帳號，群組與其他人不能寫。
2. 只放每位使用者都可以讀的東西。
3. 工作區不要跟 home 重疊，也不要跟任何一份 `.env` 所在的目錄重疊。重疊的話 serve 起不來。
4. 確認。

   ```bash
   sudo find /srv/nexus-agent/workspace -perm /022 -print                    # 沒有輸出
   sudo find /srv/nexus-agent/workspace -type l -exec readlink -f {} +       # 落在工作區外的，模型讀不到
   realpath /srv/nexus-agent/workspace /var/lib/nexus-agent                  # 互不包含
   ```

   要讓模型讀到連結指的東西，就把檔案本身放進工作區。

## 4. 限制 serve 能連到哪裡

nexus-agent 本身不限制 serve 連到哪裡，權限組合也不管網路。要在主機的防火牆擋，免得有人從這台主機連進其他內部系統。

1. 列出 serve 要連的位址：
   - 模型端點，就是 `live-model` 那一列的 `baseUrl`。出廠是 `https://integrate.api.nvidia.com/v1`。
   - 走 HTTP 的 MCP server。
   - 遙測的收集器，開了遙測才要。它不經代理。
   - DNS 與本機（loopback）。
2. [設了代理](outbound-proxy.md)的話，模型端點和 MCP server 換成代理的位址。`NO_PROXY` 列的主機仍然直連，要留在清單上。
3. 在防火牆加出站規則。條件是 serve 的帳號，預設拒絕，只放行清單上的位址。nftables 用 `meta skuid`，iptables 用 `-m owner --uid-owner`。
4. 確認。最後一行證明規則只管 serve 的帳號，沒有封住整台主機。

   ```bash
   sudo -u nexus-agent curl -sS -m 5 -o /dev/null -w '%{http_code}\n' <模型端點的 baseUrl>   # 連得上
   sudo -u nexus-agent curl -sS -m 5 <清單外的內部位址>                                       # 連不上
   curl -sS -m 5 <清單外的內部位址>                                                          # 用別的帳號跑，不受影響
   ```

不要用 systemd 的 `IPAddressDeny=` 代替。它只管 systemd 單元裡的行程，上面用 `sudo -u` 跑的確認量不到它。

## 5. 圍住用 stdio 起的 MCP server

MCP server 是你接上的外部程式。serve 會從它的環境拿掉名字像憑證的變數和 `NEXUS_*`，但不限制它讀哪些檔、連哪裡。[檔案圍堵](../internals/sandbox.md#兩層各擋什麼)也管不到它。

核准管的是一次呼叫送不送出去。這一節管的是 server 碰得到什麼。兩件都要做。

**接上之前先確認**：同一台 server 由所有使用者共用一條連線，server 記在連線上的狀態會跨人共用。有這種狀態的 server，要先自己隔開。

建議放進 rootless 容器，檔案和網路都限制得住。不能用容器時，改用[另一個帳號](#不能用容器時換一個帳號)。不用連網的 server，也可以改在 MCP 那一列寫 `connection.sandbox`，它會擋住檔案和網路，見[讓 MCP server 跑在沙箱裡](permissions.md#讓-mcp-server-跑在沙箱裡)。

### 放進 rootless 容器

1. 替 serve 的帳號設 `subuid` 和 `subgid`。

   ```bash
   sudo usermod --add-subuids <起>-<迄> --add-subgids <起>-<迄> nexus-agent
   ```

   不要把 serve 的帳號加進有特權的容器群組，例如 `docker`。
2. 替 podman 建自己的 `HOME`，跟 nexus-agent 的 home 分開。podman 會在 `HOME` 底下存映像，放在一起的話，第 2 節的 `find` 會列出幾萬筆檔。

   ```bash
   sudo install -d -m 0700 -o nexus-agent -g nexus-agent /var/lib/nexus-agent-podman
   ```

3. 從內網的映像庫拉固定版本的映像。

   ```bash
   sudo -u nexus-agent env HOME=/var/lib/nexus-agent-podman podman pull <映像>
   ```

   沒有映像庫時，改用 `podman load -i <檔>` 載入。那個檔要讓 serve 的帳號讀得到。

   每個 podman 指令都要帶這個 `HOME`。不帶的話，看到的是另一份空的儲存，還會在 nexus-agent 的 home 裡留下新目錄。
4. 在 serve 的 `--patch` 檔加一列。

<!-- mcp-container-example:begin（harness/apps/harness/src/operations-mcp-container.test.ts 讀這一段，改了要一起過） -->
```yaml
- insert:
    - id: mcp-crm
      name: '@nexus/plugin-mcp'
      config:
        serverName: crm
        connection:
          transport: stdio
          command: podman
          env:
            HOME: /var/lib/nexus-agent-podman
          args:
            - run
            - --rm
            - -i
            - --network=none
            - --read-only
            - --cap-drop=ALL
            - --security-opt=no-new-privileges
            - --http-proxy=false
            - -e
            - LANG
            - registry.example.internal/mcp-crm:1.0.0
```
<!-- mcp-container-example:end -->

   - `--rm` 和 `-i` 一定要有。不要加 `-t`，加了之後 server 讀不到乾淨的輸入。
   - `--rm` 只在 server 結束時清掉容器，所以 server 要在標準輸入關掉時自己結束。
   - `--network=none` 給不用網路的 server。要連內部系統的，改成只通到那個系統的容器網路。防火牆也要放行那個系統，見第 4 節。
   - 容器只拿得到 `-e` 點名的環境變數。`-e LANG` 只是示範寫法。
   - `--http-proxy=false` 不讓 podman 把代理設定帶進容器，代理網址裡可能有密碼。server 要用代理時，用 `-e` 點名。
   - server 要憑證的話，做法見[把憑證交給 MCP server](#把憑證交給-mcp-server)。

5. 重啟 serve。

   ```bash
   sudo systemctl restart nexus-agent
   ```

6. 確認。
   - 伺服器日誌沒有報這一列。`--dump-config` 不載入外掛，看不出這一列的錯。
   - 在對話裡叫得動它的工具。沒寫 `approval` 時，每次呼叫都要先在畫面上按允許。
   - 容器裡連不出去，`env | grep -i proxy` 沒有輸出，或只有你用 `-e` 點名的。
   - 停掉 serve 之後，沒有留下容器：

     ```bash
     sudo -u nexus-agent env HOME=/var/lib/nexus-agent-podman podman ps -a
     ```

一列就是一個容器，不管開了幾條對話。對話關掉時容器還在，serve 停掉才收。改了這一列的設定，要重啟 serve 才會用新的。

### 不能用容器時，換一個帳號

這個做法只限制得住檔案，還會讓 serve 的帳號多一條 `sudo` 權限。

1. 替 server 建一個專屬帳號。
2. 加一條 `NOPASSWD` 的 sudoers 規則，只准 serve 的帳號用那個帳號跑那一支程式。
3. server 要用的環境變數，在 sudoers 點名保留。沒點名的到不了 server。代理要這樣寫：

   ```text
   Defaults:nexus-agent env_keep += "HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy NODE_USE_ENV_PROXY"
   ```

4. 在 MCP 那一列寫 `command: sudo` 和 `args: ['-n', '-u', '<server 的帳號>', '<server 的絕對路徑>']`。少了 `-n` 會卡在問密碼。
5. 在防火牆替 server 的帳號另外加規則。第 4 節的規則只管 serve 的帳號，管不到它。
6. 重啟 serve，再確認叫得動它的工具。

### 把憑證交給 MCP server

後端只看得到這一把憑證，分不出是哪位使用者在查。這把憑證看得到的資料，每個能用這台 serve 的人都查得到。**所以憑證的權限只能開到所有使用者都可以看的範圍。**

1. 把值寫進受管憑證檔 `<home>/.credentials.yaml`。擁有者是 serve 的帳號，權限是 `chmod 600`。檔還不在時，用那個帳號建：

   ```bash
   sudo -u nexus-agent install -m 600 /dev/null /var/lib/nexus-agent/.credentials.yaml
   sudo -u nexus-agent "${EDITOR:-vi}" /var/lib/nexus-agent/.credentials.yaml
   ```

   內容長這樣：

   ```yaml
   version: 1
   refs:
     CRM_API_TOKEN: <值>
   ```

   出貨的部署只從這個檔找 MCP 的憑證，不看啟動環境和 `.env`。

2. MCP 那一列只寫憑證的名字。用 stdio 的寫在 `env`：

   ```yaml
   connection:
     transport: stdio
     command: podman
     env:
       HOME: /var/lib/nexus-agent-podman
       CRM_TOKEN: { credential: CRM_API_TOKEN }
     args: [run, --rm, -i, -e, CRM_TOKEN, <其餘旗標>, <映像>]
   ```

   容器要用 `-e CRM_TOKEN` 點名才拿得到。走 HTTP 的寫在 `headers`，`prefix` 會接在值前面：

   ```yaml
   connection:
     transport: http
     url: https://crm.example.internal/mcp
     headers:
       Authorization: { credential: CRM_API_TOKEN, prefix: 'Bearer ' }
   ```

3. 重啟 serve，開一條新對話，確認工具叫得動。

**換值**：改受管憑證檔就好，之後的新對話會用新值。開著的對話照舊用舊值，舊的連線留到 serve 重啟。`per-thread` 的對話裡還沒連上的 server 例外，下一次提問就用新值，見[開對話時沒連上](../reference/mcp-tools.md#開對話時沒連上)。要讓舊值馬上沒人用，就重啟 serve。

改壞受管憑證檔不會讓舊值失效。serve 讀成功過之後，檔案的格式或權限才壞掉，會繼續用上一份可用的內容，並印一次 `credentials: 重載失敗` 警告。改完要看日誌有沒有這一行。

值有這些限制。不合的那一列連不上，日誌會寫是哪一把，不會寫出值。

- 頭尾的空白和換行會自動拿掉。拿掉之後不能是空的，至少要 8 個字元。
- 放在 `env` 的不能有 NUL。中間的空白和中文可以。
- 放在 `headers` 的只能是 tab、可列印的 ASCII 和 0x80 到 0xFF 的字元。換行和中文不行。

**連不上時**，serve 照樣起來，只是那一列沒有工具。照下面查：

1. 看伺服器日誌。`憑證 <名字> 不在受管憑證檔裡` 是名字寫錯，或值放在別的地方。
2. 每一列 MCP 都連不上時，檢查受管憑證檔的格式和權限。serve 啟動後還沒讀成功過，檔案就壞了，連沒用到憑證的那幾列也會連不上。
3. 修好之後開一條新對話。
4. 那一列寫了 `failOnStartupError: true`，新對話還是沒有工具時，重啟 serve。`single` 行程模型下，啟動時就失敗的這種列不會再試。

不是出貨設定的部署，找憑證的順序不同：

- `single`，或關掉組合模式的 `per-thread`，先找受管憑證檔，再找啟動環境。帶了 `--live` 才會再找兩份 `.env`。
- 命令列工具不讀受管憑證檔，只看啟動環境。帶了 `--live` 才會再找 `.env`。

## 6. 選使用者怎麼連進來

serve 預設只聽 `127.0.0.1:8787`，別台電腦連不到。同一台主機的其他帳號連得到這個 port，要登入才能用。

| 做法 | 什麼時候用 | 怎麼做 |
| --- | --- | --- |
| 反向代理 | 要用網域名稱，或要嵌進別的系統 | [放在反向代理後面](reverse-proxy.md) |
| 直接綁內網位址 | 不想架代理，內網有自己的 CA | [直接綁內網位址](#直接綁內網位址) |
| SSH 轉 port | 只有少數人用，每個人都有主機帳號 | [用 SSH 轉 port](#用-ssh-轉-port) |

不管用哪一種：

1. 每個人各用一個帳號，不要共用。建帳號見[管理帳號](accounts.md)。還沒有帳號之前，沒有人登得進去。
2. serve 的輸出只讓管理者讀得到。輸出不含憑證，但有路徑和錯誤訊息。

serve 沒在跑的時候，同一台主機的別的帳號可以先佔住同一個 port，收到瀏覽器送來的 cookie。帳號登入的 cookie 對重開的 serve 無效；嵌入用的 cookie 到期前仍然有效。懷疑被收走時，照[強制登出所有人](#強制登出所有人)換掉密鑰。

### 直接綁內網位址

serve 自己走 HTTPS，使用者開 `https://<主機 IP>:<port>`。

1. 請內網的 CA 簽一張憑證。憑證的 SAN 要有使用者在網址列打的 IP 或名字，不然瀏覽器會擋。serve 不會自己產生憑證，也不會續期。
2. 把憑證鏈和私鑰放在 serve 的帳號讀得到的地方，都是 PEM 格式。私鑰不能加密。例如放在 root 擁有、serve 的群組讀得到的目錄：

   ```bash
   sudo install -d -m 0750 -o root -g nexus-agent /etc/nexus-agent/tls
   sudo install -m 0640 -o root -g nexus-agent server-chain.pem server-key.pem /etc/nexus-agent/tls/
   ```

3. 改 serve 的啟動指令。用 systemd 的，把 `ExecStart` 結尾的 `--port 8787` 換成 `--host`、`--port` 和兩個 `--tls-*` 旗標，前面的 `node` 與 `serve.js` 路徑不動，原本有的其他旗標（例如 `--patch`）留著。原本走反向代理的，拿掉 `--unix-socket` 和 `--socket-group`，不然 serve 起不來，`--public-url` 也拿掉。整組旗標長這樣：

   ```bash
   serve --host 10.0.0.7 --port 8787 \
         --tls-cert /etc/nexus-agent/tls/server-chain.pem --tls-key /etc/nexus-agent/tls/server-key.pem \
         --live --workspace /srv/nexus-agent/workspace
   ```

   `--host` 只收一個具體的 IP。使用者要用名字連，就再加 `--trusted-host <名字>`。各旗標的規則見[監聽的旗標](../reference/http.md#監聽的旗標)。
4. 在防火牆只放行需要的內網段連這個 port。`--host` 只決定綁哪一張網卡，不管誰連得到。
5. 重啟 serve，再確認。用 systemd 的，改過單元檔要先 `daemon-reload`，不然 systemd 照舊的單元起。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl restart nexus-agent
   curl --cacert <內網 CA 的根憑證> -sS -o /dev/null -w '%{http_code}\n' https://10.0.0.7:8787/   # 303：轉到登入頁
   curl --cacert <內網 CA 的根憑證> https://10.0.0.7:8787/livez                                       # ok
   ```

換憑證要重啟 serve。沒有把 HTTP 轉到 HTTPS 的功能，使用者要自己打 `https://`。

憑證讀不到、是空檔、壞掉，或跟私鑰不成對，serve 就起不來。錯誤訊息會寫是哪個檔。它不會改走沒加密的 HTTP。

### 用 SSH 轉 port

使用者這樣連：

1. 在自己的電腦執行。

   ```bash
   ssh -N -L 8787:127.0.0.1:8787 <帳號>@<主機>
   ```

2. 用瀏覽器開 serve 印出的網址，用 nexus-agent 的帳號登入。

管理者要把只為了連 serve 而開的主機帳號收窄，讓它只能轉這一個 port：

1. 在 `sshd_config` 加這一段。

   ```text
   Match User <帳號>
       AllowTcpForwarding local
       PermitOpen 127.0.0.1:8787
       AllowStreamLocalForwarding no
       PermitTTY no
       ForceCommand /usr/sbin/nologin
       X11Forwarding no
       AllowAgentForwarding no
       PermitTunnel no
       ClientAliveInterval 15
       ClientAliveCountMax 3
   ```

   - `PermitOpen` 逐字比對。使用者的指令寫成 `localhost:8787` 會被拒。
   - `PermitTTY no` 擋不住直接執行指令，所以要有 `ForceCommand`。只把帳號的 shell 改成 nologin 也不夠，擋不住 sftp。
   - 最後兩行讓 sshd 收掉斷在半路的連線，例如筆電闔上。不設的話，這種連線可能留好幾個小時，[退回 SSE](../reference/http.md#下行連線) 的對話也要等它斷了才收得掉。數字可以改。
2. 重新載入 sshd。
3. 確認。

   ```bash
   sudo ss -ltnp | grep 8787                      # 只有 127.0.0.1:8787
   ssh -N -L 8787:127.0.0.1:8787 <帳號>@<主機>    # 連得上，網頁打得開
   ssh <帳號>@<主機>                              # 拿不到 shell
   ssh <帳號>@<主機> id                           # 失敗
   ssh -N -L 9999:127.0.0.1:22 <帳號>@<主機>      # 連本機的 9999 會被切斷
   ssh -N -L 9998:/tmp/x.sock <帳號>@<主機>       # 連本機的 9998 會被切斷。/tmp/x.sock 換成主機上真有的 socket
   echo ls | sftp <帳號>@<主機>                   # 失敗
   ```

不再用這個主機帳號時，先停用它（`sudo usermod --expiredate 1 <帳號>`），再拿掉 `Match User` 那一段；順序反過來，這個帳號會有一段時間不受限，可能拿得到 shell。

使用者也可以在自己的 `~/.ssh/config` 設 `ServerAliveInterval`，斷線會更早發現。

## 7. 不要開放全權模式

權限組合出廠只有 `read-only` 和 `workspace-write`。加回 `danger-full-access` 之後，登入的每個人都能把自己的對話切成全權。

1. `--patch` 檔裡，不要在 `permission-presets` 的 `presets` 加回 `danger-full-access`。
2. 啟動 serve 時不要帶 `--sandbox danger-full-access`。
3. 確認。在對話裡打 `/permission`，「切得過去的」只有 `read-only` 和 `workspace-write`。打 `/permission danger-full-access`，會回「認不得」。

模型還是可以請使用者放寬一次寫檔。使用者同意之後，只有那一個檔的下一次變更算數，最多放寬到 `workspace-write`，到不了全權。

## 強制登出所有人

重啟 serve 只會登出用帳號登入的人，他們的登入狀態在 serve 的記憶體裡。**嵌入元件（`<nexus-chat>`）的 cookie 重啟後仍然有效**，它靠 `<home>/browser-session.json` 的密鑰簽章，到期才失效。期限是 `embed-login` 的 `cookieMaxAgeSeconds`，出廠 900 秒，最多 86400。

沒有嵌入別的系統時，重啟 serve 就好。

有嵌入，或懷疑簽章密鑰外洩時，停掉 serve、刪掉密鑰、再啟動。所有 cookie 一起失效。

用 systemd 的：

```bash
sudo systemctl stop nexus-agent
sudo rm /var/lib/nexus-agent/browser-session.json
sudo systemctl start nexus-agent
```

用 Docker 的，把 `nexus-home` 換成你掛在 home 的 volume 名或主機目錄，`nexus-agent:0.8.0` 換成你的映像標籤。`rm` 那一行失敗就不要往下做：密鑰還沒刪掉，照樣啟動的話，嵌入元件的舊 cookie 仍然有效。

```bash
docker stop -t 45 nexus-agent
docker run --rm -v nexus-home:/var/lib/nexus-agent --entrypoint rm nexus-agent:0.8.0 /var/lib/nexus-agent/browser-session.json
docker start nexus-agent
```

serve 啟動時會產生新的密鑰。對方系統仍然認得的使用者，可以再換一張登入票進來。要擋某一位嵌入使用者，從身分對應表[拿掉那一筆](embed-login.md#加一個人或拿掉一個人)，不用重啟。

serve 起不來，訊息說這個檔其他使用者讀得到時，照訊息跑 `chmod 600`。
