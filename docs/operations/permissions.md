# 管理檔案權限與核准

這一頁給使用者和主機管理者。每個值的意思見[權限查閱表](../reference/permissions.md)，沙箱怎麼擋見[檔案圍堵與沙箱怎麼運作](../internals/sandbox.md)。

**檔案權限防的是模型失手，不是惡意程式。** 多人共用主機要另外加帳號或容器隔離，做法見[多人共用主機的部署清單](../operations.md#多人共用主機的部署清單)。

## 改了設定之後怎麼重啟

下面各節和[放金鑰](credentials.md)說的「重啟 serve」，照改了什麼來做。重啟會中斷進行中的對話，所有人要重新登入。

| 改了什麼 | systemd 部署 | Docker 部署 |
| --- | --- | --- |
| 只改檔的內容：`--patch` 檔、`.env`、用 `plugin` 指令寫的設定 | `sudo systemctl restart nexus-agent` | `docker restart nexus-agent`。放在映像裡的 `--patch` 檔要重建映像，再照下一列移除容器重開 |
| 改啟動旗標、環境變數或掛載 | 改單元檔（用 `EnvironmentFile=` 的話改那個檔），`sudo systemctl daemon-reload`，再 `sudo systemctl restart nexus-agent` | `docker stop -t 45 nexus-agent`、`docker rm nexus-agent`，再用新的參數 `docker run`。`docker restart` 沿用舊參數。移除前先確認 home 和工作區都有掛 volume |

- systemd 的服務連續起不來而停在 `failed` 時，修好原因後先 `sudo systemctl reset-failed nexus-agent`，再 `sudo systemctl start nexus-agent`。
- `--patch` 檔的擁有者要是 serve 的帳號，群組和其他人不能寫，它上面的每一層目錄也一樣，否則 serve 起不來。用 `sudo` 放檔的例子：`sudo install -m 0600 -o nexus-agent -g nexus-agent permissions.yml /etc/nexus-agent/permissions.yml`。`/etc/nexus-agent` 要先建好。

## 切換一條對話的權限

只有起 serve 時給了 `--workspace` 才能切。一輪還在跑的時候不能切。

1. 在輸入框下方的權限選單選一組。也可以送出 `/permission read-only`。
2. 看到「權限組合從 … 換成 …」就是切好了。

只送 `/permission` 會列出目前是哪一組、可寫的資料夾在哪裡，以及切得過去的組。出廠有兩組：

- `workspace-write`：可以改自己工作區的檔。新對話從這一組開始。
- `read-only`：只能讀。

## 模型要求改檔時決定要不要核准

在 `read-only` 裡，模型改檔會被擋。它可以請你准它改一個檔。

1. 看核准卡上的檔名、要升到哪一格，和它寫的理由。
2. 按核准或拒絕。

核准只管那一個檔的下一次改動，用完就沒了，這條對話仍是 `read-only`。要讓它連續改檔，就切到 `workspace-write`。

## 讓新對話從唯讀開始

1. 在 serve 的啟動指令加 `--sandbox read-only`，要跟 `--workspace` 一起給。
2. [重啟 serve](#改了設定之後怎麼重啟)。這是改啟動旗標。

要還原就拿掉這個旗標，同樣重啟。

這只影響新對話。舊對話照自己紀錄裡的值。

## 開放全開權限

全開是 `danger-full-access`。模型經符號連結可以改到工作區外的檔，而且不會問你：要人點頭的事一律直接回絕。

**多人共用的主機不要開。** 登入這台 serve 的每個人都切得到。

1. 在 serve 的 `--patch` 檔加上這一段。`presets` 會整份換掉，所以原本那兩組也要寫，漏寫的就沒有了。

   ```yaml
   - id: permission-presets
     config:
       presets:
         read-only:
           sandbox: read-only
           approval: ask
           description: 只能讀，不能改檔；要改動時先問你。
         workspace-write:
           sandbox: workspace-write
           approval: ask
           description: 可以寫工作區；要超出時先問你。
         danger-full-access:
           sandbox: danger-full-access
           approval: never
           description: 經符號連結寫得到工作區外，而且不問你：要人點頭的事一律直接回絕。
   ```

2. 把 `--patch` 檔放在 `--workspace` 外面。放在裡面 serve 起不來。原本沒有給 `--patch` 的，啟動指令要加上 `--patch <檔的絕對路徑>`。
3. [重啟 serve](#改了設定之後怎麼重啟)。
4. 在對話裡切到 `danger-full-access`。從權限選單切時，在確認視窗按「切換」。

### 改用 `plugin` 指令寫

也可以不改 `--patch` 檔，把設定寫進 harness home 的變更紀錄。兩種做法擇一。

1. 建一個檔 `permissions.yml`，內容是上面 `config:` 底下那些行：從 `presets:` 開始，不含 `- id:` 和 `config:`。整段 `- id: …` 會被拒收。
2. 照部署方式執行一條。帳號、`NEXUS_AGENT_HOME`、`--workspace` 要跟 serve 一樣。serve 有給 `--patch` 的話，也照樣給。

   ```bash
   # 原始碼（<工作區> 寫絕對路徑）
   pnpm --filter @nexus/harness run plugin config set permission-presets --file - --workspace <工作區> < permissions.yml

   # systemd
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/plugin-cli.js config set permission-presets --file - --workspace /srv/nexus-agent/workspace < permissions.yml

   # Docker
   docker exec -i nexus-agent node /opt/nexus-agent/current/lib/plugin-cli.js config set permission-presets --file - --workspace /srv/nexus-agent/workspace < permissions.yml
   ```

3. [重啟 serve](#改了設定之後怎麼重啟)。新對話不重啟也會拿到新設定，開著的對話要重啟才換。

其他說明見 [plugin 清單](../operations.md#plugin-清單)。

### 收回全開

怎麼加的就怎麼收。

| 怎麼加的 | 怎麼收 |
| --- | --- |
| `--patch` 檔 | 刪掉那一段。檔裡沒有別的內容時寫 `[]`，空檔或只有註解 serve 起不來 |
| `plugin` 指令 | 用上面同一條指令，把 `config set permission-presets --file -` 換成 `config reset permission-presets`，不用 `< permissions.yml`。只刪 `--patch` 檔收不回這一種 |
| 兩種都做過 | 先刪 `--patch` 那一段，再 `config reset`。順序反了，`config reset` 會說被 `--patch` 蓋掉而拒絕 |

收完[重啟 serve](#改了設定之後怎麼重啟)。已經在全開的對話，下次打開會自動收回到預設組，伺服器日誌會有一行 `[權限]`。

用 `--sandbox read-only` 起的 serve 要讓它們收到 `read-only`，就設 `defaultPreset: read-only`。之後新對話也從 `read-only` 開始，`--sandbox` 只能不給或給 `read-only`。

- `--patch` 檔：那一段改成下面這樣，不要整段刪掉。

  ```yaml
  - id: permission-presets
    config:
      defaultPreset: read-only
  ```

- `plugin` 指令：把 `permissions.yml` 的內容換成一行 `defaultPreset: read-only`，再跑一次 `config set`。這會整份換掉原本的設定，全開也就拿掉了，不用另外 `config reset`。

## 放大家都能讀的檔

`--workspace` 是所有新對話共用的唯讀區，模型看到的路徑是 `/shared/…`。每條新對話改的檔放在各自的私有資料夾。

1. 把參考資料放進 `--workspace` 的資料夾。serve 的帳號要讀得到。用 systemd 部署：`sudo install -m 0644 -o nexus-agent -g nexus-agent <檔> /srv/nexus-agent/workspace/`。用 Docker：`docker cp <檔> nexus-agent:/srv/nexus-agent/workspace/`，檔要讓 uid 10001 讀得到。
2. 要給模型的規則寫在 `--workspace` 根目錄的 `AGENTS.md`。
3. 技能放進 `--workspace` 的 `skills/`，一個技能一個資料夾。
4. 不是技能的資料不要放進 `skills/`。模型會把那裡的內容當成指示。

不要在這個資料夾放符號連結指到外面，模型讀不到。`skills/` 裡有一條這種連結，全部技能都會消失。不想讓模型讀的檔，不要放進來。

## 檢查舊對話留下的指示檔

早期的對話直接把 `--workspace` 當成可寫的資料夾，可能留下新對話會照做的檔。

1. 看 `--workspace` 根目錄有沒有 `AGENTS.md`、`CLAUDE.md`、`AGENTS.local.md`、`CLAUDE.local.md`。
2. 看 `--workspace` 的 `skills/` 裡有哪些技能。
3. 確認每一個都是管理者自己放的，不是的就移走。用 systemd 部署時要加 `sudo`。

## 清掉用不到的私有資料夾

刪除對話不會刪它的私有資料夾，因為裡面是使用者的產出。

1. 在 `$NEXUS_AGENT_HOME/thread-roots/` 底下選定準備刪的資料夾，名字是 `thread-<編號>`。要從對話找的話，看它的會話日誌第一行的 `workspaceRoot`。
2. 用這個名字，在會話日誌的根和已刪除對話的存放區都搜一次。`<編號>` 換成實際的值：

   ```bash
   # systemd
   sudo -u nexus-agent grep -rl 'thread-<編號>' /var/lib/nexus-agent/sessions /var/lib/nexus-agent/sessions-deleted

   # Docker
   docker exec nexus-agent grep -rl 'thread-<編號>' /var/lib/nexus-agent/sessions /var/lib/nexus-agent/sessions-deleted
   ```

   兩個位置都可能改過，改過就換掉上面的路徑。改之前的位置還有檔的話，也要一起搜。

   - 會話日誌的根：`--session-log` 給的目錄，沒給就是 `<home>/sessions`。serve 起動時 `會話日誌：…` 那一行只印其中一個工作目錄的子資料夾，不能拿來當根。
   - 存放區：`thread-deletion-store` 那一列的 `path`，沒寫就是 `<home>/sessions-deleted`。`grep` 說找不到這個資料夾，代表還沒有對話被刪到這裡。
3. 看列出來的日誌，路徑裡有對話的編號。除了確定不要的那幾條對話，還有別的日誌提到它，就不能刪。
   - 分支出來的對話跟原本的對話共用同一個資料夾，每一條都不用了才能刪。
   - 在存放區的是[已刪除的對話](../operations.md#已刪除存放區)，寬限期內還可以復原。私有資料夾刪了就沒了，復原對話也拿不回裡面的檔。
   - 一份都沒列出來也先不要刪，回頭核對名字和兩個位置。
4. 刪掉 `$NEXUS_AGENT_HOME/thread-roots/` 底下對應的那一個。刪了救不回來。systemd 部署：`sudo -u nexus-agent rm -r /var/lib/nexus-agent/thread-roots/thread-<編號>`。Docker：`docker exec nexus-agent rm -r /var/lib/nexus-agent/thread-roots/thread-<編號>`。

## serve 說路徑重疊、起不來

1. 看訊息列出哪幾個路徑跟 `--workspace` 重疊。
2. 選一種做法：
   - 把 `.env` 搬到工作區外面，或改用啟動環境給值。金鑰不要寫在單元檔的 `Environment=`，`systemctl show` 看得到。
   - 把 `NEXUS_AGENT_HOME` 設到工作區外面。新資料夾要屬於 serve 的帳號、權限 `0700`，例如 `sudo install -d -m 0700 -o nexus-agent -g nexus-agent <新的 home>`。帳號、金鑰和舊對話留在原本的 home，不會跟著走。
   - 換一個不重疊的 `--workspace`。新資料夾同樣先建好：`sudo install -d -m 0755 -o nexus-agent -g nexus-agent <新的資料夾>`。早期直接用舊資料夾的對話會打不開。
3. [重啟 serve](#改了設定之後怎麼重啟)。改了旗標、環境變數或掛載，照第二列做。

沒有跳過這道檢查的旗標。harness home 也不要放在 git 倉庫裡，否則 `git add -A` 會把模型寫的檔一起加進去。

## 確認沙箱有作用

搜尋檔案和記錄改動用的外部程式跑在沙箱裡。

1. 在伺服器日誌找 `沙箱：` 開頭的那一行。serve 每次起動都會印。
2. 是「完整強制」就不用處理。
3. 是別的，照[沙箱狀態](../reference/permissions.md#沙箱狀態)找原因。
4. 說主機沒有 Landlock 時，在主機上執行 `cat /sys/kernel/security/lsm`，Docker 部署要在宿主上看，容器裡沒有這個檔。沒有 `landlock` 就在開機參數 `lsm=` 加上它，再重開機。

改了主機的全域 git 設定之後，也要重啟 serve。

## 讓 MCP server 跑在沙箱裡

只有 Linux 可以。沙箱裡連不到網路，要連外的 server 不能用。

1. 在那一列的 `connection` 加 `sandbox`。`readable` 列它要讀的資料夾，`writable` 列它要寫的。列出的資料夾要先存在，寫入用的要屬於 serve 的帳號，例如 `sudo install -d -m 0700 -o nexus-agent -g nexus-agent /var/lib/mcp-data`。

   ```yaml
   connection:
     transport: stdio
     command: node
     args: [/opt/mcp/server.js]
     sandbox:
       readable: [/opt/mcp]
       writable: [/var/lib/mcp-data]
   ```

2. 把 server 的程式碼、相依套件和直譯器都列進 `readable`。放在 `/usr` 這類系統目錄的不用列。
3. [重啟 serve](#改了設定之後怎麼重啟)。
4. 開一條新對話，叫模型用這台 server 的一個工具。連不上時看伺服器日誌。

不要用 root 或帶 `CAP_NET_RAW` 的帳號起 serve，那會讓沙箱擋不完網路。路徑的限制見 [MCP server 的沙箱](../reference/permissions.md#mcp-server-的沙箱)。

## 在開發機上用搜尋

Mac 沒有沙箱，`grep` 和 `glob` 在兩組出廠權限下都不能用。從原始碼在 Linux 上跑，也要先編好沙箱程式。

1. 選一種做法：
   - Mac：在 Linux 容器裡起 serve。
   - Mac：照[開放全開權限](#開放全開權限)加回全開，切到那一組。這時沒有沙箱。不用了照[收回全開](#收回全開)收。
   - Linux 原始碼：照[編譯說明](../../harness/native/sandbox-spawner/README.md)編好，把執行檔放到 `harness/native/nexus-sandbox-spawner`。
2. 重啟 serve，再[確認沙箱有作用](#確認沙箱有作用)。

serve 說執行檔在舊位置時，照訊息搬到 `harness/native/`。

## 試一次核准

出廠清單沒有要核准的工具。這個範例把 `write_file` 標成要核准，用假模型，不需要 key。

1. 先[建一個帳號](../operations.md#帳號密碼登入)，再跑一次 `pnpm build`。
2. 在 repo 根目錄起 serve：

   ```bash
   pnpm --filter @nexus/harness run serve --patch src/approval.patch.yml --process-model single
   ```

3. 打開 serve 印的網址，登入，送出任何一句話。
4. 核准卡出現時按核准或拒絕。兩種都會繼續跑完。

一次有好幾個工具要核准時，你的決定套用到全部。
