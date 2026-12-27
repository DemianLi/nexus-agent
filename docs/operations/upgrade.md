# 升級與回滾

這一頁給主機管理者。

**升級前一定要備份整個資料目錄。** 1.0 之前不保證相容，舊版不一定讀得了新版寫過的資料。出事時的退路是還原備份再啟動舊版，升級之後新寫的對話和設定會丟掉。

- 路徑照[用 systemd 安裝](systemd.md)和[用 Docker 安裝](docker.md)的寫法。你的不一樣就換掉。
- `<日期>`、`<版本>` 換成實際的值。同一次升級，`<日期>` 前後要用同一個。
- 從原始碼目錄跑的 v0.5.19 或更早的版本升上來，照 [v0.7.0 的手冊](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md#升級與回滾)做。

## 升級前

1. 讀升級指南，每一份的「遷移」都要做。Release 說明有連結。

   跳過好幾版時，中間每一版的指南都要做。[目前的指南](../upgrade-guide/)只留最新一版。`v0.6.5` 以前的在 [`v0.7.0` 標籤](https://github.com/DemianLi/nexus-agent/tree/v0.7.0/docs/upgrade-guide)，之後每一版的在它下一版的標籤。

2. 下載新版，照[核對安裝內容](verify-install.md)核對。
3. 挑沒有人在用的時間。先把停在等核准的對話都答完。停掉 serve 之後，那次呼叫不會送出，畫面會寫沒有結果。

## 升級 systemd 部署

1. 停掉 serve。

   ```bash
   sudo systemctl stop nexus-agent
   ```

2. 確認沒有東西還在寫資料目錄。第一行要印「沒有 serve」，第二行要沒有輸出。

   ```bash
   sudo -u nexus-agent flock -n /var/lib/nexus-agent/serve.lock true && echo 沒有 serve
   pgrep -af /opt/nexus-agent/
   ```

   不要用「再啟動一台試試看」來確認。新版一啟動就會改資料目錄，等於在備份之前就改掉了。

3. 備份整個資料目錄。第二行開頭要是 `600`。

   ```bash
   sudo sh -c 'umask 077; tar -cpf /var/backups/nexus-agent-home-<日期>.tar -C /var/lib nexus-agent'
   sudo stat -c '%a %n' /var/backups/nexus-agent-home-<日期>.tar
   ```

   備份裡有密碼雜湊和 API key，不要放到別人讀得到的地方。把資料放在別處的，也要一起備份，見[不在資料目錄裡的檔](../reference/home-files.md#不在資料目錄裡的檔)。

4. 解開新版，換掉 `current`。舊版的目錄留著，退回時要用。

   ```bash
   sudo tar --no-same-owner -xzf nexus-agent-<版本>-linux-x64.tar.gz -C /opt/nexus-agent
   sudo ln -sfn /opt/nexus-agent/nexus-agent-<版本>-linux-x64 /opt/nexus-agent/current
   ```

5. 拿新版的[單元檔](../../harness/deploy/nexus-agent.service)比對 `/etc/systemd/system/nexus-agent.service`，補上缺的設定。`WorkingDirectory`、`NEXUS_AGENT_HOME`、`--workspace` 三個值不要改，改了會接不回舊對話，見[接不回舊對話](#接不回舊對話)。
6. 啟動新版。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl start nexus-agent
   ```

7. 照[升級之後確認](#升級之後確認)檢查。

## 升級 Docker 部署

1. 照[用 Docker 安裝](docker.md)建新版的映像，跑一次驗證沙箱。舊的映像留著，退回時要用。
2. 停掉並移除容器。資料在 volume 裡，不會不見。

   ```bash
   docker stop -t 45 nexus-agent
   docker rm nexus-agent
   ```

3. 備份資料目錄。第二行開頭要是 `600`。

   ```bash
   docker run --rm --user 0 --entrypoint sh \
     -v nexus-home:/var/lib/nexus-agent:ro -v /var/backups:/backup \
     nexus-agent:<舊版本> \
     -c 'umask 077; tar -cpf /backup/nexus-agent-home-<日期>.tar -C /var/lib nexus-agent'
   sudo stat -c '%a %n' /var/backups/nexus-agent-home-<日期>.tar
   ```

4. 用原本的 `docker run` 指令啟動，只把映像換成新版。`--workspace` 和掛載的位置不要改。
5. 照[升級之後確認](#升級之後確認)檢查。

## 升級之後確認

Docker 部署的，把 `node /opt/…` 開頭的指令前面加上 `docker exec nexus-agent`，日誌改用 `docker logs nexus-agent` 看。

1. 版號是新版。

   ```bash
   node /opt/nexus-agent/current/lib/serve.js --version
   ```

2. 看這一次啟動的日誌。

   ```bash
   sudo journalctl _SYSTEMD_INVOCATION_ID="$(systemctl show -p InvocationID --value nexus-agent)" \
     | grep -E -A 20 '對照快照|nexus-agent 在 http|已移除|找不到 id|沒有掛上'
   ```

   一定要有 `nexus-agent 在 http…` 和 `[對照快照] N 列…` 這兩行。其他幾種照[啟動警告要不要處理](#啟動警告要不要處理)判斷。

3. 改過插件設定的，確認設定還在。這個指令只印設定，不會開伺服器。

   ```bash
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/serve.js --dump-config
   ```

   - 用 `plugin` 指令改過的列，上面的分組行寫 `patched by /var/lib/nexus-agent/plugin-journal.jsonl`。
   - 停用過的列仍有 `disabled: true`。
   - serve 用 `--patch` 啟動的，這裡也帶同一組 `--patch`，才看得到 patch 改的值。

4. 用升級前的帳號登入。
5. 打開一條升級前的對話，內容都在。再開一條新的，送一句話，有回覆。

## 啟動警告要不要處理

| 日誌寫什麼 | 出現在哪 | 要不要處理 |
| --- | --- | --- |
| `` `<列>` 這一列已移除 `` | 你的 patch 檔有 `id: <列>` | **要。** 照訊息和升級指南的「遷移」改 patch 檔 |
| `` `<列>` 這一列已移除 `` | patch 檔裡沒有，只在 `plugin-journal.jsonl` 裡有 | 不用。以前改過的紀錄還在，每次啟動都會印。**不要手動刪紀錄**，刪了編號接不上，serve 會起不來 |
| `找不到 id 為 "<列>" 的條目` | 同上兩種 | 同上兩種 |
| `N 列沒有掛上` | 下面縮排的每一行是一列和原因 | **要。** 那幾列的功能現在沒有。照原因和升級指南改 |
| `approval.exempt 有 tools/list 沒列出的名字` | 預設的行程模型 | 不用。啟動時會誤報，免核准照樣有效。名字有沒有寫錯，看開對話時 `[組裝]` 開頭的警告 |

分辨前兩種：

1. 記下訊息裡的列名，例如 `quickjs`。
2. 在 serve 用的每一個 patch 檔裡找。有印出來就要改，沒有就不用管。

   ```bash
   sudo grep -n 'quickjs' /etc/nexus-agent/nexus.patch.yml
   ```

3. 改完重啟，再看一次日誌。

## 退回舊版

**只把程式換回舊版是不夠的**，一定要連資料目錄一起還原。只換程式會這樣：

- 對話的格式變了時，新版碰過的對話在舊版打不開，側欄只寫有幾條讀不了。
- 插件紀錄裡有舊版不認得的內容時，舊版起不來。
- 格式沒變時不會有錯誤訊息，但仍然不支援。

### systemd 部署

1. 停掉新版。

   ```bash
   sudo systemctl stop nexus-agent
   ```

2. 把現在的資料目錄移開，還原備份。移開的那一份留著，裡面是升級之後的新資料，只有新版讀得了。

   ```bash
   sudo mv /var/lib/nexus-agent /var/lib/nexus-agent.after-upgrade-<日期>
   sudo tar -xpf /var/backups/nexus-agent-home-<日期>.tar -C /var/lib
   ```

   升級時另外備份過別處的資料，也一起還原。

3. 把 `current` 指回舊版。單元檔改過的也改回來。

   ```bash
   sudo ln -sfn /opt/nexus-agent/nexus-agent-<舊版本>-linux-x64 /opt/nexus-agent/current
   sudo systemctl daemon-reload
   sudo systemctl start nexus-agent
   ```

4. 照[升級之後確認](#升級之後確認)檢查，版號要是舊版。

### Docker 部署

1. 停掉並移除新版的容器。

   ```bash
   docker stop -t 45 nexus-agent
   docker rm nexus-agent
   ```

2. 把備份還原到一個新的 volume。原本的 `nexus-home` 留著，裡面是升級之後的新資料，只有新版讀得了。

   ```bash
   docker run --rm --user 0 --entrypoint tar \
     -v nexus-home-restored:/var/lib/nexus-agent -v /var/backups:/backup:ro \
     nexus-agent:<舊版本> \
     -xpf /backup/nexus-agent-home-<日期>.tar -C /var/lib
   ```

3. 用原本的 `docker run` 指令啟動，映像換回舊版，`nexus-home` 換成 `nexus-home-restored`。
4. 照[升級之後確認](#升級之後確認)檢查，版號要是舊版。

## 接不回舊對話

| 看到什麼 | 原因 |
| --- | --- |
| 舊對話不在清單上，資料目錄裡還有 | 啟動時的工作目錄變了 |
| 打開舊對話回 `thread_root_mismatch` | `--workspace` 變了 |

1. 找出舊版啟動時的工作目錄和 `--workspace`。systemd 部署是單元檔的 `WorkingDirectory` 和 `ExecStart`。
2. 把新版的這兩個值改成一樣，再重啟。不要改 `sessions/` 底下的目錄名，改了也接不回來。

## 修好壞掉的狀態檔

serve 起不來，而且訊息指名資料目錄裡的某個檔時：

1. 備份那個檔。

   ```bash
   sudo cp -p /var/lib/nexus-agent/<檔> /var/lib/nexus-agent/<檔>.bak-$(date +%s)
   ```

2. 訊息寫「其他使用者讀得到」的，改權限就好。

   ```bash
   sudo chmod 600 /var/lib/nexus-agent/<檔>
   ```

3. 其他的照訊息修那一處。修不好就查[檔案壞了會怎樣](../reference/home-files.md#檔案壞了會怎樣)的「刪掉的後果」，能接受才刪。

   `plugin-journal.jsonl` 不能只刪一行。把訊息指名的那一行和後面全部移到別的檔，再用 `plugin` 指令重做移走的改動，做法見 [plugin 清單](../operations.md#plugin-清單)。

4. 啟動。

   ```bash
   sudo systemctl reset-failed nexus-agent
   sudo systemctl start nexus-agent
   ```

serve 不會自己修、不會清空重來，也不會跳過壞的部分。
