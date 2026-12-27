# 調整執行上限

這一頁給主機管理者。每個上限的出廠值和意思見[執行上限查閱表](../reference/limits.md)。

下面的 `systemctl`、`journalctl`、`sudo` 指令與主機上的資料夾路徑只適用 systemd 部署。[Docker 部署](../operations.md#在-docker-裡跑)用 `docker stop -t 45 nexus-agent` 停、`docker start nexus-agent` 起、`docker logs nexus-agent` 看日誌。`docker restart` 沿用當初 `docker run` 的參數：要改啟動參數、環境變數或掛載，得 `docker rm` 後重新 `docker run`。`--patch` 檔做進映像的，改了要重建映像，再重新建容器。

`--patch` 檔裡一列都不剩時，內容要寫成 `[]`。空檔或只剩註解的檔會讓 serve 起不來。要刪掉整個檔的話，先從啟動指令拿掉 `--patch`。

## 改一個上限

重啟會斷開進行中的對話，所有人也要重新登入。先挑沒有人在用的時候做。

1. 在 serve 的 `--patch` 檔加上要改的那一列。`config` 是整份取代，沒寫的欄位會回到程式的預設值，所以同一列的其他欄位也要寫。

   一輪最多跑 60 分鐘：

   ```yaml
   - id: turn-timeout
     config:
       timeoutMs: 3600000
   ```

   一輪最多走 200 步：

   ```yaml
   - id: recursion-limit
     config:
       limit: 200
   ```

   同一步最多同時跑 4 個工具：

   ```yaml
   - id: agent-loop
     config:
       maxParallelToolCalls: 4
   ```

2. 重啟 serve。查閱表寫「新對話」生效的列不用重啟，存檔後新開的對話就會套用。

   ```bash
   sudo systemctl restart nexus-agent
   ```

3. 看啟動輸出。改的是一輪的時間時，`一輪的時鐘：…` 那一行會寫新的毫秒數。

數值寫錯時 serve 可能起不來，訊息會指出是哪一列。改回來再重啟。

CLI 只跑一次要用不同的步數時，加 `--recursion-limit <n>`，不用改檔案。

## 有人說「步數用完了」

1. 請對方把問題縮小，或接著問下一句。那一輪查到的東西可能不完整，不能當成結論。
2. 常常發生時，照[改一個上限](#改一個上限)調高 `recursion-limit`。

腳本包著 CLI 的一次性模式時，用退出碼分辨。`2` 是步數用完，`1` 是其他失敗。

## 有一輪停不下來

一輪到了時間，serve 會停掉它。正在跑的工具要等它自己結束。

1. 在伺服器日誌找 `[時鐘] thread` 或 `[背景子代理]` 開頭的 `warn`。它會寫出還沒結束的工具名。
2. 檢查那個工具。它自己沒有逾時，或不理會中止，就會卡在這裡。

## 打開目標功能

目標讓模型自己一輪接一輪做，直到完成。這個功能出廠是關的。

1. 在 serve 的 `--patch` 檔加上：

   ```yaml
   - id: goal
     disabled: false
   ```

2. 決定目標每次最多自己跑幾輪。出廠是 20。要改就再加上：

   ```yaml
   - id: goal-round-cap
     config:
       limit: 50
   ```

3. 重啟 serve。

   ```bash
   sudo systemctl restart nexus-agent
   ```

4. 看啟動輸出的 `續行：…` 那一行，確認狀態和上限。

不要目標自己續行時，在 serve 的啟動指令加 `--no-goal-driver`。CLI 相反，要加 `--goal-driver` 才會續行。CLI 沒有人能核准，需要核准的操作會一直被拒，每次都用掉一輪。

## 暫停和恢復目標

1. 在輸入框打 `/goal pause`。正在跑的那一輪會停下來，停在核准時也可以用。
2. 要繼續時打 `/goal resume`。續行的輪數從 0 重新算。

停止按鈕只停這一輪和自動續行，目標仍是進行中。要繼續一樣打 `/goal resume`。

一輪正在跑時，除了 `/goal pause`，其他 `/goal` 指令和 `/plan` 都要等它跑完。

目標因為 `round-limit` 停下來時，`/goal resume` 會被拒絕。先請模型調高目標的 `max_goal_rounds`，再恢復。

## 限制背景子代理

主機上的背景子代理總數，最多是「開著的對話數 × 每條對話的上限」。

1. 在 serve 的 `--patch` 檔加上這一列。少寫 `backgroundMode` 的話，背景子代理會整個關掉。

   ```yaml
   - id: background-subagents
     config:
       backgroundMode: continuable
       maxActiveSubagents: 4
   ```

   不想讓子代理用某些工具時，在同一列加上 `toolFilter`。主對話不受影響。

   ```yaml
   - id: background-subagents
     config:
       backgroundMode: continuable
       maxActiveSubagents: 4
       toolFilter:
         deny: [write_file, edit_file, delete]
   ```

2. 重啟 serve。工具名寫錯時，serve 會起不來。

   ```bash
   sudo systemctl restart nexus-agent
   ```

完全不要背景子代理時，把 `backgroundMode` 設成 `one-shot`。

## 停掉一個背景子代理

停止按鈕只停主對話，背景子代理會繼續跑。

1. 在對話裡展開那張委派卡。
2. 按**只停這個子代理**。

排著的工作會暫停，下一次有人對它說話才繼續。serve 重啟後，暫停中的工作會消失。

## 讓模型替子代理選模型

1. 在 serve 的 `--patch` 檔加上這一列。`allowedModels` 填 `live-model` 型錄裡的 `id`。

   ```yaml
   - id: subagent-model-selection
     config:
       enabled: true
       allowedModels:
         - 'nvidia/nemotron-3.5-lightning-30b-a3b'
   ```

2. 重啟 serve。模型不在型錄裡時，serve 會起不來。

   ```bash
   sudo systemctl restart nexus-agent
   ```

3. 看啟動輸出有沒有這一列的警告。清單是空的或有重複時，serve 照樣啟動，但這個功能是關的。

只有之後新開的對話會套用。舊對話照它建立時的設定：把這個功能關掉之後，打開時建立的對話仍然可以選。

## 搜尋漏了檔案

`grep` 或 `glob` 的結果寫著 `unreadable (permission denied)` 時，工作區裡有 serve 沒權限讀的檔。

1. 找出 serve 的執行帳號讀不到的檔和資料夾。

   ```bash
   sudo -u nexus-agent find /srv/nexus-agent/workspace ! -readable
   ```

2. 要讓它們被搜到，就給那個帳號讀取權限。

每次搜尋都回 `SEARCH_FAILED` 時，看啟動輸出的 `搜尋（grep）：` 那一行。寫著「不可用」就是安裝的檔案壞了，重新安裝。
