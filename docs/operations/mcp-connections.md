# 處理 MCP 連線問題

這一頁給開發者管理員。頂列沒有 **MCP 連線**，表示你不是開發者管理員，或 serve 是 macOS 原生的開發路徑（見[行程模型](process-model.md)）。

連線由整台主機共用，每個動作都會影響所有對話。開著的對話不用重開。

## 看連線狀態

按頂列的 **MCP 連線**。每台 server 會列出目前的狀態；連不上的，下面寫出上次失敗的時間和原因。畫面開著時每 5 秒自動更新一次。出現「更新失敗，以下是 … 的狀態」時，看到的是舊的。

一直看著這頁而沒做別的事，閒置時間到了照樣會登出。

狀態是**還沒連線**的 server 沒有按鈕。先確認那台 server 開著，再開一條新對話，就會再連一次。

## 重新連線

狀態是**連不上**，或一直停在**連線中**、**重連中**時：

1. 照畫面上的原因處理，確認那台 server 已經恢復。每種原因的意思見[上次失敗的原因](../reference/mcp-connections.md#上次失敗的原因)。
2. 按那一台的**重連**。
3. 等幾秒，確認狀態變成**已連線**。stdio 的 server 剛好正在再試時，要等那一次結束，最久 30 秒。這段時間顯示**連線中**，不用再按。

看到「不確定有沒有做成」時，等畫面更新，照更新後的狀態決定要不要再按。

**連不上**的 server 恢復後，不按也會連上：對話用到它的工具時會先重連，不用等。開的時候拿到這台工具的對話還開著時，出廠設定也會每 30 秒再試一次。寫著「已停止重試」的（那一列的 `reconnect.enabled` 是 `false`）不會自己連，要按**重連**或開新對話。規則見[斷線時的呼叫](../reference/mcp-tools.md#斷線時的呼叫)。

開的時候沒拿到這台工具的對話，恢復後再問一次就會有，不用重開，見[開對話時沒連上](../reference/mcp-tools.md#開對話時沒連上)。

狀態是**沒關乾淨**時，重連會失敗。開一條新對話，會另建一份連線。這時不要按**停用**，停用後就不能再啟用，要重啟 serve 才會恢復。

## 暫時停用一台 server

1. 按那一台的**停用**。從下一次提問起，模型看不到它的工具。正在回答的那一句還看得到，但呼叫會失敗。
2. 要恢復時按**啟用**。連上過的，下一次提問就有工具；`reconnect.enabled` 是 `false` 或還沒連上過的，連上之後才有。

重啟 serve 後，停用會失效。

## 長期停用一台 server

重啟會斷開進行中的對話，所有人也要重新登入。先挑沒有人在用的時候做。

1. 查那台 server 的 `id`，它不一定跟畫面上的名稱一樣。下面的指令印出整份清單，找 `serverName` 是畫面上那個名稱的那一列，看它的 `id`。serve 啟動時帶了 `--patch` 的話，指令最後要加同一組 `--patch`，不然看不到寫在那些檔裡的列。

   用 systemd 部署：

   ```bash
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/serve.js --dump-config
   ```

   用 Docker 部署：

   ```bash
   docker exec nexus-agent node /opt/nexus-agent/current/lib/serve.js --dump-config
   ```

   在原始碼目錄開發：

   ```bash
   pnpm --filter @nexus/harness run serve --dump-config
   ```

2. 在 serve 的 `--patch` 檔加上下面這段。`mcp-crm` 換成剛查到的 `id`。那一列是在同一個檔用 `insert` 加的話，這段寫在 `insert` 後面。

   ```yaml
   - id: mcp-crm
     disabled: true
   ```

3. 重啟 serve，做法照[改密碼和登入規則](accounts.md#改密碼和登入規則)的第 2 步。serve 還沒帶 `--patch` 時，改照[第一次加覆寫檔](accounts.md#第一次加覆寫檔)做。
4. 打開 **MCP 連線**，確認那台不在清單上。`id` 打錯時 serve 只印警告，照樣起來。

要恢復時：

1. 從 `--patch` 檔刪掉第 2 步加的那兩行。檔裡沒有別的列時，內容寫 `[]`。空檔或只有註解的檔案，serve 起不來。
2. 重啟 serve，做法照[改密碼和登入規則](accounts.md#改密碼和登入規則)的第 2 步。
3. 打開 **MCP 連線**，確認那台回到清單上。

狀態、端點和錯誤碼見 [MCP 連線查閱表](../reference/mcp-connections.md)。
