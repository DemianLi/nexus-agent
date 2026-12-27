# 保管會話日誌

這一頁給主機管理者。會話日誌記著使用者說的每句話、模型的每則回覆，以及工具讀到的檔案內容與指令輸出，裡面可能有秘密。檔案位置、錯誤碼和欄位見[會話日誌查閱表](../reference/session-log.md)。

指令裡的 `/var/lib/nexus-agent` 是 systemd 部署的 harness home。你的 `NEXUS_AGENT_HOME` 不同時，換成你的。

下面的 `systemctl`、`journalctl`、`sudo` 指令與主機上的資料夾路徑只適用 systemd 部署。[Docker 部署](docker.md)用 `docker stop -t 45 nexus-agent` 停、`docker start nexus-agent` 起、`docker logs nexus-agent` 看日誌。`docker restart` 沿用當初 `docker run` 的參數：要改啟動參數、環境變數或掛載，得 `docker rm` 後重新 `docker run`，原本有的參數和掛載都要帶。`--patch` 檔做進映像的，改了要重建映像，再重新建容器。

在 Docker 裡把日誌或存放區放到 `/var/lib/nexus-agent` 以外時，那個位置也要掛 volume，否則移除容器會連資料一起刪掉。掛進去的資料夾要屬於 uid 10001，權限 0700。

`--patch` 檔裡一列都不剩時，內容要寫成 `[]`。空檔或只剩註解的檔會讓 serve 起不來。要刪掉整個檔的話，先從啟動指令拿掉 `--patch`。

打開遙測時，這些內容也會原樣送出去。部署的脫敏規則只改送出去的那一份，主機上的日誌仍是原文。

## 備份與還原

日誌要跟附件、每條對話的檔案和刪除紀錄對得上，所以備份整個資料目錄，不要只挑 `sessions/`。用設定搬到別處的目錄也要一起備份，見[不在資料目錄裡的檔](../reference/home-files.md#不在資料目錄裡的檔)。

`<日期>` 換成實際的值。不同次要用不同的，否則會蓋掉上一次的備份。備份裡有密碼雜湊和 API key，不要放到別人讀得到的地方。

### 備份

1. 停掉 serve，確認沒有東西還在寫。要印「沒有 serve」。

   ```bash
   sudo systemctl stop nexus-agent
   sudo -u nexus-agent flock -n /var/lib/nexus-agent/serve.lock true && echo 沒有 serve
   ```

2. 打包。最後印的那一行開頭要是 `600`。

   ```bash
   sudo mkdir -p /var/backups
   sudo sh -c 'umask 077; tar -cpf /var/backups/nexus-agent-home-<日期>.tar -C /var/lib nexus-agent'
   sudo stat -c '%a %n' /var/backups/nexus-agent-home-<日期>.tar
   ```

3. 啟動 serve。

   ```bash
   sudo systemctl start nexus-agent
   ```

Docker 部署：用 `docker stop -t 45 nexus-agent` 停掉，照[升級 Docker 部署](upgrade.md#升級-docker-部署)第 3 步打包，`<舊版本>` 填現在用的版本，再用 `docker start nexus-agent` 啟動。

### 還原

**備份之後新寫的對話、帳號和設定都會不見。** 只想救回刪掉的對話，照[復原刪掉的對話](#復原刪掉的對話)。程式要跟備份時同一版，不同版的照[退回舊版](upgrade.md#退回舊版)。

1. 停掉 serve。

   ```bash
   sudo systemctl stop nexus-agent
   ```

2. 把現在的資料目錄移開留著，再解開備份。要印 `還原好了 nexus-agent 700`。沒有就先不要啟動：移開失敗的，換一個 `<今天>` 再做這一步；移開了才失敗的，處理好原因，只重跑 `sudo tar` 和 `sudo stat` 那兩道指令。

   ```bash
   sudo mv -T /var/lib/nexus-agent /var/lib/nexus-agent.before-restore-<今天> \
     && sudo tar -xpf /var/backups/nexus-agent-home-<日期>.tar -C /var/lib \
     && sudo stat -c '還原好了 %U %a' /var/lib/nexus-agent
   ```

3. 啟動 serve，打開一條備份之前的對話，內容要在，送一句話要有回覆。

   ```bash
   sudo systemctl start nexus-agent
   ```

Docker 部署：用 `docker stop -t 45 nexus-agent` 停掉，照[退回舊版的 Docker 部署](upgrade.md#docker-部署)第 2、3 步做，`<舊版本>` 填現在用的版本，再用 `docker start nexus-agent` 啟動。

## 換日誌的位置

1. 停掉 serve。

   ```bash
   sudo systemctl stop nexus-agent
   ```

2. 建一個只有 serve 執行帳號能讀寫的資料夾。不要放在 `--workspace` 底下，否則 serve 起不來。也不要放在 `/tmp` 這類會被清掉的地方。

   ```bash
   sudo install -d -m 0700 -o nexus-agent -g nexus-agent /srv/nexus-agent/session-logs
   ```

3. 要保留舊對話，就把 `/var/lib/nexus-agent/sessions/` 裡的東西搬進新資料夾，擁有者和權限不變。`*` 要在 root 的 shell 裡展開：

   ```bash
   sudo sh -c 'mv /var/lib/nexus-agent/sessions/* /srv/nexus-agent/session-logs/'
   ```

   換了日誌目錄之後，舊對話裡存成檔的長工具結果就讀不到了，模型會收到 `FS_NOT_FOUND`。對話本身照樣接得上。`tool-results/` 裡的檔還在，但它的資料夾名是照日誌目錄算的，對不上新位置。
4. 在 serve 的啟動指令加 `--session-log /srv/nexus-agent/session-logs`。
5. 啟動 serve。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl start nexus-agent
   ```

6. 看啟動輸出的 `會話日誌：` 那一行，確認是新位置。

### 把日誌換回出廠位置

只拿掉 `--session-log` 的話，serve 照樣起得來，但搬出去的對話不會出現在對話列表。要先把日誌搬回來：

1. 停掉 serve。

   ```bash
   sudo systemctl stop nexus-agent
   ```

2. 把日誌搬回 `sessions/`。

   ```bash
   sudo install -d -m 0700 -o nexus-agent -g nexus-agent /var/lib/nexus-agent/sessions
   sudo sh -c 'mv /srv/nexus-agent/session-logs/* /var/lib/nexus-agent/sessions/'
   ```

   出現 `Directory not empty` 時，`sessions/` 裡已經有同名的專案格，改搬那一格裡面的東西：

   ```bash
   sudo sh -c 'mv /srv/nexus-agent/session-logs/<專案格>/* /var/lib/nexus-agent/sessions/<專案格>/'
   ```

   日誌放在新位置時存成檔的長工具結果，搬回來之後會讀不到，模型會收到 `FS_NOT_FOUND`。
3. 從 serve 的啟動指令拿掉 `--session-log`。
4. 啟動 serve。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl start nexus-agent
   ```

5. 看啟動輸出的 `會話日誌：` 那一行，確認位置在 `/var/lib/nexus-agent/sessions/` 底下。

## 不把對話寫到磁碟

關掉之後，對話只在記憶體裡。serve 重啟後對話就沒了，網頁也列不出對話、不能刪除和復原。

有給 `--workspace` 的 serve，模型寫的檔案也只在記憶體裡，重啟就沒了。`--workspace` 變成唯讀共用區 `/shared`。檔案不落磁碟、沒有圍堵：`present`、`@` 列檔、改動摘要與檔案政策（`--sandbox`、`/permission`）都不適用。

1. 確認啟動指令沒有 `--session-log`，也沒有 `--sandbox`。有任何一個，serve 都起不來。systemd 單元改過的話，先跑 `sudo systemctl daemon-reload`。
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

2. 在伺服器日誌找 `serve 收尾逾時` 和其他收尾錯誤。日誌門檻是 `error` 時，前者只印在標準錯誤。有的話，最後幾筆對話可能沒有寫進磁碟。

出廠設定最久要 41 秒才停完，所以監管程式的停止逾時要大於 41 秒。不要連送兩次訊號，第二次會強制結束對話行程，還沒寫完的內容會丟掉。

退出碼 `0` 不代表每條對話都收好了，見[退出碼](../reference/session-log.md#serve-的退出碼)。

## 接著上一次的對話

網頁的對話不用做任何事，重啟後打開就會接上。停在核准或提問時重啟，那張卡就不會回來。

重啟時換過 `--workspace` 的話，舊對話照樣接上，不會擋，`/shared` 變成新的工作區。哪些對話會被擋見[接續對話的條件](../reference/session-log.md#接續對話的條件)。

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

3. 建新的資料夾，擁有者是 serve 的執行帳號，權限 0700。一定要先建：serve 建不了上層屬於 root 的資料夾，`sudo mkdir` 建的資料夾它又寫不進去。這兩種情形 serve 照樣起得來，到刪除對話時才失敗，而且下次啟動會停在 `EACCES`。

   ```bash
   sudo install -d -m 0700 -o nexus-agent -g nexus-agent /srv/nexus-agent/deleted-threads
   ```

   已經遇到 `EACCES` 的，照這一步建好資料夾再啟動 serve，它會把做到一半的刪除做完。
4. 把舊位置裡的東西全部搬到新位置。serve 不會自動搬。從出廠位置搬的話（舊位置是空的或不存在就跳過）：

   ```bash
   sudo sh -c 'mv /var/lib/nexus-agent/sessions-deleted/* /srv/nexus-agent/deleted-threads/'
   ```

5. 啟動 serve。

   ```bash
   sudo systemctl start nexus-agent
   ```

出廠位置還有檔時，啟動輸出會警告並附上搬移指令。那個指令裡的 `*` 也要照第 4 步包在 `sudo sh -c` 裡。從一個自訂位置換到另一個，或換回出廠位置，都不會警告。

### 把存放區換回出廠位置

只拿掉 `path` 的話，**最近刪除**照樣列著以前刪的對話，按**復原**也會回成功，但檔案不會搬回來，對話會從兩邊的清單消失。要先把檔案搬回來：

1. 停掉 serve。

   ```bash
   sudo systemctl stop nexus-agent
   ```

2. 把存放區裡的東西搬回 `sessions-deleted/`。存放區是空的就跳過。

   ```bash
   sudo install -d -m 0700 -o nexus-agent -g nexus-agent /var/lib/nexus-agent/sessions-deleted
   sudo sh -c 'mv /srv/nexus-agent/deleted-threads/* /var/lib/nexus-agent/sessions-deleted/'
   ```

   出現 `Directory not empty` 時，照[把日誌換回出廠位置](#把日誌換回出廠位置)第 2 步的做法，改搬專案格裡面的東西。
3. 從 `--patch` 檔的 `thread-deletion-store` 那一列拿掉 `path`。`config` 裡只有 `path`，或期限也要回到 30 天的話，整列拿掉。
4. 啟動 serve。

   ```bash
   sudo systemctl start nexus-agent
   ```

## 對話打不開

1. 看網頁或回應裡的錯誤碼，在[打開對話的錯誤碼](../reference/session-log.md#打開對話的錯誤碼)找到意思。
2. 錯誤碼是 `unknown_error` 時，用對話編號查伺服器日誌。原因寫在 `建不起來：` 後面。

   ```bash
   sudo journalctl -u nexus-agent | grep '建不起來'
   ```

3. 原因是 `v0.5.19 以前寫的舊兩檔佈局` 時，先用 v0.6.x 打開並續接那條對話一次，再換回這一版。做法見 [v0.6.3 的升級指南](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/upgrade-guide/v0.6.3/drop-two-file-session-layout/guide.md)。
4. 原因是 `存檔壞了` 時，這份日誌接不回來。請對方另開一條新對話。

## 修好壞掉的附件

伺服器日誌寫著 `內容對不上它的雜湊` 或 `圖片的大小對不上參照` 時，存下來的檔案壞了，照下面做。做完還是一樣，就請對方重新附上。

寫的是 `圖片的檔頭對不上參照` 時，檔案內容是好的，是日誌記的圖片格式或寬高對不上。移檔重傳修不好舊對話，請對方在對話裡重新附上。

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
   sudo sh -c 'du -sh /var/lib/nexus-agent/*'
   ```

2. 照下表處理。

   | 資料夾 | 能不能刪 |
   | --- | --- |
   | `cache/attachments/` | 隨時可以刪。之後用到那些圖時會重新轉 |
   | `tool-results/` | 每次啟動會清掉超過 30 天的，天數由 `tool-result-stash` 決定 |
   | `attachments/` | 不會自動清。刪掉後，用到它的對話會讀不到那個檔 |
   | `sessions-deleted/` | 不會自動清。刪掉後就不能復原 |
   | `sessions/` | 不要手動刪，請從網頁刪除對話 |
   | `thread-roots/` | 不要刪。裡面是每條對話的檔案，刪掉就沒了。從網頁刪除對話也不會搬走或清掉它 |

會話資料夾裡結尾是 `.tmp` 的檔是當機留下的，停掉 serve 之後可以刪。

## 查一份日誌當時的設定

日誌的第一行記著寫它的程式版本和插件清單。

1. 在原始碼目錄掃描日誌。它只讀，每份日誌印一行。執行的帳號要讀得到日誌。

   ```bash
   pnpm --filter @nexus/harness eval:sessions scan <目錄>
   ```

2. 用同一組 `--patch`，印出現在的設定。

   ```bash
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/serve.js --dump-config   # serve 有給 --patch 的，這裡加同樣的 --patch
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
