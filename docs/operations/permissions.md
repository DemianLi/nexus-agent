# 管理檔案權限與核准

這一頁給使用者和主機管理者。每個值的意思見[權限查閱表](../reference/permissions.md)，沙箱怎麼擋見[檔案圍堵與沙箱怎麼運作](../internals/sandbox.md)。

**檔案權限防的是模型失手，不是惡意程式。** 多人共用主機要另外加帳號或容器隔離，做法見[多人共用主機的部署清單](../operations.md#多人共用主機的部署清單)。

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
2. 重啟 serve。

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

2. 把 `--patch` 檔放在 `--workspace` 外面。放在裡面 serve 起不來。
3. 重啟 serve。
4. 在對話裡切到 `danger-full-access`，並在確認視窗按確認。

也可以不改 `--patch` 檔，用 `plugin config set permission-presets --file -` 寫進去。用法見 [plugin 清單](../operations.md#plugin-清單)。

要收回時拿掉這一段，再重啟 serve。已經在全開的對話，下次打開會自動收回到預設組，伺服器日誌會有一行 `[權限]`。用 `--sandbox read-only` 起的 serve 要讓它們收到 `read-only`，就在同一列設 `defaultPreset: read-only`。

## 放大家都能讀的檔

`--workspace` 是所有新對話共用的唯讀區，模型看到的路徑是 `/shared/…`。每條新對話改的檔放在各自的私有資料夾。

1. 把參考資料放進 `--workspace` 的資料夾。
2. 要給模型的規則寫在 `--workspace` 根目錄的 `AGENTS.md`。
3. 技能放進 `--workspace` 的 `skills/`，一個技能一個資料夾。
4. 不是技能的資料不要放進 `skills/`。模型會把那裡的內容當成指示。

不要在這個資料夾放符號連結指到外面，模型讀不到。`skills/` 裡有一條這種連結，全部技能都會消失。不想讓模型讀的檔，不要放進來。

## 檢查舊對話留下的指示檔

早期的對話直接把 `--workspace` 當成可寫的資料夾，可能留下新對話會照做的檔。

1. 看 `--workspace` 根目錄有沒有 `AGENTS.md`、`CLAUDE.md`、`AGENTS.local.md`、`CLAUDE.local.md`。
2. 看 `--workspace` 的 `skills/` 裡有哪些技能。
3. 確認每一個都是管理者自己放的，不是的就移走。

## 清掉用不到的私有資料夾

刪除對話不會刪它的私有資料夾，因為裡面是使用者的產出。

1. 在會話日誌的第一行找 `workspaceRoot`，那就是這條對話的私有資料夾。
2. 確認沒有人還要裡面的檔。分支出來的對話跟原本的對話共用同一個資料夾，兩條都不用了才能刪。
3. 刪掉 `$NEXUS_AGENT_HOME/thread-roots/` 底下對應的那一個。

## serve 說路徑重疊、起不來

1. 看訊息列出哪幾個路徑跟 `--workspace` 重疊。
2. 選一種做法：
   - 把 `.env` 搬到工作區外面，或改用啟動環境給值。
   - 把 `NEXUS_AGENT_HOME` 設到工作區外面。
   - 換一個不重疊的 `--workspace`。
3. 重啟 serve。

沒有跳過這道檢查的旗標。harness home 也不要放在 git 倉庫裡，否則 `git add -A` 會把模型寫的檔一起加進去。

## 確認沙箱有作用

搜尋檔案和記錄改動用的外部程式跑在沙箱裡。

1. 在伺服器日誌找 `沙箱：` 開頭的那一行。serve 每次起動都會印。
2. 是「完整強制」就不用處理。
3. 是別的，照[沙箱狀態](../reference/permissions.md#沙箱狀態)找原因。
4. 說主機沒有 Landlock 時，執行 `cat /sys/kernel/security/lsm`。沒有 `landlock` 就在開機參數 `lsm=` 加上它，再重開機。

改了主機的全域 git 設定之後，也要重啟 serve。

## 讓 MCP server 跑在沙箱裡

只有 Linux 可以。沙箱裡連不到網路，要連外的 server 不能用。

1. 在那一列的 `connection` 加 `sandbox`。`readable` 列它要讀的資料夾，`writable` 列它要寫的。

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
3. 重啟 serve。
4. 開一條新對話，叫模型用這台 server 的一個工具。連不上時看伺服器日誌。

不要用 root 或帶 `CAP_NET_RAW` 的帳號起 serve，那會讓沙箱擋不完網路。路徑的限制見 [MCP server 的沙箱](../reference/permissions.md#mcp-server-的沙箱)。

## 在開發機上用搜尋

Mac 沒有沙箱，`grep` 和 `glob` 在兩組出廠權限下都不能用。從原始碼在 Linux 上跑，也要先編好沙箱程式。

1. 選一種做法：
   - Mac：在 Linux 容器裡起 serve。
   - Mac：照[開放全開權限](#開放全開權限)加回全開，切到那一組。這時沒有沙箱。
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
