# 保管會話日誌

這一頁給主機管理者。會話日誌記著使用者說的每句話、模型的每則回覆，以及工具讀到的檔案內容與指令輸出，裡面可能有秘密。檔案位置、錯誤碼和欄位見[會話日誌查閱表](../reference/session-log.md)。

指令裡的 `/var/lib/nexus-agent` 是 systemd 部署的 harness home。你的 `NEXUS_AGENT_HOME` 不同時，換成你的。

打開遙測時，這些內容也會原樣送出去。部署的脫敏規則只改送出去的那一份，主機上的日誌仍是原文。

## 換日誌的位置

1. 停掉 serve。

   ```bash
   sudo systemctl stop nexus-agent
   ```

2. 建一個只有 serve 執行帳號能讀寫的資料夾。不要放在 `--workspace` 底下，否則 serve 起不來。也不要放在 `/tmp` 這類會被清掉的地方。

   ```bash
   sudo install -d -m 0700 -o nexus-agent -g nexus-agent /srv/nexus-agent/session-logs
   ```

3. 要保留舊對話，就把 `/var/lib/nexus-agent/sessions/` 裡的東西搬進新資料夾，擁有者和權限不變。
4. 在 serve 的啟動指令加 `--session-log /srv/nexus-agent/session-logs`。
5. 啟動 serve。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl start nexus-agent
   ```

6. 看啟動輸出的 `會話日誌：` 那一行，確認是新位置。

## 不把對話寫到磁碟

關掉之後，對話只在記憶體裡。serve 重啟後對話就沒了，網頁也列不出對話、不能刪除和復原。

1. 確認啟動指令沒有 `--session-log`。有的話 serve 會起不來。
2. 在 serve 的 `--patch` 檔加上：

   ```yaml
   - id: session-persistence
     disabled: true
   ```

3. 重啟 serve。

   ```bash
   sudo systemctl restart nexus-agent
   ```

4. 看啟動輸出的 `會話日誌：` 那一行，要寫著「只在記憶體裡」。

以前寫下的日誌不會刪掉，要清就自己清。serve 仍會在 home 寫跟對話無關的檔，例如 `serve.lock` 和附件資料夾。

## 停掉 serve

1. 送一次停止訊號，等它自己結束。

   ```bash
   sudo systemctl stop nexus-agent
   ```

2. 在伺服器日誌找 `serve 收尾逾時` 和其他收尾錯誤。有的話，最後幾筆對話可能沒有寫進磁碟。

出廠設定最久要 41 秒才停完，所以監管程式的停止逾時要大於 41 秒。不要連送兩次訊號，第二次會強制結束對話行程，還沒寫完的內容會丟掉。

退出碼 `0` 不代表每條對話都收好了，見[退出碼](../reference/session-log.md#serve-的退出碼)。

## 接著上一次的對話

網頁的對話不用做任何事，重啟後打開就會接上。停在核准或提問時重啟，那張卡就不會回來。

CLI 要自己指定：

1. 切到上一次執行時的同一個目錄。
2. 找到上一次印出的 `會話日誌：` 那個目錄。
3. 加 `--resume <那個目錄>` 執行。上一次給過 `--workspace` 的話，這次也要給同一個。

   ```bash
   pnpm --filter @nexus/harness run cli --resume <那個目錄>
   ```

`--resume` 不能跟 `--sandbox` 或 `--session-log` 一起用。沙箱模式照日誌回來，要改就接上之後打 `/permission`。目標會停著，要打 `/goal resume` 才繼續。

印出「這條對話推不回模型歷史，第一輪會失敗」時，這份日誌接不下去，要另開一條新對話。

## 復原刪掉的對話

刪掉的對話預設 30 天內可以復原：

1. 在網頁側欄最下面打開**最近刪除**。
2. 找到那條對話，按**復原**。

用帳號登入的人只看得到自己刪的。

超過期限時，檔案還在，但要手動搬：

1. 停掉 serve。

   ```bash
   sudo systemctl stop nexus-agent
   ```

2. 備份 `/var/lib/nexus-agent/thread-deletions.json`。
3. 打開這個檔，在 `deleted` 找到那條對話。它的 `items` 是要搬的檔名和資料夾名。
4. 把這些項目從 `sessions-deleted/<專案格>/` 搬回 `sessions/<專案格>/`。有給 `--session-log` 的話，搬回那個目錄底下的 `<專案格>/`。
5. 從 `deleted` 刪掉那一筆，存檔。只搬檔案不改這一筆，對話不會回來。
6. 啟動 serve。

   ```bash
   sudo systemctl start nexus-agent
   ```

要查誰刪了什麼：

```bash
sudo -u nexus-agent tail -n 20 /var/lib/nexus-agent/thread-deletions.log.jsonl
```

serve 不會永久刪除存放區裡的東西。要釋放空間，得自己處理。

## 對話刪不掉

刪除會先停掉正在跑的一輪。如果還有話排在後面，等 30 秒後會失敗，對話留在原處。

1. 打開那條對話，刪掉排在後面的每一句話。
2. 再刪除一次對話。

## 改存放區的位置或期限

1. 在 serve 的 `--patch` 檔加上這一列。`path` 要寫絕對路徑，`graceDays` 是 1 到 3650。

   ```yaml
   - id: thread-deletion-store
     config:
       path: /srv/nexus-agent/deleted-threads
       graceDays: 60
   ```

2. 停掉 serve。

   ```bash
   sudo systemctl stop nexus-agent
   ```

3. 把舊位置裡的東西全部搬到新位置。serve 不會自動搬。
4. 啟動 serve。

   ```bash
   sudo systemctl start nexus-agent
   ```

出廠位置還有檔時，啟動輸出會警告並附上搬移指令。從一個自訂位置換到另一個，或換回出廠位置，都不會警告。

## 對話打不開

1. 看網頁或回應裡的錯誤碼，在[打開對話的錯誤碼](../reference/session-log.md#打開對話的錯誤碼)找到意思。
2. 錯誤碼是 `unknown_error` 時，用對話編號查伺服器日誌。原因寫在 `建不起來：` 後面。

   ```bash
   sudo journalctl -u nexus-agent | grep '建不起來'
   ```

3. 原因是 `v0.5.19 以前寫的舊兩檔佈局` 時，先用 v0.6.x 打開並續接那條對話一次，再換回這一版。做法見 [v0.6.3 的升級指南](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/upgrade-guide/v0.6.3/drop-two-file-session-layout/guide.md)。
4. 原因是 `存檔壞了` 時，這份日誌接不回來。請對方另開一條新對話。

## 修好壞掉的附件

伺服器日誌寫著 `內容對不上它的雜湊` 時，存下來的檔案壞了。

1. 從那一行抄下 `sha256:` 後面的雜湊。只有模型說圖「no longer available」時，它附的是前八碼，用前八碼找檔。
2. 把壞掉的檔移走。`<雜湊>` 換成完整的雜湊，`<前兩碼>` 換成它的前兩碼。

   ```bash
   sudo mv /var/lib/nexus-agent/attachments/v1/file-objects/<前兩碼>/<雜湊> /root/
   ```

3. 請對方用同一個檔名重傳同一個檔。內容一樣時，舊對話也會恢復。

圖片存的是轉過的版本。升級過 nexus-agent 之後，重傳同一張圖可能轉出不同的結果，舊對話就讀不回來，要在對話裡重新附上。

伺服器日誌寫的是 `送模型的圖做不出來` 時，檔案沒有壞，不用照上面做。請對方把圖另存成 PNG 或 JPEG，再附一次。

## 清出磁碟空間

1. 看哪一個資料夾最大。

   ```bash
   sudo du -sh /var/lib/nexus-agent/*
   ```

2. 照下表處理。

   | 資料夾 | 能不能刪 |
   | --- | --- |
   | `cache/attachments/` | 隨時可以刪。之後用到那些圖時會重新轉 |
   | `tool-results/` | 每次啟動會清掉超過 30 天的，天數由 `tool-result-stash` 決定 |
   | `attachments/` | 不會自動清。刪掉後，用到它的對話會讀不到那個檔 |
   | `sessions-deleted/` | 不會自動清。刪掉後就不能復原 |
   | `sessions/` | 不要手動刪，請從網頁刪除對話 |

會話資料夾裡結尾是 `.tmp` 的檔是當機留下的，停掉 serve 之後可以刪。

## 查一份日誌當時的設定

日誌的第一行記著寫它的程式版本和插件清單。

1. 在原始碼目錄掃描日誌。它只讀，每份日誌印一行。

   ```bash
   pnpm --filter @nexus/harness eval:sessions scan <目錄>
   ```

2. 用同一組 `--patch`，印出現在的設定。

   ```bash
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/serve.js --dump-config
   ```

3. 比對每一列的 `name` 和 `id`。不要拿啟動輸出的 `plugin：` 那一行來比，那是另一種名字。

日誌記的是設定寫了什麼。某一列當時因為錯誤沒有掛上，要看那一次的啟動輸出。

## 升 Node 之前檢查時區名稱

不同版本的 Node 對同一個時區可能有不同的正式名稱。名稱對不上時，升級當下還沒跑完或還排著的話會失敗一次。

1. 請大家等正在跑的對話結束，並清空排著的話。做到這一點，就算名稱不同也不會有人碰到。
2. 用**新版**的 Node 執行下面這段。`HOME_DIR` 換成你的 harness home。有給 `--session-log` 的話，把 `$HOME_DIR/sessions` 換成那個目錄。用讀得到日誌的帳號執行。

   ```bash
   HOME_DIR=/var/lib/nexus-agent
   (
   set -o pipefail
   [ -d "$HOME_DIR/sessions" ] || { echo "找不到 $HOME_DIR/sessions：HOME_DIR 設錯了" >&2; exit 2; }
   { grep -rhoE '"clientTimeZone":"[^"]*"' "$HOME_DIR/sessions" || [ $? -eq 1 ]; } | sed -E 's/.*:"([^"]*)"$/\1/' | sort -u | node -e "
   const names = require('fs').readFileSync(0, 'utf8').split('\n').filter(Boolean);
   let bad = 0;
   for (const name of names) {
     let canonical = null;
     try { canonical = new Intl.DateTimeFormat('en-US', { timeZone: name }).resolvedOptions().timeZone; } catch {}
     if (canonical !== name) { bad += 1; console.log(name + ' -> ' + canonical); }
   }
   console.log(names.length + ' 個名字，' + bad + ' 個不是這個 Node 的正規名');
   process.exit(bad === 0 ? 0 : 1);
   "
   )
   echo "退出碼 $?"
   ```

3. 看退出碼。

   | 退出碼 | 意思 |
   | --- | --- |
   | `0` | 沒有問題，可以升 |
   | `1` | 有名稱會變。先做完第 1 步再升 |
   | `2` | 目錄設錯了 |
   | 其他 | 讀不到某些檔 |

升級後才撞到的話，錯誤訊息是 `browser time zone must be canonical`。請對方再送一次，不用改日誌。
