# 升級與回滾

這一頁給主機管理者。

**升級前一定要備份整個資料目錄。** 1.0 之前不保證相容，舊版不一定讀得了新版寫過的資料。出事時的退路是還原備份再啟動舊版，升級之後新寫的對話和設定會丟掉。

- 路徑照[用 systemd 安裝](systemd.md)和[用 Docker 安裝](docker.md)的寫法。你的不一樣就換掉。
- `<日期>`、`<版本>` 換成實際的值。同一次升級，`<日期>` 前後要用同一個。不同次要用不同的，否則會蓋掉上一次的備份。
- 從原始碼目錄跑的 v0.5.19 或更早的版本升上來，照 [v0.7.0 的手冊](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md#升級與回滾)做。

## 升級前

1. 讀升級指南，每一份的「遷移」都要做。Release 說明有連結。

   跳過好幾版時，中間每一版的指南都要做。[目前的指南](../upgrade-guide/)只留最新一版。`v0.6.5` 以前的在 [`v0.7.0` 標籤](https://github.com/DemianLi/nexus-agent/tree/v0.7.0/docs/upgrade-guide)，之後每一版的在它下一版的標籤。

   資料夾名是升級前的版本，例如從 `v0.7.0` 升上來的看 `v0.7.0/`。目前的指南和標籤裡都沒有那個資料夾，就是那一版沒有要做的遷移。

2. 下載新版的 `tar.gz`、`.cdx.json` 和這兩個檔的 `.sha256`，照[核對安裝內容](verify-install.md)第 1 步核對雜湊。先不要換 `current`，備份之前 serve 要是自己重啟，會用新版改到資料目錄。
3. 挑沒有人在用的時間。先把停在等核准的對話都答完。停掉 serve 之後，那次呼叫不會送出，畫面會寫沒有結果。

## 升級 systemd 部署

1. 停掉 serve。

   ```bash
   sudo systemctl stop nexus-agent
   systemctl status nexus-agent
   ```

   要看到 `inactive (dead)` 和 `status=0/SUCCESS`。

2. 確認沒有東西還在寫資料目錄。第一行要印「沒有 serve」，第二行要沒有輸出。

   ```bash
   sudo -u nexus-agent flock -n /var/lib/nexus-agent/serve.lock true && echo 沒有 serve
   pgrep -af /opt/nexus-agent/
   ```

   不要用「再啟動一台試試看」來確認。新版一啟動就會改資料目錄，等於在備份之前就改掉了。

3. 備份整個資料目錄。最後印的那一行開頭要是 `600`。

   ```bash
   sudo mkdir -p /var/backups
   sudo sh -c 'umask 077; tar -cpf /var/backups/nexus-agent-home-<日期>.tar -C /var/lib nexus-agent'
   sudo stat -c '%a %n' /var/backups/nexus-agent-home-<日期>.tar
   ```

   備份裡有密碼雜湊和 API key，不要放到別人讀得到的地方。把資料放在別處的，也要一起備份，見[不在資料目錄裡的檔](../reference/home-files.md#不在資料目錄裡的檔)。

4. 解開新版，從[核對安裝內容](verify-install.md)第 2 步做完。

   ```bash
   sudo tar --no-same-owner -xzf nexus-agent-<版本>-linux-x64.tar.gz -C /opt/nexus-agent
   ```

   核對沒問題，再換掉 `current`。舊版的目錄留著，退回時要用。

   ```bash
   sudo ln -sfn /opt/nexus-agent/nexus-agent-<版本>-linux-x64 /opt/nexus-agent/current
   ```

5. 先留一份現在的單元檔，退回時要用。

   ```bash
   sudo cp -p /etc/systemd/system/nexus-agent.service /var/backups/nexus-agent.service-<日期>
   ```

   再拿新版的[單元檔](../../harness/deploy/nexus-agent.service)比對 `/etc/systemd/system/nexus-agent.service`，補上缺的設定。`WorkingDirectory`、`NEXUS_AGENT_HOME`、`--workspace` 三個值不要改，改了會接不回舊對話，見[接不回舊對話](#接不回舊對話)。
6. 啟動新版。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl start nexus-agent
   ```

7. 照[升級之後確認](#升級之後確認)檢查。

## 升級 Docker 部署

1. 照[用 Docker 安裝](docker.md)建新版的映像，跑一次驗證沙箱。舊的映像留著，退回時要用。
2. 停掉並移除容器。移除之前，先照[第一次加覆寫檔](accounts.md#第一次加覆寫檔)第 3 步看掛載、存下容器的設定：資料目錄或工作區沒掛在 volume 或主機目錄上時，移除容器會讓資料一起不見；原本的 `docker run` 參數忘了，移除之後也查不到。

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

   備份裡有密碼雜湊和 API key，不要放到別人讀得到的地方。把資料放在別處的，也要一起備份，見[不在資料目錄裡的檔](../reference/home-files.md#不在資料目錄裡的檔)。

4. 用原本的 `docker run` 指令啟動，只把映像換成新版。`--workspace` 和掛載的位置不要改。
5. 照[升級之後確認](#升級之後確認)檢查。

## 升級之後確認

1. 版號是新版。

   systemd 部署：

   ```bash
   node /opt/nexus-agent/current/lib/serve.js --version
   ```

   Docker 部署：

   ```bash
   docker exec nexus-agent node /opt/nexus-agent/current/lib/serve.js --version
   ```

2. 看這一次啟動的日誌。

   systemd 部署：

   ```bash
   sudo journalctl _SYSTEMD_INVOCATION_ID="$(systemctl show -p InvocationID --value nexus-agent)" \
     | grep -E -A 20 '對照快照|nexus-agent 在 http|已移除|找不到 id|沒有掛上'
   ```

   Docker 部署：

   ```bash
   docker logs nexus-agent 2>&1 \
     | grep -E -A 20 '對照快照|nexus-agent 在 http|已移除|找不到 id|沒有掛上'
   ```

   一定要有 `nexus-agent 在 http…` 和 `[對照快照] N 列…` 這兩行。其他幾種照[啟動警告要不要處理](#啟動警告要不要處理)判斷。

3. 改過插件設定的，確認設定還在。這個指令只印設定，不會開伺服器。

   systemd 部署：

   ```bash
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/serve.js --dump-config
   ```

   Docker 部署：

   ```bash
   docker exec nexus-agent node /opt/nexus-agent/current/lib/serve.js --dump-config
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

   systemd 部署：

   ```bash
   sudo grep -n 'quickjs' /etc/nexus-agent/nexus.patch.yml
   ```

   Docker 部署：

   ```bash
   docker exec nexus-agent grep -n 'quickjs' /etc/nexus-agent/nexus.patch.yml
   ```

3. 改完套用，再看一次日誌。

   - systemd 部署：`sudo systemctl restart nexus-agent`。
   - Docker 部署：patch 檔在映像裡，`docker restart` 不會換。改建映像用的那一份，重建映像，移除容器，再用原本的 `docker run` 指令啟動，見[加 patch 或 MCP server](docker.md#加-patch-或-mcp-server)。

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

3. 把 `current` 指回舊版，單元檔換回升級時留的那一份。

   ```bash
   sudo cp -p /var/backups/nexus-agent.service-<日期> /etc/systemd/system/nexus-agent.service
   sudo ln -sfn /opt/nexus-agent/nexus-agent-<舊版本>-linux-x64 /opt/nexus-agent/current
   sudo systemctl daemon-reload
   sudo systemctl start nexus-agent
   ```

4. 照[升級之後確認](#升級之後確認)檢查，版號要是舊版。

### Docker 部署

在用的 volume 一直是 `nexus-home`，備份和啟動的指令都不用換名字。

1. 停掉並移除新版的容器。

   ```bash
   docker stop -t 45 nexus-agent
   docker rm nexus-agent
   ```

2. 把現在的資料另外留一份，裡面是升級之後的新資料，只有新版讀得了。

   ```bash
   docker run --rm --user 0 --entrypoint sh \
     -v nexus-home:/var/lib/nexus-agent:ro -v /var/backups:/backup \
     nexus-agent:<舊版本> \
     -c 'umask 077; f=/backup/nexus-agent-home-<日期>.after-upgrade.tar
       test ! -e $f && tar -cpf $f -C /var/lib nexus-agent && tar -df $f -C /var/lib && echo 留好了'
   sudo stat -c '%U %a %n' /var/backups/nexus-agent-home-<日期>.after-upgrade.tar
   ```

   要印 `留好了`，下一行開頭要是 `root 600`。沒有就停在這裡，`nexus-home` 還沒動過。檔案已經在的話不會覆蓋，也不會印。先處理原因，刪掉只留到一半的檔，再重做這一步。

3. 清空 `nexus-home`，把升級前的備份還原進去。備份讀不完整時，不會清空。

   ```bash
   docker run --rm --user 0 --entrypoint sh \
     -v nexus-home:/var/lib/nexus-agent -v /var/backups:/backup:ro \
     nexus-agent:<舊版本> \
     -c 'f=/backup/nexus-agent-home-<日期>.tar
       tar -tf $f >/dev/null && find /var/lib/nexus-agent -mindepth 1 -delete \
         && tar -xpf $f -C /var/lib && stat -c "還原好了 %u %a" /var/lib/nexus-agent'
   ```

   要印 `還原好了 10001 700`，是資料目錄的擁有者和權限。沒有就先不要啟動。兩份備份檔都還在，處理好原因，只重做這一步。

   升級時另外備份過別處的資料，也一起還原。

4. 用原本的 `docker run` 指令啟動，只把映像換回舊版。
5. 照[升級之後確認](#升級之後確認)檢查，版號要是舊版。

## 接不回舊對話

| 看到什麼 | 原因 |
| --- | --- |
| 舊對話不在清單上，資料目錄裡還有 | 啟動時的工作目錄變了 |
| 打開舊對話回 `thread_root_mismatch`，日誌寫 `用 --workspace <路徑> 再接` | `--workspace` 變了 |
| 打開舊對話回 `thread_root_mismatch`，日誌寫 `多半是換過 harness home` | 資料目錄的路徑（`NEXUS_AGENT_HOME`）變了 |

1. 找出舊版啟動時的這三個值。

   - systemd 部署：單元檔的 `WorkingDirectory`、`NEXUS_AGENT_HOME`，和 `ExecStart` 的 `--workspace`。
   - Docker 部署：`docker run` 的 `--workspace`、掛載的位置，和你自己加過的 `-w`、`-e NEXUS_AGENT_HOME`。

2. 把新版的值改成一樣。不要改 `sessions/` 底下的目錄名，改了也接不回來。

   systemd 部署先停掉，改單元檔，再啟動。少了 `daemon-reload`，改的值不會生效。

   ```bash
   sudo systemctl stop nexus-agent
   sudo "${EDITOR:-vi}" /etc/systemd/system/nexus-agent.service
   sudo systemctl daemon-reload
   sudo systemctl start nexus-agent
   ```

   資料目錄搬過的，啟動之前用 `sudo mv` 搬回原本的路徑，擁有者和權限不會變。那裡已經有資料夾的，先把它移開。

   Docker 部署的這些值是容器的啟動參數，`docker restart` 不會換。移除容器，再用改好的整份參數重新 `docker run`，沒改的參數和掛載都要帶。

   ```bash
   docker stop -t 45 nexus-agent
   docker rm nexus-agent
   ```

## 修好壞掉的狀態檔

serve 起不來，而且訊息指名資料目錄裡的某個檔時，照下面做。Docker 部署的資料在 volume 裡，主機上沒有 `/var/lib/nexus-agent`，要另外開一個容器進去改。

1. 備份那個檔。

   systemd 部署：

   ```bash
   sudo cp -p /var/lib/nexus-agent/<檔> /var/lib/nexus-agent/<檔>.bak-$(date +%s)
   ```

   Docker 部署，先停掉一直重啟的容器：

   ```bash
   docker stop nexus-agent
   docker run --rm --user 0 --entrypoint cp -v nexus-home:/var/lib/nexus-agent nexus-agent:<版本> \
     -p /var/lib/nexus-agent/<檔> /var/lib/nexus-agent/<檔>.bak-$(date +%s)
   ```

2. 訊息寫「其他使用者讀得到」的，改權限就好。

   systemd 部署：

   ```bash
   sudo chmod 600 /var/lib/nexus-agent/<檔>
   ```

   Docker 部署：

   ```bash
   docker run --rm --user 0 --entrypoint chmod -v nexus-home:/var/lib/nexus-agent nexus-agent:<版本> \
     600 /var/lib/nexus-agent/<檔>
   ```

3. 其他的照訊息修那一處。修不好就查[檔案壞了會怎樣](../reference/home-files.md#檔案壞了會怎樣)的「刪掉的後果」，能接受才刪。改完之後，檔案的擁有者要還是 `nexus-agent`，權限要是 `600`。

   Docker 部署先把檔案拿到主機上改，再寫回去。寫回去不會動到擁有者和權限。主機上的那一份可能有秘密，改完刪掉。

   ```bash
   (umask 077; docker run --rm --user 0 --entrypoint cat -v nexus-home:/var/lib/nexus-agent nexus-agent:<版本> \
     /var/lib/nexus-agent/<檔> > <檔>)
   "${EDITOR:-vi}" <檔>
   docker run --rm -i --user 0 --entrypoint sh -v nexus-home:/var/lib/nexus-agent nexus-agent:<版本> \
     -c 'cat > /var/lib/nexus-agent/<檔>' < <檔>
   ```

   Docker 部署要刪檔時：

   ```bash
   docker run --rm --user 0 --entrypoint rm -v nexus-home:/var/lib/nexus-agent nexus-agent:<版本> \
     /var/lib/nexus-agent/<檔>
   ```

   `plugin-journal.jsonl` 不能只刪一行。把訊息指名的那一行和後面全部移到別的檔，再用 `plugin` 指令重做移走的改動，做法見[變更紀錄壞了](plugins.md#變更紀錄壞了)。

4. 啟動。

   systemd 部署：

   ```bash
   sudo systemctl reset-failed nexus-agent
   sudo systemctl start nexus-agent
   ```

   Docker 部署：

   ```bash
   docker start nexus-agent
   ```

serve 不會自己修、不會清空重來，也不會跳過壞的部分。
