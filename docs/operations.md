# 操作指南

跑起來之後會撞到的事：圍堵、會話日誌、瀏覽器會話的安全約束、執行上限、評測。
怎麼安裝與怎麼起一條 agent 見 [README.md](../README.md)；提交規則見 [contributing.md](development/contributing.md)。

## 檔案圍堵

步驟見[管理檔案權限與核准](operations/permissions.md)，數值見[權限查閱表](reference/permissions.md)，原理見[檔案圍堵與沙箱怎麼運作](internals/sandbox.md)。

## 多人共用主機的部署清單

[#1678](https://github.com/DemianLi/nexus-agent/issues/1678)。這一節給要把 serve 架在多人共用主機上的管理者，照下面七條做。
**這一節全是部署層的防護，程式碼這一層不提供 OS 級隔離**。serve 起的每個子行程（git、`rg`、以 stdio 起的 MCP server）都跟 serve 用同一個 OS 帳號；
程式碼裡沒有任何切換帳號的地方。檔案 fence 與權限組合是政策圍欄，不是隔離
（見〈檔案圍堵〉的〈這道 fence 管不到的〉）。
行程的記憶體上限也屬於部署層，但不在這七條裡：`MemoryMax` 與 `--max-old-space-size` 要成對設定（[#1767](https://github.com/DemianLi/nexus-agent/issues/1767)），見〈[用 systemd 常駐](#用-systemd-常駐)〉的「記憶體上限」那一條。
**按人隔離不在這一節**。同一個 serve 帳號底下，OS 層分不開網頁上的使用者。應用層的按人隔離是 [#1428](https://github.com/DemianLi/nexus-agent/issues/1428) 的事。

部署的形狀是**一台 serve、一個專屬帳號、多人經瀏覽器共用**。帳號名沿用〈用 systemd 常駐〉的 `nexus-agent`，安裝用 Release 的 tar.gz。每一條都寫「做什麼、為什麼、怎麼確認」。
建法在別處已經寫過的（第 1、2、3 條的前半），這裡只連過去、補怎麼確認，不重抄。下面的指令以 Linux 為準（Debian／Ubuntu 的 `useradd`、GNU `find`）；其他發行版請換成對應的指令。

### 1. serve 用專屬、不能登入的帳號

**做什麼**

- 建一個系統帳號。它沒有密碼、沒有登入 shell，不跟別的服務或人共用。用 systemd 的話，〈用 systemd 常駐〉的第一個指令與 `User=` 已經做到；不用 systemd 的部署，要自己做到同等條件。
- serve、`plugin` 寫入口、`--dump-config`、建帳號的 `nexus-account`（tar.gz 裡是 `lib/account-cli.js`）、補標的 `nexus-label-backfill`（`lib/label-backfill-cli.js`），都以這個帳號的身分執行（`sudo -u nexus-agent …`），並帶 serve 用的那個 `NEXUS_AGENT_HOME`。以別的帳號執行，寫出來的檔擁有者就不是它。
- 不以 root 執行。
- 程式碼與安裝目錄的擁有者不是它，它只能讀。
- serve 的工作目錄指到它自己擁有的目錄（systemd 範本是 home），不指到安裝樹。

**為什麼**

- serve 起的子行程都跟它同一個帳號。home 的 `0600`／`0700` 只擋得住別的帳號，所以這個帳號只做這一件事。
- 用套件名引用的插件不檢查權限，因為它們跟出貨的 `cordis.yml` 在同一條邊界上（〈plugin 清單〉）。這個前提要求 serve 帳號改不了安裝樹。
- 第 4 條的出口限制要以帳號為條件，所以要先有專屬帳號。
- 變更紀錄記的操作者是有效帳號加上 `SUDO_USER`（〈後台改清單〉）。這是自報的，不是身分認證。要能追究責任，靠的是主機本身的存取控制：誰能登入、誰能 `sudo`。另設安裝帳號與它的 sudo 規則屬於 [#1428](https://github.com/DemianLi/nexus-agent/issues/1428)，這一條不寫。

**怎麼確認**

```bash
ps -o user:32= -p "$(systemctl show -p MainPID --value nexus-agent)"   # nexus-agent（user:32 才不會把長帳號名截成 8 個字）
getent passwd nexus-agent                                           # 最後一欄是 nologin 或 false
sudo passwd -S nexus-agent                                          # 第二欄是 L（鎖住；RHEL 系印 LK）。NP 是空密碼，不算
su - nexus-agent                                                    # 被拒，不給 shell
sudo -u nexus-agent test -w /opt/nexus-agent/current || echo 唯讀   # 印「唯讀」
```

### 2. harness home 的擁有者與權限

**做什麼**

- 明確設定 `NEXUS_AGENT_HOME`，指到 serve 帳號擁有、留得住的位置。系統帳號可能沒有家目錄；不設的話，home 會落在 `homedir()` 底下的 `.nexus-agent`。
- 先以 `0700` 建好 home，擁有者是 serve 帳號。**serve 不會收緊已經存在的目錄**：它只在自己新建目錄時給 `0700`，不對 home 本身 `chmod`。預先建成 `0755` 的 home 會一直是 `0755`。
- 用 systemd 的話，前兩點〈用 systemd 常駐〉已經做到（`install -d -m 0700`、`StateDirectoryMode=0700`、`Environment=NEXUS_AGENT_HOME=`）；不用 systemd 的部署要自己做到。
- key 放受管憑證檔，並 `chmod 600`（〈金鑰放哪裡〉）。不放 `.env`，也不放 serve 的啟動環境。**兩份 `.env` 讀的時候不查權限**；受管檔，以及瀏覽器會話簽章、設定雜湊這類密鑰檔才查。
- 要加插件，優先裝成套件、用套件名引用，走 serve 帳號只能讀的安裝樹。改用檔案路徑 `insert` 的模組與 patch 檔，擁有者要是 serve 帳號，群組與其他人不可寫，每一層上層目錄也不可寫（〈plugin 清單〉）。
  這些檔放在 home 與工作區以外的專用目錄，只在維護時由管理者改。

**為什麼**

- home 底下有會話日誌、帳號簿（含密碼雜湊）、瀏覽器會話簽章鍵、設定雜湊鍵、受管憑證、所有人的附件，以及每條對話的私有可寫根（`thread-roots/`）。完整的清單見〈升級與回滾〉的〈home 底下有什麼〉。
- 同一個帳號底下的 `0700` 分不開人（見上面第 1 條）。它擋的是同一台主機上的其他帳號。
- 受管檔優先於啟動環境裡同名的 key。從舊版升上來的遷移，見〈[金鑰放哪裡](#金鑰放哪裡)〉的「從舊版升上來的遷移」那一條。

**怎麼確認**

```bash
sudo stat -c '%U %a %n' /var/lib/nexus-agent                                        # nexus-agent 700 /var/lib/nexus-agent
sudo find /var/lib/nexus-agent -path '/var/lib/nexus-agent/thread-roots/*/*' -prune -o \( ! -user nexus-agent -o -perm /077 \) -print   # 沒有輸出
```

`-path … -prune` 把每條對話私有根**裡面**的東西排除在外。serve 只替私有根本身（`thread-roots/` 與 `thread-<雜湊>/` 兩層）設 `0700`。
模型在根裡建的巢狀目錄是 `0755`，檔案用預設 mode。不排除的話，只要有人讓模型寫過巢狀路徑，這條 `find` 就會列出它們。
那些內容受上一層的 `0700` 保護。私有根本身的擁有者或 mode 不對，仍然會被列出來。
serve 啟動時「會話日誌：」那一行印的目錄，要在這個 home 底下。

### 3. 工作區的擁有者與權限，與 home 分開

**做什麼**

- serve 上的 `--workspace` 是所有對話共用的唯讀參考區。模型的可寫根在 home 底下（〈serve：每條 thread 一個私有可寫根〉），所以這一條管的是「放什麼進去」。
- 擁有者是 serve 帳號（〈用 systemd 常駐〉已經 `chown`），群組與其他人不可寫。
- 只放這台 serve 的每位使用者都可以讀的東西。
- 工作區不跟 home 重疊，也不跟任何一份 `.env` 的所在目錄重疊。serve 啟動時已經會擋（〈serve：key 與 home 不能跟工作區重疊〉），這裡不重述規則。

**為什麼**

- 共用區裡的東西，每個人的模型都讀得到。放進去等於對所有使用者公開。

**怎麼確認**

```bash
sudo find /srv/nexus-agent/workspace -perm /022 -print                                # 沒有輸出
sudo find /srv/nexus-agent/workspace -type l -exec readlink -f {} +                   # 落在工作區外的，模型讀不到；要它讀見 v0.7.0 標籤的升級指南 v0.5.19/read-outward-symlinks-refused
realpath /srv/nexus-agent/workspace /var/lib/nexus-agent                              # 互不包含
```

### 4. 主機層的出口控制

**做什麼**

以 serve 帳號為條件，預設拒絕出站，只放行下面這些：

- 模型端點，也就是 `live-model` 那一列的 `baseUrl`（出廠是 `https://integrate.api.nvidia.com/v1`；指到公司內部閘道的話，就放行那個閘道）；
- 設了代理時，只放行代理（〈經代理連外〉）；
- HTTP 傳輸的 MCP server；
- 開了遙測時的 OTLP 收集器（它直連，不經代理）；
- DNS 與 loopback。

寫法是以帳號為條件的主機防火牆出站規則：nftables 用 `meta skuid`，iptables 用 `-m owner --uid-owner`。
systemd 的 `IPAddressDeny=`／`IPAddressAllow=` 限制的是單元的 cgroup。用 `sudo -u nexus-agent curl` 起的行程不在那個單元裡，下面的確認量不到它，所以這一條不採用它。
文件不給完整規則。名單內容每家不同，寫錯發行版的規則比不寫更糟。在容器裡跑的 MCP server 的網路，由第 5 條管。

**為什麼**

- 內網的重點是防止橫向打到其他內部系統，不是斷外網。
- 程式碼這一層沒有網路圍欄：三組權限組合不涵蓋網路（〈這道 fence 管不到的〉第 3 條）。

**怎麼確認**

```bash
sudo -u nexus-agent curl -sS -m 5 -o /dev/null -w '%{http_code}\n' <模型端點的 baseUrl>   # 連得上
sudo -u nexus-agent curl -sS -m 5 <名單外的內部位址>                                       # 連不上
curl -sS -m 5 <名單外的內部位址>                                                          # 用別的帳號跑，結果不受這條規則影響
```

最後一行證明規則是以帳號為條件，不是整台機器一起封。

### 5. MCP stdio server 怎麼圍起來

以 stdio 起的 MCP server 是部署方接上的任意程式，**不在 fence 底下**（〈這道 fence 管不到的〉第 2 條）。
它的環境有清洗：名字像憑證的變數與 `NEXUS_*` 會拿掉。但檔案系統與網路不受限。要圍它，只能從啟動它的方式下手。

**做什麼**

以 rootless 容器為主，另一個帳號為備案。實機驗證的範圍見這一條最後的〈驗過什麼〉；請照下面「怎麼確認」自己驗過再上線。

容器的形狀寫在 patch 檔裡，用 `insert` 加一列 MCP；起法見〈用 systemd 常駐〉。`--dump-config` 不載 plugin，驗不到這一列的欄位；載不載得進來，要看 serve 起動後的快照。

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

- **`-i` 一定要給**：stdio 走的就是容器的標準輸入輸出。**不要加 `-t`**：配了 pty，stdio 就不是乾淨的 pipe。
- **`--rm` 一定要給**：stdin 關掉時，server 要自己結束（〈會話日誌〉停 serve 那一段），容器跟著清掉。
- **網路**：上面寫的是 `--network=none`，給不需要網路的 server 用。要連內部系統的，改成只通到那個系統的容器網路，並把那個系統也放進第 4 條的名單。
- **環境變數**：先到 `podman` 這個行程（清洗過的父環境加上 `connection.env`）。容器只拿得到 `-e NAME` 點名的變數。
  podman 預設把代理變數傳進容器（`--http-proxy` 預設開），而代理網址可能帶帳密，所以範例加了 `--http-proxy=false`；要代理就用 `-e` 明寫。範例的 `LANG` 只是示範 `-e` 怎麼用。
- **憑證**：範例不放憑證。需要憑證的 server，值放受管憑證檔，設定只寫憑證名，見這一條最後的〈MCP server 要的憑證〉。用容器時，記得在 `args` 用 `-e <變數名>` 點名，值才到得了容器裡。
- **映像**：寫固定版本，從內網映像庫拉。
- **rootless**：serve 帳號要配 `subuid`／`subgid`（`usermod --add-subuids … --add-subgids …`）。
  - **podman 的 `HOME` 要跟 harness home 分開**。rootless 的映像與容器儲存預設落在 `$HOME` 底下。放進 harness home 的話，第 2 條的 `find` 會掃出幾萬筆不是 `0700` 的檔（實測 3.7 萬筆、1.2G）。
    所以範例用 `connection.env` 給 `podman` 一個專用的 `HOME`（`/var/lib/nexus-agent-podman`，擁有者是 serve 帳號、`0700`）。
  - 載映像、`podman ps -a` 這類管理指令也要帶同一個 `HOME`：`sudo -u nexus-agent env HOME=/var/lib/nexus-agent-podman podman pull <映像>`（或 `podman load -i <檔>`）。
    不帶的話，讀到的是另一份空的儲存，查殘留永遠是空的，還會在 harness home 底下新建 `.local`、`.config`。
  - runtime 目錄不用另外給。系統服務沒有 user session，也沒有 `XDG_RUNTIME_DIR`；實測 podman 照樣跑，runtime 檔落在 `/tmp/containers-user-<uid>` 與 `/tmp/podman-run-<uid>`（擁有者是 serve 帳號、`0700`）。
  - **不要為了這一條把 serve 帳號加進有特權的容器群組**，那會推翻第 1 條。請用 rootless 的執行環境。
- **容器的數量**：serve 上一列 stdio 的 MCP 就是一個容器，不管開了幾條對話。對話被逐出或關掉時不收它，serve 收掉時才收。
  改了那一列的設定：組合模式開著（Linux 出貨）時要重起 serve 才連到新的一份，重起之前新對話照舊連啟動時那一份；組合模式關著時新對話會連到新的一份，開著的對話照舊用舊的，舊的一份留到重啟（〈plugin 清單〉的 MCP 連線那一條）。
- **必要的一步**：同一台 server 由所有使用者共用一條連線，server 記在連線上的狀態會跨人共用。接上之前，先確認那台 server 沒有連線層級的狀態；有的話，自己把 server 隔開。

另一個帳號的形狀：`command: sudo`，`args: ['-n', '-u', '<server 專屬帳號>', '<server 的絕對路徑>']`。
配一條 `NOPASSWD` 的 sudoers 規則，只准 serve 帳號以那個帳號跑那一支程式（`-n` 才不會卡在問密碼）。
sudo 預設會重設環境，所以代理與 `connection.env` 的變數到不了 server。要在 sudoers 點名保留，例如 `Defaults:nexus-agent env_keep += "HTTPS_PROXY HTTP_PROXY NO_PROXY https_proxy http_proxy no_proxy NODE_USE_ENV_PROXY"`。
serve 替子行程補的是 `NODE_USE_ENV_PROXY=1` 加上代理變數，大小寫都可能出現。沒點名的變數不會傳到 server。
這個做法給 serve 帳號多一條 sudo 權限。網路也要另外按**那個帳號**限制：第 4 條的規則以 serve 帳號為條件，server 專屬帳號不在它的範圍裡，要自己再補一條。

**為什麼**

容器同時限得住檔案與網路。換帳號只限得住檔案，網路要另外按帳號限。
不論哪一種，MCP 的核准（〈plugin 清單〉的「MCP 的工具預設都要人核准」）管的是「這一次呼叫送不送出去」；這一條管的是「server 這個行程碰得到什麼」。兩者互補。

**怎麼確認**

- 照範例掛上之後，serve 起動時不報這一列，工具列得出來、叫得動（沒寫 `approval` 時整台都問，要先在畫面上按允許）。
- serve 正常停、強制停之後，`sudo -u nexus-agent env HOME=/var/lib/nexus-agent-podman podman ps -a` 都沒有殘留（要帶那個 `HOME`，原因見上面「rootless」）。
- 用 `--network=none` 時，容器裡連不出去；容器裡 `env | grep -i proxy` 沒有輸出（或只有 `-e` 明寫的）。

**驗過什麼**

在 Linux 容器（Debian bookworm、podman 4.3.1、nftables、OpenSSH 9.2）裡，用上面的範例 YAML 照這條的作法跑過一輪。那個環境沒有 systemd，serve 以 `sudo -u nexus-agent` 直接起：

- 範例 YAML 原樣經 patch 載入（只把映像名換成實驗室建的那個）。serve 的 MCP 快照出現 `mcp-crm` 這一列，容器是 `Up`。
  沒寫 `approval`，所以叫工具時 serve 發出核准請求。從連線端答「允許」之後，`mcp__crm__fetch_release_note` 回 `isError: false` 與工具的內容；日誌裡有 `approval/asked` 與 `approval/decided`（`allowed-once`）。
- 送 `SIGTERM` 與對 serve 送 `SIGKILL` 之後，帶專用 `HOME` 的 `podman ps -a` 都是空的（server 在 stdin 關掉時自己結束）。不帶 `HOME` 的那條也是空的，所以它證明不了任何事。
- `--network=none`：容器內連 `10.77.0.2` 得到 `ENETUNREACH`，預設網路連得上。預設的 podman 把 `HTTP_PROXY` 傳進容器（1 行），加 `--http-proxy=false` 之後是 0 行。
- 備案：`sudo -n -u <專屬帳號> <node> <server>` 配 `NOPASSWD` 規則，server 起得來、`initialize` 有回應；規則之外的程式被拒（`a password is required`）。
  server 看到的 `USER` 是專屬帳號。有 `env_keep` 才收得到點名的代理變數，其他沒點名的變數收不到。專屬帳號不受第 4 條「以 serve 帳號為條件」的規則限制（實測連得到名單外的位址）。
- 這次的環境限制：
  - 容器裡再起容器用不了 overlay，實驗把儲存驅動設成 `vfs`（範例裡的旗標沒變）。
  - 備案只驗到 sudo 這一層，沒有經 serve 叫過工具。
  - 沒有 systemd，所以 systemd 單元底下的 runtime 目錄，以及 `ps -o user:32= -p $(systemctl show …)` 這種寫法，都沒有在這個環境跑過。
  - `MemoryMax` 對容器的效果沒量。

#### MCP server 要的憑證

[#1989](https://github.com/DemianLi/nexus-agent/issues/1989)。值放受管憑證檔（`<home>/.credentials.yaml`，格式與 `chmod 600` 的要求見〈金鑰放哪裡〉），MCP 那一列只寫憑證名。
stdio 寫在 `connection.env`，HTTP 寫在 `connection.headers`；`prefix` 會接在值前面：

```yaml
# <home>/.credentials.yaml（chmod 600）
version: 1
refs:
  CRM_API_TOKEN: <值>
```

```yaml
# patch 檔裡那一列的 config
connection:
  transport: stdio
  command: podman
  env:
    CRM_TOKEN: { credential: CRM_API_TOKEN }   # 子行程看到的是 CRM_TOKEN=<值>
  args: [run, --rm, -i, -e, CRM_TOKEN, …]       # 容器要 -e 點名才拿得到
# HTTP 的寫法：
#   headers:
#     Authorization: { credential: CRM_API_TOKEN, prefix: 'Bearer ' }
```

- **找值**：請放受管檔。
  - **組合模式**（Linux 出貨的 `per-thread`，見〈行程模型：`single` 與 `per-thread`〉）：憑證由宿主代入，**只讀受管檔，不讀啟動環境與 `.env`**。值只放在啟動環境（例如 systemd 的 `Environment=`）或 `.env` 的，那一列連不上，訊息含「憑證 <名字> 不在受管憑證檔裡（宿主只讀受管檔，不讀環境變數）」。
  - `single` 與組合模式關著的 `per-thread`：跟模型 key 一樣，serve 先找受管檔，找不到才往下一層找（〈金鑰放哪裡〉）。沒帶 `--live` 時只有受管檔與啟動環境兩層；`.env` 那兩層要帶 `--live` 才看。
- **值長什麼樣才代入**（[#2667](https://github.com/DemianLi/nexus-agent/issues/2667)）：規則比模型 key 寬，因為這裡也會放資料庫密碼這類值。
  - 頭尾的空白、換行會**直接修掉，不另外警告**（YAML 用 `|` 寫的值會帶到尾端換行）。修完是空的就拒收。
  - `connection.env`：另外只擋 NUL。中間的空白、非 ASCII 字元照收。
  - `connection.headers`：照 HTTP header 的規則，只收 tab、可列印 ASCII 與 0x80–0xFF。換行、NUL 這類控制字元，以及中文等字元，一律拒收。
  - 拒收時那一列連不上，處理同下面「找不到值」。訊息指名是哪一把、來自哪一層，不含值的任何片段。
- **什麼時候代入**：每次連這一列之前。serve 起動時的試組，以及之後每條新對話。
  沒帶 `--live` 時，沒有任何一列引用憑證就不讀受管檔。受管檔壞了，也只讓引用它的那幾列連不上，不擋 serve 起動（帶 `--live` 時起動就檢查受管檔，見〈金鑰放哪裡〉）。
  讀成功過之後才改壞，就續用上一份並警告，同〈金鑰放哪裡〉的執行期改壞。
  - **組合模式不一樣的地方**：宿主不參與起動試組，是在前台開始聽之後的那一次回報、以及每條新對話連這一列時才代入。前台的起動試組照 `single` 的規則找值；對話行程的起動試組不掛 MCP 列。宿主每次代入都先查受管檔，這一列沒引用憑證也查。所以宿主起來之後還沒讀成功過受管檔、它就權限不對或格式錯時，回報與新對話裡**每一列 MCP 都連不上**，不只引用它的那幾列；檔案不存在不算壞。
- **找不到值，或受管檔第一次讀就權限不對、格式錯**：那一列連不上，跟 MCP server 起不來一樣處理（serve 照樣起來）。
  - 預設：伺服器日誌記一則警告，這一列沒有工具。修好之後，下一條新對話就連得上。
  - 寫了 `failOnStartupError: true`：這一列整列不掛（同〈plugin 清單〉「報了之後起不起得來」的可少掛）。
    - 起動試組就掉的，之後每條新對話都不掛、不再試；修好受管檔也一樣。要重啟 serve，或改了那一列的設定，才會再試（又掉的話照樣記住）。
      組合模式下對話行程的起動試組不掛 MCP 列，新對話一律照下一條處理。前台的起動試組找不到值時，這一列只在前台掉：起動時印警告，開始聽之後的回報略過它，不影響新對話。
    - 起動時沒掉、某一條新對話組裝時才掉的，只有那一條不掛。伺服器日誌記「[組裝] thread "…" 這一條沒掛上」，下一條再試。
  - 兩種都一樣：訊息只寫列、欄位與憑證名，不帶值。`--dump-config` 與日誌裡也只有憑證名。
- **換值**：改受管檔之後，新對話會連一份帶新值的 server。開著的對話照舊用舊的那一份，舊的留到 serve 重啟（同上面「容器的數量」）。
  要讓舊值完全失效，就要重啟 serve。
- **CLI 不讀受管檔**：只看啟動環境（帶 `--live` 時再加 `.env`），同〈金鑰放哪裡〉的一次性入口。
- **目前整台共用，一列一把**：後端只看得到這把憑證對應的服務帳號，分不出是哪一位使用者在查。這個服務帳號看得到的資料，每一位能用這台 nexus 的人都查得到。
  所以**服務帳號的權限只開到所有使用者都可以看的範圍**。每人各用自己的憑證，要等 [#1428](https://github.com/DemianLi/nexus-agent/issues/1428)。

### 6. serve 綁的位址與前面那一層

**今天的形狀**

- serve 預設綁 `127.0.0.1:8787`。同一台主機上的其他帳號連得到這個 port，擋人的是瀏覽器會話的 cookie（〈瀏覽器會話的安全約束〉）。
- 連法有三種：
  - SSH 轉 port（下面這幾條）；
  - serve 改聽 Unix socket，經同一台主機上的反向代理連進來（〈[放在反向代理後面](#放在反向代理後面)〉）。這種不開 port，同主機的其他帳號連不進 serve；
  - serve 自己綁內網位址、直接走 TLS，不架代理（〈[直接綁內網位址（`--host` 加 TLS）](#直接綁內網位址--host-加-tls)〉）。

- 網頁的兩條下行共用一條 WebSocket（`/threads/mux`，[#2262](https://github.com/DemianLi/nexus-agent/issues/2262)）。這解掉了 HTTP/1.1 每個來源 6 條連線的上限，分頁開多也不會卡住。
  升級請求一定要帶同源的 `Origin` 與有效的 cookie。一台 serve 最多 1024 條 socket。握手失敗或超過上限時，那一頁改走 SSE，30 秒後再試；走 SSE 時，第三個分頁起會排隊。

**做什麼**

- 下面這幾條適用 SSH 轉 port 的部署，不改綁定位址。經反向代理的部署照〈[放在反向代理後面](#放在反向代理後面)〉；自己綁內網位址的照〈[直接綁內網位址（`--host` 加 TLS）](#直接綁內網位址--host-加-tls)〉。
- 只為了連 serve 而開的主機帳號，在 `sshd_config` 裡用 `Match User <帳號>` 收窄成「只能把本機 port 轉到 serve 那一個 port、不能執行指令」：
  - `AllowTcpForwarding local`、`PermitOpen 127.0.0.1:8787`：只准本機轉發，只准轉到 serve。`PermitOpen` 逐字比對主機字串，寫成 `localhost:8787` 的轉發會被拒；
  - `AllowStreamLocalForwarding no`：Unix socket 轉發由它管，預設是開的。不要靠 `PermitOpen` 順便擋：OpenSSH 9.2 實測 `PermitOpen` 會一起擋，其他版本沒有量；
  - `PermitTTY no`、`ForceCommand /usr/sbin/nologin`：不給 shell、不給指令。`PermitTTY` 只管配不配 pty，擋不住 `ssh <主機> <指令>`。
    只把帳號的 shell 設成 nologin、不設 `ForceCommand` 的話，擋得住指令，擋不住 `Subsystem sftp internal-sftp`（sftp 不經 shell）。所以兩個都要設；
  - `X11Forwarding no`、`AllowAgentForwarding no`、`PermitTunnel no`：關掉其他轉發。
- serve 的輸出只讓管理者讀得到。啟動輸出不印任何憑證，但會有路徑與錯誤訊息，而且會進 journal（〈用 systemd 常駐〉）。別把輸出轉存到別人讀得到的檔。
- 每個人各自一個帳號，不共用憑證（〈[帳號密碼登入](#帳號密碼登入)〉）。
  - 第一個帳號（開發者管理員）由管理者在主機上用 `nexus-account add` 建，身分照第 1 條。
  - 之後的帳號由管理員在網頁的「帳號管理」建，誰能建哪一種角色見〈帳號管理與角色〉。建好的帳號第一次登入要先改密碼。
  - 帳號與初始密碼交給該用的人。
- 閒著的連線要靠 sshd 收：`ClientAliveInterval`、`ClientAliveCountMax`（〈瀏覽器會話的安全約束〉）。

**為什麼**

連 serve 的人只需要轉 port，不需要在主機上執行程式。少給一種權限，要管的面就少一個。

**怎麼確認**

```bash
sudo ss -ltnp | grep 8787                      # 只有 127.0.0.1:8787
ssh -N -L 8787:127.0.0.1:8787 <收窄過的帳號>@<主機>    # 連得上，網頁打得開
ssh <收窄過的帳號>@<主機>                          # 拿不到 shell
ssh <收窄過的帳號>@<主機> id                       # 失敗
ssh -N -L 9999:127.0.0.1:22 <收窄過的帳號>@<主機>  # 轉到別的 port：連線被重設，到不了
ssh -N -L 9998:/tmp/x.sock <收窄過的帳號>@<主機>   # 轉到 Unix socket：連線被重設，到不了（/tmp/x.sock 換成主機上真有的 socket）
echo ls | sftp <收窄過的帳號>@<主機>                # 失敗
```

自己綁內網位址的部署照〈[直接綁內網位址（`--host` 加 TLS）](#直接綁內網位址--host-加-tls)〉。那一節也寫了怎麼把 port 的可達範圍限制在需要它的內網段。

### 7. 全開權限模式

**做什麼**

多人共用主機上，不要把 `danger-full-access` 加回權限表（`permission-presets` 的 `presets`），也不要用 `--sandbox danger-full-access` 起。出廠的表只有 `read-only` 與 `workspace-write`（〈權限組合：`/permission`〉）。

**為什麼**

- 三組權限組合是政策，不是隔離。
- serve 多人共用，登入這台 serve 的每個人都切得到。加回去之後，每一個人都可以把自己的對話切成全開。

**怎麼確認**

- `/permission` 不帶引數時，「切得過去的」只列 `read-only`、`workspace-write`；網頁的權限座也沒有全開。
- `/permission danger-full-access` 回「認不得」，不切換。

這一條管的是會話層的切換。**經人核准的單次升級不經權限表**：模型呼叫 `request_sandbox_escalation`，使用者在核准卡上同意之後，只有那一個檔的下一次變更跑在升上去的那一格，用完就沒了。升級最多到 `workspace-write`，所以這條路到不了全開。

## 會話日誌

見[保管會話日誌](operations/session-log.md)、[會話日誌查閱表](reference/session-log.md)與[會話日誌怎麼運作](internals/session-log.md)。

## 已刪除存放區

見[復原刪掉的對話](operations/session-log.md#復原刪掉的對話)、[刪除與復原的錯誤碼](reference/session-log.md#刪除與復原的錯誤碼)與[刪除與復原怎麼運作](internals/session-log.md#刪除與復原)。

## 接著上一次跑下去

見[接著上一次的對話](operations/session-log.md#接著上一次的對話)、[接續對話的條件](reference/session-log.md#接續對話的條件)、[工具結果](reference/limits.md#工具結果)、[附件與圖片的上限](reference/limits.md#附件與圖片)與[附件怎麼運作](internals/session-log.md#附件)。

## 瀏覽器會話的安全約束

**側欄的釘選與封存**（[#633](https://github.com/DemianLi/nexus-agent/issues/633)）存在伺服器端，換瀏覽器、重新整理之後都還在：
`$NEXUS_AGENT_HOME/thread-organization.json`（目錄 `0700`、檔案 `0600`，按 home 分，跟會話日誌同一個「有落盤才有」的條件）。
這份檔只有兩串 id（釘選最近釘的在前、封存依封存順序），**不含對話內容**。

- **封存的會話不跑模型**（照 dsh 的 `ArchivedSessionGate`）：每一次模型呼叫之前都問，不只輪頭。往封存的會話送話、排著的輸入、
  目標續行、背景子代理的結算與來信，仍會開一輪，但**一個模型請求都不發**，這一輪以 `turn/end { reason: { kind: 'blocked' } }`
  收（日誌格式 40）。被擋下的那句話**不進模型的對話**，取消封存之後模型看不到它（日誌的 `turn/start.text` 與畫面歷史仍留著
  使用者打了什麼）。背景子代理的每一步同樣過閘門：被擋下的子代理輪在它自己的日誌上以 `blocked` 收，結算原因是 `refusal`。
- **封存會讓進行中的目標停下，取消封存不會自己接回來**：目標續行那一輪被擋下，目標轉成 `blocked`（`prompt-rejected`，同 dsh 的
  目標驅動器：它不認得封存，只看到這一輪在進入 step 之前被拒絕）。取消封存之後要打 `/goal resume` 才會繼續。
- **封存時還在跑的會話**（有一輪在跑、或背景子代理還在跑）：不帶 `stopActivity` 會被拒絕（`thread_active`，附 `activity`
  是哪幾類）；帶了就先記下封存、再停掉那一輪與全部背景子代理（不等停穩）。
- **改名**（`thread.rename`）把使用者的標題追加成會話日誌上的一顆 `session/title`（`source: user`），**釘住**：之後的退回標題與模型標題都不會蓋過它。
  標題照設定的 `maxTitleBytes` 正規化，正規化完是空的回 `title_invalid`。**寫在日誌上，所以沒落盤的 server 上改名只活到這個行程結束**；
  只在磁碟上的會話改名時會被重新打開。改名回應之前先落盤，回來之後立刻列就是新標題；落盤失敗只記一行，改名照樣算成功；沒寫進去的留在記憶體，自動落盤暫停，下一次排空（下一輪的檢查點、收線）時重試。開著的頁面從即時的標題推送看得到。
- **側欄的會話列表讀記憶體裡的索引**（[#725](https://github.com/DemianLi/nexus-agent/issues/725)）：serve 一起來就把落盤的會話讀一遍建索引，
  之後的 `GET /threads` 讀記憶體，被標過的那幾條先重讀（10k 份 × 12 KB，M3 Pro：建置約 4.5 秒、之後每次約 7 ms，量測見 #725 的留言）。
  **建好之前打開側欄會等建置跑完**。
  索引什麼時候跟上磁碟：
  - **這個 serve 自己做的**（新開、說話、改名、分叉、刪除、復原）：下一次列表就看得到。
  - **per-thread 的對話行程**：那條 thread 接上、有動靜（開始跑、跑完、等人回答），或前台轉送給它的請求（改名、分叉）回來時，
    前台標起來，下一次列表重讀它。一輪跑完之後才落盤、又沒有轉送經過前台的那幾筆（例如模型產生的標題）要等下面那一條。
  - **其餘**（同一格的另一台 serve、手動搬檔、上面漏接的）：有人列表、而且離上一次重掃開始滿 30 秒，就在背景重掃一次，那一次請求先回舊的。
    所以最晚是「寫入之後才開始的那一次重掃跑完」之後的下一次列表才看得到。重掃只重讀有變的那幾份，但每份的 header 都要讀：
    10k 份約 2.4 秒 CPU。
- **側欄一次載 50 條**（#725）：時間組最後有「載入更多」，按一次再 50 條。釘選的、目前打開的、在跑、等人回答或跑完沒看的、內容搜尋命中的、
  打開「已封存」時封存的那幾條，沒載到也照 id 補進來；只比標題的搜尋在還有沒載的頁時也問 server，比得到整份。
  `GET /threads` 的 `limit`、`cursor`、`q`、`archived`、`id` 都是選填，一個都不帶就照舊回整份（10k 份約 1 MB）；格式見 `@nexus/wire` 的 `thread-list-query.ts`。
- **側欄最下面的「N 份無法顯示」**：會話日誌裡有 N 份這台 serve 列不出來，所以不在清單上，也搜不到。原因是 header 讀不懂（檔壞了）、
  格式版本比這台 serve 新（較新版的 serve 寫的，通常是升級之後又回滾），或 `sessions/` 底下的檔名跟內容對不上（手動改過名字，或同一條會話
  新舊兩種佈局並存）。檔案原樣留著，不改也不刪；格式比較新的，換回寫它的那一版或更新的 serve 就列得出來，其餘要照〈升級與回滾〉手動處理。
  畫面上只寫份數，原因寫在這裡（[#3038](https://github.com/DemianLi/nexus-agent/issues/3038) 第 8 項）。
- **檔壞了 serve 起不來**：版本不對、JSON 壞、欄位型別不對、兩個集合有重複或互相重疊，或權限讓別人讀得到（會要你 `chmod 600`），
  啟動就失敗，**不會覆寫它**。**先把整個檔備份起來**，要重設再刪掉它重啟——釘選與封存會全部清空。逐檔的處置見〈升級與回滾〉的〈home 底下的狀態檔壞了怎麼辦〉。
- **一個 home 只能起一個 serve**（[#1503](https://github.com/DemianLi/nexus-agent/issues/1503)）。釘選、封存、插件快照這些 home 層的檔都假設只有一個 serve 在寫，
  所以 `serve` 啟動時對 `$NEXUS_AGENT_HOME/serve.lock` 拿一把 kernel 鎖（`flock`），握到行程結束；**第二個 serve 在碰 home 底下任何檔之前就起不來**，
  錯誤講出是哪個 home、鎖檔在哪：
  `這個 home（…）已經有另一個 serve 在用：鎖檔 …/serve.lock 被別的行程握著…`。要並行就各給一個 `NEXUS_AGENT_HOME`（多人共用主機時各人用各自的 home）；
  要查是誰握著，執行 `lsof <鎖檔>`——鎖檔是空的，不寫 PID。
  行程不管怎麼死（`kill -9`、當機、致命退出），kernel 都放鎖，沒有要手動清的殘骸；鎖檔本身留著，不用刪。**正常停 `serve`** 時鎖是最後一步放的，
  排在日誌、thread、插件都收完之後。致命退出（上面那條）後**馬上**重啟，若舊行程還在做那最多 2 秒的收尾，新行程會被這把鎖擋一下，舊行程一結束就拿得到。
  只擋 serve 對 serve：一次性 CLI 與 `plugin-change` 照樣能在 serve 跑著時用同一個 home。
  只有 Linux 鎖得到，拿鎖的是出貨包裡的 `native/nexus-sandbox-spawner`（找不到它也算鎖不到）；其他情形 `serve` 照常起來，伺服器日誌講一行 `[home 鎖] 這個平台拿不到 home 鎖，不擋第二個 serve`，
  同會話寫租約。拿不到鎖的原因是 `EACCES` 這類權限／IO 錯誤則不照常起來，原樣報出。

**網頁與 API 都要登入。** 沒登入打網頁（`/`）會被轉到登入頁（`/login`），在那裡用帳號密碼登入換一顆 cookie
（`HttpOnly`、`SameSite=Strict`，有效期與逾時見〈[帳號密碼登入](#帳號密碼登入)〉）；沒有有效 cookie 的 API 請求一律 401。
**沒有任何不經帳號就換得到登入的路**：serve 的輸出不印憑證，網址帶的 `?token=` 沒有任何作用。
綁 `127.0.0.1` 擋不住同一台機器上的其他使用者，這道登入才擋得住。**第一次啟動前先建一個帳號**（〈[帳號密碼登入](#帳號密碼登入)〉的 `account add`），
否則沒有人登得進去（帳號簿是空的時候，serve 啟動時會多印一行提醒）。

- **簽章密鑰住在 harness home**：`~/.nexus-agent/browser-session.json`（目錄 `0700`、檔案 `0600`；
  `NEXUS_AGENT_HOME` 可以換位置）。登入 cookie 的簽章鑰從它衍生；刪掉它再重啟 serve，所有登入與嵌入 cookie 一起失效。這個檔別人讀得到
  的話，serve 會拒絕啟動並告訴你要跑的 `chmod`。
- **登入的狀態住在 serve 的記憶體。** serve 重啟，所有人要重新登入；別人趁 serve 沒跑先佔住同一個 port、瀏覽器把 cookie 送給他，那顆 cookie 對重開的 serve 也無效。
  別把 serve 的輸出轉存到別人讀得到的檔——輸出裡雖然沒有憑證，但有主機與使用的設定。
- **在多人共用的主機上**，從自己的電腦用 SSH 轉 port 連進去、經反向代理（〈[放在反向代理後面](#放在反向代理後面)〉），或直接綁內網位址走 TLS（〈[直接綁內網位址（`--host` 加 TLS）](#直接綁內網位址--host-加-tls)〉）。SSH 轉 port 是這樣：

  ```bash
  ssh -L 8787:127.0.0.1:8787 <主機>
  ```

  然後在自己電腦的瀏覽器開 serve 印出的網址。

  **卡住的分頁不會拖垮 serve，但閒著的死線要靠 sshd 收**（[#1504](https://github.com/DemianLi/nexus-agent/issues/1504)）。
  筆電闔上、網路斷在半路時，serve 這一端的 loopback 連線還開著。事件一直在流的時候，serve 發現對方不收（寫入緩衝卡著、連兩個心跳
  間隔都沒有排出去）就自己斷線，那條 thread 的記憶體與名額跟著放掉；事件沒在流、緩衝是空的死線，serve 看不出來，要等 sshd 判死，
  這段時間那條 thread 撤不掉（閒置逐出要「沒有下行掛著」）。主機管理者在 `sshd_config` 設 `ClientAliveInterval` 與
  `ClientAliveCountMax`，使用者在自己的 `~/.ssh/config` 設 `ServerAliveInterval`，這一段就會在以秒計的時間內收掉，而不是以小時計
  （sshd 預設只剩 TCP keepalive）。

**下行串流的心跳與位元組上限**（`downlink` 那一列，[#1504](https://github.com/DemianLi/nexus-agent/issues/1504)）。每條下行（SSE）每
`heartbeatIntervalMs` 毫秒（出廠 2000）在兩顆 frame 之間寫一行看不見的註解 `: ping`，解碼端本來就跳過它；寫入緩衝裡有位元組卡著、連
2 拍都沒有排出去，serve 斷那一條線並在伺服器日誌記一行 `[下行] 斷開卡住的串流 …`（含路徑與卡住的位元組數，不含對話內容）。另外每條線
排著等送的事件有位元組上限 `maxQueuedBytes`（出廠 2 MiB）：對方活著但比事件產生得慢、積壓超過上限時，只斷那一條線，其他分頁不受影響。
**單一事件本身就超過 `maxQueuedBytes` 時**（例如極大的工具結果）**那條線也會被斷開重連**，所以調大 `spill-policy` 或讀檔的上限時，`maxQueuedBytes` 要跟著調大。斷線之後網頁走既有的重連（狀態列短暫出現「連線中斷，正在重新連線…」，接回來後重抓歷史）。**預設開、這一列關不掉**（`disabled: true`
會在啟動時拋錯）：要放寬就把兩個數值調大；改了要重啟 serve。兩個數值全照 dsh（`websocketHeartbeatIntervalMs` 預設 2000、漏 2 拍淘汰、
`TerminalFollower` 的 2 MiB）。同一列的第三格 `webSocketCompression` 見〈[下行 WebSocket 的壓縮](#下行-websocket-的壓縮)〉。

**網頁從來不由 Vite 服務**（[#426](https://github.com/DemianLi/nexus-agent/issues/426)）：`vite` 與
`vite preview` 會拒絕啟動。Vite 的開發伺服器會把整個 repo 的檔案交給連得到那個 port 的任何人，
而部署主機是多人共用的。網頁由 `serve` 自己服務 `web/dist`，所以改了網頁要等重建完再**手動重新整理**，沒有 HMR。

**同一個瀏覽器別開超過兩個分頁**（[#632](https://github.com/DemianLi/nexus-agent/issues/632)）。每個分頁最多掛著
兩條不斷的連線：正在看的那條 thread 的事件，與側欄上全部會話的狀態。`serve` 講的是 HTTP/1.1，瀏覽器對同一個
來源（同一個主機加 port，經 SSH 轉 port 也一樣）最多同時開 6 條連線，所以開到第 3 個分頁就用滿了。用滿之後，
任何一個分頁再送出的請求（送訊息、列清單）都要排隊等一條連線空出來，看起來就是按了沒反應；再開一個分頁的話，
連載入網頁本身都要排隊，會卡在載入畫面。關掉多的分頁就好。

## 帳號密碼登入

<a id="帳號管理與角色"></a><a id="mcp-連線管理"></a>怎麼做：[管理帳號](operations/accounts.md)、[處理 MCP 連線問題](operations/mcp-connections.md)。查閱：[帳號查閱表](reference/accounts.md)、[MCP 連線查閱表](reference/mcp-connections.md)。內部：[帳號與登入怎麼運作](internals/accounts.md)。

## 嵌入方換票登入

[開通嵌入換票登入](operations/embed-login.md)、[嵌入換票查閱表](reference/embed-login.md)、[嵌入登入怎麼運作](internals/embed-login.md)、[把對話框放進自己的網頁](operations/embed-chat.md)、[嵌入版對話框查閱表](reference/embed-chat.md)、[宿主怎麼連 MCP server](internals/mcp-host.md)

## 放在反向代理後面

[#2369](https://github.com/DemianLi/nexus-agent/issues/2369)。多人共用的主機上，serve 綁的 port 誰都連得到（〈多人共用主機的部署清單〉第 6 條）。要讓瀏覽器經反向代理連進來，serve 改聽 Unix socket，只讓代理連得進去；對外的名字、TLS 與子路徑都歸代理。代理要跟 serve 在同一台主機上。

嵌入版 `<nexus-chat>` 放在宿主頁上時，代理放在宿主頁的伺服器前面：`/nexus/` 轉給 serve，其餘路徑轉給宿主頁的伺服器，瀏覽器看來兩邊同源。元件那一端怎麼放見 [`embed-chat.md`](embed-chat.md)。

**serve 這一端**

```bash
serve --unix-socket /run/nexus-agent/serve.sock --socket-group <代理群組的 gid> \
      --trusted-host app.example --public-url https://app.example/nexus/ \
      --live --workspace /srv/nexus-agent/workspace
```

- `--unix-socket`：改聽這個 socket，不綁任何 port。不能配 `--port`。
- `--socket-group`：代理所在群組的**數字 gid**（`getent group nginx` 的第三欄）。不收群組名：Node 查不到 LDAP、SSSD 這類目錄服務的群組。
- `--trusted-host`：瀏覽器網址列上的 authority，可以給多次。帶 port 的只認那個 port，不帶的認任何 port。沒指名的 `Host` 一律 403。
- `--public-url`：瀏覽器開的網址，啟動時印的網址用它。聽 socket 時一定要給：serve 自己沒有瀏覽器開得到的網址。它只是公告，放行要靠 `--trusted-host`。

**socket 目錄決定誰連得進來。** serve 起動時驗這個目錄，任何一條不合就起不來，home 底下一個檔都不寫：

- 是真的目錄，符號連結不算；
- 擁有者是 serve 的帳號；
- 群組是 `--socket-group`；
- 權限恰好 `0750` 或 `0710`，other 一律沒有。

這個群組只放代理的帳號：群組裡的每一個帳號都連得進 serve。socket 檔本身由 serve 在 listen 之後設成 `0666`，閘門是目錄，不是這個檔。
`/run` 每次開機都會清空，所以用 systemd-tmpfiles 建這個目錄：

```bash
echo 'd /run/nexus-agent 0750 nexus-agent nginx -' | sudo tee /etc/tmpfiles.d/nexus-agent.conf
sudo systemd-tmpfiles --create /etc/tmpfiles.d/nexus-agent.conf
```

上一次 serve 被 `kill -9` 或當機留下的 socket 檔，下一次起動時會清掉。路徑上是別種檔，或還有行程在聽（例如另一個 serve），serve 就起不來，也不碰那個檔。正常停 serve 時 socket 檔會一起刪掉。

用〈[用 systemd 常駐](#用-systemd-常駐)〉的單元時，`ExecStart` 的 `--port 8787` 換成上面那四個旗標。

**代理這一端（nginx）**

```nginx
# serve 這樣起：
#   serve --unix-socket /run/nexus-agent/serve.sock --socket-group <nginx 群組的 gid> \
#         --trusted-host app.example --public-url https://app.example/nexus/
upstream nexus_agent {
    server unix:/run/nexus-agent/serve.sock;
}

# 宿主頁的伺服器，位址換成它實際的。沒有嵌入元件、只開獨立頁面的話，拿掉這段與下面的 location /。
upstream host_app {
    server 192.0.2.10:80;
}

map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      '';
}

server {
    listen 443 ssl;
    server_name app.example;
    ssl_certificate     /etc/nginx/tls/app.example.crt;
    ssl_certificate_key /etc/nginx/tls/app.example.key;

    # 裸的掛載路徑轉成帶 / 的：serve 看不到 /nexus，補不回來。
    location = /nexus {
        absolute_redirect off;
        return 308 /nexus/$is_args$args;
    }

    location /nexus/ {
        # 結尾的 / 剝掉 /nexus 前綴：serve 只認根路徑。
        proxy_pass http://nexus_agent/;
        # WebSocket 要 HTTP/1.1；舊版 nginx 預設 1.0。
        proxy_http_version 1.1;

        # Host 原樣轉：serve 拿它比 --trusted-host。$host 會丟掉 port，用 $http_host。
        proxy_set_header Host $http_host;

        # WebSocket（獨立頁面的 /threads/mux、元件的 /embed/threads/mux）。
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        # 會話 cookie 改成只送給掛載路徑，並只走 HTTPS。
        proxy_cookie_path / /nexus/;
        proxy_cookie_flags ~ secure;

        # 附件上傳：nginx 預設只收 1m，serve 收到 300m。
        client_max_body_size 300m;
    }

    location / {
        proxy_pass http://host_app;
        proxy_http_version 1.1;

        proxy_set_header Host $http_host;
        # 宿主頁的伺服器在代理後面看不到 https 與使用者的位址。
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;

        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        # 上傳的本文邊收邊轉。
        proxy_request_buffering off;
        # 長連線閒置到 1 小時才切斷（nginx 預設 60 秒）。
        proxy_read_timeout 1h;

        # 照宿主頁的伺服器自己的上限。
        client_max_body_size 100m;
    }
}
```

範本在 nginx 1.30.6 與 Debian 12 的 nginx 1.22.1 上實測過（後者見下面〈驗過什麼〉）。每一行對到一件代理非做不可的事：

- **剝掉前綴**：serve 只認根路徑。`proxy_pass` 結尾的 `/` 把 `/nexus/threads` 變成 `/threads`。
- **Host 原樣轉**：serve 拿它比 `--trusted-host`。要用 `$http_host`：`$host` 會丟掉 port，跟瀏覽器送的 `Origin` 對不上，每個 API 請求都會被 403。
- **轉 WebSocket**：獨立頁面的下行走 `/threads/mux`，元件的走 `/embed/threads/mux`。nginx 1.30.6 的 `proxy_http_version` 預設已經是 1.1，舊版是 1.0，所以範本明寫。
- **改 cookie**：serve 發的會話 cookie 是 `Path=/`、沒有 `Secure`：serve 聽 socket 時沒有自己的 TLS，只有 serve 自己的 listener 走 TLS（`--tls-cert`）才帶。代理把 `Path` 改成掛載路徑，再加上 `Secure`。
- **裸的掛載路徑轉成帶 `/`**：serve 看不到 `/nexus` 這段，補不回來。
- **本文上限**：nginx 預設只收 1m，serve 收到 300m。不調的話，附件上傳會先被 nginx 回 413。

代理不用管的：

- **安全標頭**：serve 自己帶，代理照原樣轉就好，不要用 `proxy_hide_header` 拿掉、也不要用 `add_header` 另送一份。serve 的請求處理與它自己擋下的 WebSocket 升級都帶 `x-content-type-options: nosniff`；不帶的只有兩種：Node 在請求進到 serve 之前自己回的 400／408／413／431，與 WebSocket 函式庫在握手時自己回的 101 和 400／405／503。HTML（含登入頁）另有 `x-frame-options: DENY` 與 `content-security-policy`（`frame-ancestors 'none'`、`object-src 'none'`、`base-uri 'self'`，`script-src` 只放行同源腳本與頁內腳本的雜湊）。代理在 HTML 裡插的內嵌腳本或外站腳本（例如監控片段）會被 CSP 擋下。
- **快取標頭**：serve 自己帶。HTML 是 `cache-control: no-store`；`assets/` 底下檔名帶雜湊的資產是 `public, max-age=31536000, immutable`（內容一變檔名就換）；固定檔名的檔（例如 `embed.js`）是 `cache-control: no-cache` 加弱 ETag：瀏覽器每次都回來問，沒變就回 `304`、不重傳，升版後拿到新檔。反向代理別把 `embed.js` 設成長快取。上面的範本沒有 `proxy_cache`、`expires`、`add_header`，不要自己加，代理照原樣轉就好。
- **SSE 的緩衝**：serve 的 SSE 下行自帶 `X-Accel-Buffering: no`。WebSocket 與 SSE 每 2 秒有心跳，`proxy_read_timeout` 用預設就好。
- **`X-Forwarded-*`**：serve 不讀。cookie 加不加 `Secure` 只看 serve 自己的 listener。
- **WebSocket 裡的路徑**：mux 每條串流的路徑寫在 socket 訊息裡，代理剝不到。網頁與元件送進 socket 之前會自己剝掉前綴，serve 收到的路徑照舊從根算。

**轉給宿主頁的伺服器**（`location /`）。這一半是通用寫法，不知道對方系統用了什麼，所以每一件都明寫：

- **Host 原樣轉、帶 `X-Forwarded-Proto` 與 `X-Forwarded-For`**：TLS 在代理就結束了，對方看到的是 `http` 與代理的位址；靠這兩個標頭才知道使用者走的是 `https`、從哪裡來。這台代理在最外層，`X-Forwarded-For` 用 `$remote_addr` 覆寫，不接瀏覽器自己送來的值，對方記到的位址偽造不了。
- **轉 WebSocket**：跟 `/nexus/` 共用同一個 `map`，沒有升級的請求 `Connection` 是空的。`proxy_http_version 1.1` 的理由同上。
- **上傳不緩衝**：`proxy_request_buffering off` 讓上傳的本文邊收邊轉。不關的話，nginx 先收完整個本文才開始轉，對方在使用者送完之前收不到任何東西。
- **下行的串流不用關緩衝**：在 nginx 1.30.6 上，上游每秒送一顆 SSE 事件、不帶 `X-Accel-Buffering`，經這個範本到瀏覽器的時間是 1、1002、2003、3004 ms，逐顆到；上游走 HTTP/1.0 也一樣。所以範本不放 `proxy_buffering off`：它管的是這一段的全部回應，大檔下載也在內，慢的瀏覽器會一直佔住宿主頁伺服器的上游連線。

  串流真的被延遲時：
  1. 首選：請宿主頁的伺服器在串流的回應上帶 `X-Accel-Buffering: no`。只對那幾條回應生效，serve 自己的 SSE 也是這樣做。
  2. 對方改不了時：只替串流那條路徑另開一個 `location`，在裡面加 `proxy_buffering off`，其餘照 `location /` 抄一份。代價同上，只落在那條路徑。不要對整個 `location /` 關緩衝。
- **長連線不被切斷**：nginx 預設 60 秒收不到上游的資料就切斷連線；對方的 WebSocket 或串流沒有心跳的話，會在閒置 60 秒時斷掉。
- **本文上限**：照對方系統自己的上限填。

**部署前要跟對方核對的**：對方系統在代理後面產生的絕對網址與轉址。對方如果照自己看到的 `Host` 與協定組網址，會組出 `http://`；`Location` 是相對路徑或用 `X-Forwarded-Proto` 組的就沒事。對方的 cookie 若是 `Path=/`，也會送到 `/nexus/`；serve 不讀宿主頁的 cookie。反方向（serve 的頁面看得到宿主頁的哪些東西）見 [`embed-chat.md`](embed-chat.md) 的〈載入〉。

**探針**：在主機上直接打 socket，`Host` 是 `localhost`，過得了信任圍欄。執行的帳號要連得進 socket：serve 的帳號、代理群組的成員或 root。

```bash
curl --unix-socket /run/nexus-agent/serve.sock http://localhost/livez    # ok
curl --unix-socket /run/nexus-agent/serve.sock http://localhost/readyz   # ok、closing 或 storage-full
```

經代理的 `https://app.example/nexus/livez` 也回得到。不想讓外面看到，就在代理把 `/nexus/livez`、`/nexus/readyz` 擋掉。

**SSH 轉 port 這條路沒有了。** 聽 socket 時 serve 不綁 port，`ssh -L 8787:127.0.0.1:8787` 轉不到東西，使用者一律經代理連進來。

**怎麼確認**

```bash
sudo ss -ltnp | grep node                       # 沒有 serve：它不聽任何 port
ls -ld /run/nexus-agent                          # drwxr-x--- nexus-agent nginx
sudo -u nobody curl --unix-socket /run/nexus-agent/serve.sock http://localhost/livez   # 連不進去：nobody 不在代理群組
curl -sI https://app.example/nexus               # 308，Location: /nexus/
journalctl -u nexus-agent | grep 'nexus-agent 在 http' | tail -n 1   # 「nexus-agent 在 https://app.example/nexus/」，在瀏覽器開它，用帳號登入
```

登入用個人帳號（〈[帳號密碼登入](#帳號密碼登入)〉）；代理要把 `/nexus/login` 與 `/nexus/auth/…` 也轉給 serve（上面範本的 `location /nexus/` 已涵蓋，剝掉前綴之後是 `/login`、`/auth/…`）。第一個帳號在主機上用 `account add` 建。

**驗過什麼**

在 Linux arm64 容器（Debian bookworm、nginx 1.22.1、systemd-standalone-tmpfiles 252）裡，serve 用假模型，照這一節跑過一輪。serve 的帳號、代理的帳號（nginx 的 worker 以它跑）與一個不在代理群組的帳號，是同一個容器裡的三個帳號：

- tmpfiles 那兩行原樣跑，建出 `drwxr-x--- nexus-agent nginx` 的目錄；serve 帶 `--unix-socket`、`--socket-group`、`--trusted-host`、`--public-url` 起得來（`--public-url` 是瀏覽器開的 HTTP 網址，`--trusted-host` 多給一個它的 authority；沒帶 `--live` 與 `--workspace`，模型用假的），socket 檔是 `0666`，`ss -ltnp` 看不到 serve。
- 直接連 socket：serve 的帳號、代理的帳號與 root 都拿到 `livez` 的 `ok`；不在代理群組的帳號與 `nobody` 被 kernel 擋下（`EACCES`）。把目錄的群組換成別的，nginx 回 502，錯誤紀錄是 `connect() to unix:/run/nexus-agent/serve.sock failed (13: Permission denied)`；換回來就是 200。
- nginx 範本只換宿主頁的上游位址與憑證（自簽），`server unix:` 原樣：
  - `/nexus/livez` 與 `/nexus/readyz` 回 `ok`，`/nexus` 回 308；
  - 沒指名的 `Host` 被 serve 擋下（403）；
  - 登入回 303，cookie 改成 `Path=/nexus/` 並帶 `Secure`；
  - 元件的 `/embed/threads/mux` 升級成功（101）；
  - 轉給宿主頁伺服器的那一半，`listen 443 ssl` 換成 `listen 80`、拿掉憑證那兩行之後跑：
    - `Host` 原樣轉，帶 `X-Forwarded-Proto` 與 `X-Forwarded-For`，瀏覽器自己送的 `X-Forwarded-For` 被覆寫；
    - 不帶 `X-Accel-Buffering` 的串流逐顆到；
    - 上傳的本文邊收邊轉，5 MiB 的本文轉得過去；
    - WebSocket 升級並來回；
    - 對方的相對轉址原樣回到瀏覽器；
    - 閒置 70 秒的串流沒有被切斷。
- 宿主頁工具：經上面 `listen 80` 那份設定，用瀏覽器開宿主頁，假模型呼叫宿主頁宣告的工具。核准之後，宿主頁收到 `nexus-host-tool` 事件並交回結果，這一輪接著跑完。

這次的環境限制：

- 沒有 systemd，所以上面「`ExecStart` 換成四個旗標」的 systemd 單元沒有在這個環境跑過；serve 以 `sudo -u` 直接起。
- 容器裡只裝了 `systemd-standalone-tmpfiles`，它不建 `/etc/tmpfiles.d`，所以先建好這個目錄才跑那兩行。裝了 systemd 的主機本來就有這個目錄。
- 〈怎麼確認〉那幾行裡，`curl` 與 `journalctl` 沒有照原樣跑：連 socket 改用 `socat`，打代理改用 Node，網址直接從 serve 的輸出取。

## 直接綁內網位址（`--host` 加 TLS）

[#1547](https://github.com/DemianLi/nexus-agent/issues/1547)。不架反向代理，也能讓內網的人用 `https://<主機 IP>:<port>` 直接連進來：serve 綁一個具體的內網 IP，自己終止 TLS。

```bash
serve --host 10.0.0.7 --port 8787 \
      --tls-cert /etc/nexus-agent/tls/server-chain.pem --tls-key /etc/nexus-agent/tls/server-key.pem \
      --live --workspace /srv/nexus-agent/workspace
```

- `--host`：只收具體的 IPv4／IPv6 位址，不收主機名，也不收帶 `%zone` 的寫法。**`0.0.0.0`、`::` 與它們的 mapped 形式（`::ffff:0.0.0.0`）一律拒絕啟動**：綁每一張網卡，等於把 agent 的遠端執行開給整個網路，要綁就指名一張。
- `--tls-cert`、`--tls-key`：PEM 憑證鏈與**沒加密**的 PEM 私鑰，兩個要一起給。路徑相對的，照 serve 的目前資料夾解析。
- **綁 loopback 以外的位址，一定要給 `--tls-cert` 與 `--tls-key`。** 不給就在綁 port 之前拒絕啟動，跟 wildcard 一樣是用法錯誤，不會退回明文。理由：這個位址上的人是多人共用的內網，明文會把帳號密碼與會話 cookie 直接送上網路。綁 loopback 的 `--host 127.0.0.1` 可以帶 TLS，也可以不帶。
- **憑證有問題就起不來，也不會退回明文**：讀不到、是空檔（只有空白也算）、PEM 壞掉、憑證與私鑰不成對，serve 在綁 port 之前就結束，錯誤訊息點名欄位（`certFile`／`keyFile`）與絕對路徑。旗標本身的錯（wildcard、不成對、非 loopback 不帶 TLS）更早，連 home 底下都還沒寫任何檔。
- **憑證由客戶的內網 CA 簽發，nexus 不產生、不續期**（沒有 ACME、不做 mTLS、不從 HTTP 跳轉到 HTTPS）。換憑證要重啟 serve。憑證的 SAN 要含使用者網址列上打的那個 IP 或名字，否則瀏覽器會擋。
- 啟動輸出印 serve 的網址：`https://<IP>:<port>/`，用帳號登入。登入換到的 cookie 帶 `Secure`（只有這條 listener 自己走 TLS 才帶；經代理終止 TLS 的部署由代理加，見〈[放在反向代理後面](#放在反向代理後面)〉）。
- **信任圍欄**：`Host` 等於綁定的那個 IP（任何 port）放行；其他非 loopback 的名字 403，要用名字連就另外給 `--trusted-host`。`Origin` 與跨站兩道照判，探針與指標走同一道圍欄（〈[探針與指標](#探針與指標)〉）。
- **把 port 的可達範圍限制在需要它的內網段**：`--host` 只決定綁哪一張網卡，不管誰連得到那個位址。防火牆（主機的或網段邊界的）只放行需要的內網段連 serve 的 port；`--host` 綁的位址要是只有內網段到得了的那一張。
- 不能配 `--unix-socket`：那條路徑只讓同主機的反向代理連進來，TLS 歸代理。

**怎麼確認**

```bash
curl --cacert <內網 CA 的根憑證> -sS -o /dev/null -w '%{http_code}\n' https://10.0.0.7:8787/   # 401：要登入
curl --cacert <內網 CA 的根憑證> https://10.0.0.7:8787/livez                                       # ok
```

## 金鑰放哪裡

步驟見[放金鑰](operations/credentials.md)，順序與格式見[金鑰查閱表](reference/credentials.md)。

## 經代理連外

模型請求與走 HTTP 的 MCP server 會經標準代理環境變數指定的代理發出（[#746](https://github.com/DemianLi/nexus-agent/issues/746)）。
啟動時讀一次，不需要別的設定；做法與限制照 dsh 的 `docs/user/guide/network-proxy.zh.md`。Node 要 22.19 以上的 22.x，或 24 以上（23 已 EOL，不支援），以 `package.json` 的 `engines` 為準。

```bash
export HTTPS_PROXY=http://127.0.0.1:7890
export HTTP_PROXY=http://127.0.0.1:7890
```

- **設在哪裡**：shell 匯出的，或 harness home 的 `.env`（`~/.nexus-agent/.env`）；匯出的優先。**目前資料夾的 `.env` 不能設**，
  會隨 `git clone` 進來的檔案不該決定你的流量去哪，設了就拒絕啟動並指名檔案與變數（大小寫寫法都擋）。
  要帳密就寫在網址裡：`http://user:password@proxy:8080`；診斷只指名變數，不印網址。
- **哪些名字**：`HTTP_PROXY`、`HTTPS_PROXY`、`NO_PROXY`，小寫優先；只設 `ALL_PROXY` 也行，兩種協定都用它；`https:` 沒設時退到 `HTTP_PROXY`。
- **`NO_PROXY`** 寫主機名，連子網域一起放行（`example.com` 含 `api.example.com`），可帶 `:port`，`*` 全放行。
  **不支援 CIDR**（`10.0.0.0/8` 不會生效），改寫主機名或網域尾巴。`localhost`、`127.0.0.0/8`、`::1` 永遠直連，不必列。
- **不支援 SOCKS。** `socks5://…` 會在啟動時報出來（訊息以 `代理：` 開頭）並讓那個協定直連，不會借用另一個協定的代理。請改指向代理軟體的 HTTP 埠。
- **做 TLS 攔截的企業代理**要它的憑證：啟動前 `export NODE_EXTRA_CA_CERTS=/path/to/corporate-ca.pem`（Node 只在行程啟動時讀）。
- **子行程走同一個代理**：git 快照與以 stdio 起的 MCP server 繼承這些變數（`execute` 目前沒有註冊；哪天開了，要走同一份清洗過的環境）；子行程若是 Node，
  要 22.21 以上才會遵守（我們替它補 `NODE_USE_ENV_PROXY=1`），更舊的直連。代理值有一個是被拒絕的（例如 SOCKS）時不補旗標，
  Node 子行程直連，`curl` 與 `git` 仍讀得到那個值。
- **代理網址裡的密碼，子行程也讀得到**：它就是一個普通環境變數，MCP server 與 git 都拿得到（名字不像憑證，清洗不會拿掉它）。
  在意的話，請提供無需帳密的代理入口。
- **刻意直連**：遙測（OTLP 匯出走 Node 自己的 HTTP 客戶端，不經代理；禁止直連的環境裡它只會失敗，沒有功能依賴它）、本機上的一切。

驗證：`--live` 送一則訊息，同時看代理軟體的連線紀錄；沒看到請求時，用 `env | grep -i proxy` 確認變數真的在啟動這個行程的環境裡。

## 核對安裝內容

步驟見[核對安裝內容](operations/verify-install.md)，每個檔是什麼、漏洞掃描怎麼判見[發版檔案查閱表](reference/release-files.md)。

## 伺服器日誌的等級與格式

操作步驟見[看伺服器日誌](operations/monitoring.md#看伺服器日誌)，等級、格式與欄位見[監看查閱表](reference/monitoring.md)。

## 探針與指標

操作步驟見[監看 serve](operations/monitoring.md)，端點、指標與設定見[監看查閱表](reference/monitoring.md#端點)。

## 壓縮 HTTP 回應（gzip）

[#1570](https://github.com/DemianLi/nexus-agent/issues/1570)。**預設不壓**，跟 dsh 的預設（`compression: 'none'`）一樣；不打開時 serve 的行為跟以前完全相同。
頻寬窄的內網段（跨廠區、VPN）想壓縮第一次載入的網頁 bundle 與歷史頁，才需要打開：

```bash
# 在 serve 的啟動旗標後面加（systemd 單元就加在 ExecStart 那一行）
--compression gzip
# 可再調：--compression-level 1（0 到 9 的整數，預設 1）、--compression-threshold 1024（位元組，預設 1024）
```

- **壓什麼**：網頁 bundle、CSS 與 JSON 回應（歷史頁、列表），而且只在瀏覽器的 `Accept-Encoding` 接受 gzip 時（`gzip;q=0.5, identity;q=1` 這種偏好 identity 的不壓）。已知長度小於門檻的不壓，長度未知的串流可以壓；**目前只對自帶 `Content-Length` 的回應有效**——nexus 的回應都沒有已知長度（`writeResponse` 先 `writeHead` 再寫 body），所以門檻實際上不會生效，語意跟 dsh 相同。
- **不壓什麼**：`text/event-stream`（SSE 下行）與帶 `Content-Range` 的回應。壓縮串流會把逐顆 frame 積在緩衝裡，等於關掉 SSE 的即時性，所以 SSE 一律照原樣送；帶 range 的回應壓了位元組範圍就對不上。探針與 `/metrics` 照同一套規則：因為門檻不生效，抓取端帶 `Accept-Encoding: gzip` 時連只有 `ok` 兩個字的探針本文也會被壓（實測壓成 22 位元組），抓取端不需要這個的話不要帶。
- **WebSocket 下行另有自己的壓縮開關**，見〈[下行 WebSocket 的壓縮](#下行-websocket-的壓縮)〉。
- **三個旗標逐欄獨立驗**（同 dsh）：等級超出 0 到 9、門檻不是非負整數、`--compression` 不是 `none`／`gzip` 都是 usage error，在任何檔案寫入之前失敗；沒打開 gzip 時給等級或門檻照收但不生效。
- **設定走旗標，不走 `cordis.yml` 的列**：listener 的設定（`--port`、`--host`、`--tls-cert`／`--tls-key`，見〈[直接綁內網位址（`--host` 加 TLS）](#直接綁內網位址--host-加-tls)〉）本來就是旗標。起動時決定，改了要重啟。
- **放在反向代理後面時**（〈[放在反向代理後面](#放在反向代理後面)〉），代理也可以自己壓（nginx 的 `gzip`），跟 `serve` 這一層擇一開就好。
- **偏離 dsh**：無。形狀照抄 dsh `packages/host/webserver/src/index.ts` 的 `createGzipMiddleware`（`:218-246`）與接在 listener 最外層的做法（`:443-457`），只是載體從 Cordis 的 `WebServer` 服務換成 `wire-server.ts`。

## 下行 WebSocket 的壓縮

[#3571](https://github.com/DemianLi/nexus-agent/issues/3571)。網頁與嵌入元件的下行走一條 WebSocket（`/threads/mux`、`/embed/threads/mux`），serve 可以接 `permessage-deflate`，**出廠是關的**（[#3598](https://github.com/DemianLi/nexus-agent/issues/3598)）。開了之後瀏覽器在握手時自己會提，不用改網頁；沒提的對方照原樣收送。協定不變。這跟上面 HTTP 回應的 `--compression` 是兩件事，SSE 下行照舊不壓。

要打開，在 patch 檔改 `downlink` 那一列，改了要重啟 serve：

```yaml
- id: downlink
  config:
    webSocketCompression: true
```

**參數是寫死的**（`harness/apps/harness/src/wire-mux.ts` 的 `MUX_DEFLATE`）：每顆訊息都壓、跨訊息保留字典（瀏覽器不提 `server_no_context_takeover` 時；提了的對方，小於 1024 byte 的訊息不壓）、等級 1、伺服器視窗 12、`memLevel` 5、zlib 的 `chunkSize` 1024。

**預設關的理由**：壓縮只省頻寬（下行的位元組幾乎都是逐顆事件重複的 JSON 信封，壓得掉九成以上），代價是 CPU。在出貨平台 linux-x64 上，1,024 條連線同時串流時整機 CPU 是不壓的約 2.9–3.6 倍，serve 的主執行緒吃到串流時間的 92–99%（不壓 44–71%）；每輪換新連線的兩組，一則回覆送完的時間是不壓的約 1.8 倍（較早一次在 EPYC 7763 上是 2.4 倍）。主執行緒是整個 serve 行程共用的。記憶體不是理由（見下面 Linux 那張表）。

**Linux 量測**（2026-12-05，GitHub `ubuntu-latest`：4 vCPU（2 實體核）、約 16 GB、swap 在「連線留著」那台是 0、另兩台 3071 MiB（起跑前用量 0）、glibc 2.43、Node 24.22.3；[run 47474946132](https://github.com/DemianLi/nexus-agent/actions/runs/47474946132)，head `6a3c9ec02`）。1,024 條連線看同一則回覆、每 60 ms 一顆，每組先關後開、各起一個 serve 行程接連跑多輪；表裡的時間與 CPU 是各輪的中位數，RSS 是最後一輪的值。**三組拿到的 CPU 型號不同，只能在同一組裡比開與關**。量測端（解壓 1,024 條）跟 serve 在同一台，它的主執行緒開壓縮時是串流時間的 79–88%，整機 4 vCPU 平均用掉 2.5–2.7 個。

| 組（每則字數×輪數；CPU）                         | 送完時間 關／開 | serve CPU 秒 關／開 | 整機 CPU 秒 關／開 | 末輪 RSS 關／開 |
| ------------------------------------------------ | --------------- | ------------------- | ------------------ | --------------- |
| 連線留著（300×20；Xeon 6975P-C）                 | 18.6／18.6 s    | 9.0／28.2           | 17.4／51.0         | 716／880 MiB    |
| 每輪重連（300×20；EPYC 9V45）                    | 18.9／34.3 s    | 14.4／48.7          | 24.9／86.8         | 744／655 MiB    |
| 每輪重連、回覆短（60×80；EPYC 9V74）             | 4.3／7.8 s      | 3.2／11.9           | 5.8／20.9          | 583／506 MiB    |

「末輪 RSS」在重連的兩組是全部斷線之後，連線留著那組是末輪送完 3 秒後。80 輪那一組，開與關的 RSS（各輪全部斷線之後）都隨輪數往上走，開壓縮那組在後 40 輪沒有比不壓的高，所以看不出 deflate 造成的累積；「每輪重連」20 輪的兩次 run，末輪開減關一次 +234、一次 −89 MiB，不拿單次比。連線留著那組開減關（各輪送完 3 秒後）第 1 輪約 253 MiB、第 2 輪約 79 MiB、第 20 輪約 164 MiB，但同一條 thread 一輪接一輪、首條連線的下行量大致逐輪增加。重跑：`.github/workflows/measure-ws-deflate.yml`（手動觸發）。

**macOS 量測**（macOS arm64、12 核、36 GB，2026-12-05；`node lib/serve.js` 單行程，模型是腳本，一個中文字一顆增量，是顆數最多的情況。位元組、記憶體與 CPU 的量具是 `harness/apps/harness/src/measure/ws-deflate-cli.ts`，「`ws` 原廠視窗」那幾列是暫時把 `MUX_DEFLATE` 改成只剩 `level: 1` 量的。這幾張表記憶體是 `footprint`，不能跟上面 Linux 的 RSS 直接比）：

一條連線、一則 1,464 字的回覆（1,490 顆訊息，文字本身 4,358 byte）：

|                      | 上線位元組 | 每顆訊息 | 對文字本身 |
| -------------------- | ---------- | -------- | ---------- |
| 不壓                 | 約 705 KB  | 473 byte | 162 倍     |
| 壓（出貨參數）       | 約 53 KB   | 36 byte  | 12 倍      |
| 壓（`ws` 原廠視窗）   | 約 50 KB   | 33 byte  | 11 倍      |

1,024 條連線（`DEFAULT_MUX_MAX_SOCKETS`，上限）同時看同一則 300 字的回覆、每 60 ms 一顆，不壓量 6 次、壓的兩組各 3 次。記憶體是整個 serve 行程的 `footprint`，不壓時的起點約 290 MiB：

|                      | 開著閒置（每條） | 送完之後（整個行程） | serve CPU | 送完花的時間 |
| -------------------- | ---------------- | -------------------- | --------- | ------------ |
| 不壓                 | 15–21 KiB        | 398–518 MiB          | 6.7–7.6 s | 18.7–20.1 s  |
| 壓（出貨參數）       | 80–92 KiB        | 618–691 MiB          | 21–24 s   | 18.5–18.6 s  |
| 壓（`ws` 原廠視窗）   | 220–224 KiB      | 740–916 MiB          | 24–27 s   | 19.2–22.5 s  |

- **記憶體怎麼估**：macOS 上跑滿 1,024 條時，開壓縮（出貨參數）比不開多約 60–80 MiB（全部閒置）到 100–290 MiB（全部串流過；不壓那一欄各次本身就差約 120 MiB）。zlib 的緩衝是 native 記憶體，不算在 V8 heap 裡，吃的是〈[用 systemd 常駐](#用-systemd-常駐)〉「記憶體上限」留給 heap 以外的那 30%。`per-thread` 下這些連線在前台行程。
- **CPU**：1,024 條同時串流時在約 18 秒的串流裡多約 15 秒 CPU（約每顆訊息 50 µs），壓縮跑在 libuv 的執行緒池，跟檔案讀寫共用。64 條、1,464 字、每 20 ms 一顆（約 31 秒）時，CPU 從 4–6 秒變約 9 秒。
- **事件迴圈很忙時比較慢**：壓縮是非同步的、一條 socket 一次壓一顆。在一條 socket 上開 50 條串流，同時每 5 ms 強制一次完整垃圾回收：不壓 74 ms，壓 4.2 s（不強制回收時壓的那一組 33 ms）。這是人為的壓力，正常負載下沒有量到。
- **逐字顯示**：真的 Chrome、一個分頁、680 顆增量每 20 ms 一顆，開與關各 2 次：到達間隔 p50 21.9–22.0 ms、p95 24.2–24.6 ms 沒有差，p99 從 25.6–26.0 ms 變 29.1–29.9 ms，整段時間 15.0–15.2 s。
- **1,024 條的量法**：量測端是一個行程扛全部連線的解壓，要把量測端 `ws` 的 zlib 並行上限放寬，否則量到的是量測端自己（放寬前出貨參數那一組送完要 35–47 s）。

**心跳**：壓縮是非同步的，serve 改看 TCP 那一層有沒有積壓來認「排過隊才完成的寫入」，所以不回 pong、寫入又沒有在 TCP 排隊的對方，在下行一直送的時候照樣兩拍後斷線；有排隊而排得掉的寫入照舊算活著。

**什麼時候打開**：使用者到 serve 之間的頻寬是瓶頸，而且主機的 CPU 有餘裕。開之前另外考慮：在 serve 前面的 TLS 代理上，靠壓縮後長度推內容的側信道（CRIME／BREACH 那一類，要攻擊者能反覆注入內容又看得到密文長度）。

## 行程模型：`single` 與 `per-thread`

操作步驟見[管理行程模型](operations/process-model.md)，設定、名額與結束碼見[行程模型查閱表](reference/process-model.md)，運作方式見[行程模型怎麼運作](internals/process-model.md)。

## 用 systemd 常駐

步驟見[用 systemd 安裝](operations/systemd.md)，每個值見 [systemd 查閱表](reference/systemd.md)。

## 在 Docker 裡跑

步驟見[用 Docker 安裝](operations/docker.md)，支援的主機與參數見 [Docker 查閱表](reference/docker.md)。

## 升級與回滾

步驟見[升級與回滾](operations/upgrade.md)，資料目錄裡有什麼見[資料目錄查閱表](reference/home-files.md)。

## 執行上限

見[調整執行上限](operations/limits.md)與[執行上限查閱表](reference/limits.md)。

## 前景子代理的核准

見[核准結果的代碼](reference/subagents.md#核准結果的代碼)與[前景子代理怎麼運作](internals/subagents.md#前景子代理)。

## 背景子代理

見[限制背景子代理](operations/limits.md#限制背景子代理)、[子代理查閱表](reference/subagents.md)與[背景子代理怎麼運作](internals/subagents.md#背景子代理)。

## plugin 清單

[管理插件清單](operations/plugins.md)、[插件清單查閱表](reference/plugins.md)、[插件清單的檔案與指令](reference/plugin-files.md)、[系統提示詞](reference/system-prompt.md)、[模型連線](reference/live-model.md)、[每輪標籤](reference/turn-labels.md)、[時間讀數](reference/time-context.md)、[容量與記憶體](reference/capacity.md)、[MCP 工具](reference/mcp-tools.md)、[插件清單怎麼運作](internals/plugin-list.md)、[容量與記憶體怎麼運作](internals/capacity.md)、[模型請求怎麼運作](internals/model-requests.md)

## 核准

步驟見[試一次核准](operations/permissions.md#試一次核准)，各入口的差別見[哪些入口會停下來問人](reference/permissions.md#哪些入口會停下來問人)。測試會讀下面這道指令：

```bash
pnpm --filter @nexus/harness run serve --patch src/approval.patch.yml --process-model single
```

## 評測

見[評測的量測規矩](development/eval.md)。

## 點名子代理

見[點名子代理](reference/subagents.md#點名子代理)與[點名怎麼運作](internals/subagents.md#點名)。

## 瀏覽器時區（`client_time_zone`）

見[瀏覽器時區怎麼運作](internals/client-requests.md#瀏覽器時區)與[升 Node 之前檢查時區名稱](operations/session-log.md#升-node-之前檢查時區名稱)。

## 重送同一句話（請求編號）

見[請求編號怎麼運作](internals/client-requests.md#請求編號)。

## 成本與觀測分頁的口徑與限制

見[成本與觀測分頁查閱表](reference/usage-pages.md)。
