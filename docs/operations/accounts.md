# 管理帳號

這一頁給主機管理者和網頁管理員。角色權限、端點和設定值見[帳號查閱表](../reference/accounts.md)。

## 建第一個帳號

serve 開著或停著都能建，建好不用重啟。serve 開著時，先挑沒有人在登入的時候做。

1. 在主機上執行指令。`admin` 換成你要的帳號。

   用 systemd 部署：

   ```bash
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/account-cli.js add --id admin --role developer-admin
   ```

   用 Docker 部署：

   ```bash
   docker exec -it nexus-agent node /opt/nexus-agent/current/lib/account-cli.js add --id admin --role developer-admin
   ```

   在原始碼目錄開發：

   ```bash
   pnpm --filter @nexus/harness account add --id admin --role developer-admin
   ```

2. 照提示輸入兩次密碼。畫面不會顯示密碼。預設最少 12 個字。
3. 看到 `已建帳號 admin（developer-admin）。` 之後，到網頁登入一次。登不進去就回到第 1 步再建一次。指令說 `這個帳號已經存在` 時，帳號沒有不見，原因照[查誰做了什麼](#查誰做了什麼)查。查完還是登不進去，又沒有別的管理員能發重設符記，就換一個帳號名另建。

serve 啟動時帶了 `--patch`，這個指令也要帶同一組 `--patch`，才會用到同一套密碼規則。

用腳本建帳號時，把密碼從標準輸入送進去。Docker 要改用 `docker exec -i`，不加 `-t`。指令不收密碼參數，因為同一台主機的人用 `ps` 看得到。

能寫 `NEXUS_AGENT_HOME` 的人，用這個指令就能建任何角色的帳號。不要把這個資料夾開放給別人。

## 建其他人的帳號

1. 用管理員帳號登入，按頂列的**帳號管理**。
2. 按**建立帳號**，填帳號、角色和初始密碼，再按**建立**。
3. 把帳號和初始密碼交給使用的人。那個人第一次登入時，要先換密碼。

買方管理員只能建一般使用者。開發者管理員只能建兩種管理員。所以剛建好第一個帳號時，先用它建一個買方管理員，再用買方管理員登入，建一般使用者。

## 有人忘記密碼

1. 在**帳號管理**找到那個帳號，按**發重設符記**。
2. 按**複製**，把符記交給帳號的主人。符記只顯示一次，關掉就要重發。
3. 請對方在登入頁按**改用重設符記登入**，登入後設新密碼。

符記只能用一次，預設 24 小時後過期。重發之後，舊的符記就不能用。符記也能解開鎖定。

帳號旁邊沒有按鈕，表示那個帳號不歸你管。買方管理員管一般使用者，開發者管理員管兩種管理員。

唯一的開發者管理員忘記密碼時，照[建第一個帳號](#建第一個帳號)另建一個開發者管理員，再用新帳號發符記給舊帳號。

## 帳號被鎖住

預設連續輸錯 5 次會鎖 15 分鐘，時間到自動解開。不能等的話，照[有人忘記密碼](#有人忘記密碼)發符記。

登入頁不會說帳號被鎖。要確認原因，見[查誰做了什麼](#查誰做了什麼)。

## 停用帳號

在**帳號管理**找到那個帳號，按**停用**。那個帳號的所有登入會立刻失效，開著的對話頁會回到登入頁。

按**啟用**可以恢復。停用之前的登入不會回來，要重新登入。

沒有刪除帳號的功能。不再用的帳號，停用就好。

## 恢復閒置過久的帳號

帳號預設超過 90 天沒登入就不能登入，清單上標**閒置過久，登入不了**。按**啟用**或發符記都沒有用。

1. 先把不該再用的帳號停用。下一步調高天數之後，其他閒置帳號也能登入。
2. 把 `account-policy` 的 `idleDisableDays` 調到比閒置天數大，做法見[改密碼和登入規則](#改密碼和登入規則)。
3. 請帳號的主人登入一次。
4. 把 `idleDisableDays` 改回原值（原本沒改過就是 90），照同一節重啟一次。不要把覆寫檔清空。

## 改密碼和登入規則

重啟會斷開進行中的對話，所有人也要重新登入。先挑沒有人在用的時候做。

1. 在 serve 的 `--patch` 檔加上要改的那一列。沒寫的欄位會回到出廠值，所以之前改過的欄位也要寫。

   ```yaml
   - id: account-policy
     config:
       idleDisableDays: 180
   ```

   看有沒有帶 `--patch`：systemd 用 `systemctl cat nexus-agent` 看 `ExecStart`，Docker 用 `docker container inspect --format '{{json .Config.Cmd}}' nexus-agent`。沒帶的話，改照[第一次加覆寫檔](#第一次加覆寫檔)做。那一節做完就生效了，不用做第 2 步。

2. 重啟 serve。

   用 systemd 部署：

   ```bash
   sudo systemctl restart nexus-agent
   ```

   用 Docker 部署，覆寫檔是從主機掛進容器的：

   ```bash
   docker restart -t 45 nexus-agent
   ```

   用 Docker 部署，覆寫檔是建映像時用 `COPY` 放進去的：重建映像，再照[第一次加覆寫檔](#第一次加覆寫檔)第 3 步的 Docker 部分和第 4 步換掉容器。映像換成新建的那個，`--patch` 照原本的寫，不要加掛載覆寫檔的那個 `-v`。主機上沒有那個檔時，Docker 會建一個同名的資料夾，容器就起不來。只做 `docker restart` 讀到的還是舊檔。

可以改的欄位見[設定](../reference/accounts.md#設定)。欄位寫錯時，serve 會起不來。要拿掉所有列時，檔案內容寫 `[]`。空檔或只有註解的檔案，serve 也起不來。

## 第一次加覆寫檔

serve 啟動時還沒帶 `--patch` 才做這一節。下面的檔案放在 `/etc/nexus-agent/patch.yml`。覆寫檔的擁有者要是執行 serve 的帳號，檔案和上層資料夾都不能讓群組或其他人寫，也不能放在 `--workspace` 的資料夾裡。

1. 建資料夾和檔案。資料夾屬於 root，權限要是 `0755`，不是的話執行 `sudo chmod 755 /etc/nexus-agent`。檔案已經存在時不要跑 `install`，它會把檔案清空。

   用 systemd 部署：

   ```bash
   sudo mkdir -p /etc/nexus-agent
   sudo install -m 0600 -o nexus-agent -g nexus-agent /dev/null /etc/nexus-agent/patch.yml
   ```

   用 Docker 部署（`10001` 是映像裡 serve 的帳號）：

   ```bash
   sudo mkdir -p /etc/nexus-agent
   sudo install -m 0600 -o 10001 -g 10001 /dev/null /etc/nexus-agent/patch.yml
   ```

2. 用 `sudoedit /etc/nexus-agent/patch.yml` 把要改的列寫進去。寫完再做下一步。

3. 把覆寫檔接到 serve 上。

   用 systemd 部署：用 `sudoedit /etc/systemd/system/nexus-agent.service`，在 `ExecStart` 那一行最後加 `--patch /etc/nexus-agent/patch.yml`，再讓 systemd 重讀單元檔並重啟。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl restart nexus-agent
   ```

   用 Docker 部署：`docker restart` 沿用當初 `docker run` 的參數和掛載，所以要移除容器，重新 `docker run`。

   先看現在的掛載。清單裡要有 `/var/lib/nexus-agent` 和 `/srv/nexus-agent/workspace`，而且來源是你認得的 volume 或主機目錄。缺任何一個就停在這裡，因為移除容器會讓那裡的資料跟著不見。

   ```bash
   docker container inspect --format '{{json .Mounts}}' nexus-agent
   ```

   再把容器現在的設定存成檔。移除容器之後，就不能用 `docker inspect` 查原本的環境變數、網路、port 和映像版本了。檔案裡可能有金鑰，照下面的寫法，它一建立就是 `0600`。檔案已經存在時指令會失敗，不會蓋掉舊的。指令報錯就停在這裡，不要移除容器。印 `cannot overwrite existing file` 或 `File exists` 的，是上次留下來的。先執行 `docker container inspect nexus-agent`：印得出設定，才用 `rm ~/nexus-agent-inspect.json` 刪掉舊的，再存一次。印 `[]` 的是容器已經移除，舊的那一份是唯一的紀錄，不要刪，直接照它重新 `docker run`。

   ```bash
   (umask 077; set -C; docker container inspect nexus-agent > ~/nexus-agent-inspect.json)
   ```

   再停掉並移除容器：

   ```bash
   docker stop -t 45 nexus-agent
   docker rm nexus-agent
   ```

   照你當初的 `docker run` 重跑，加兩處：一個 `-v` 掛載覆寫檔，和指令最後的 `--patch`。`--live`、`--env-file` 這類原本有的參數都要帶。忘了的從剛存的檔查：映像是 `Config.Image`，serve 的參數是 `Config.Cmd`，環境變數是 `Config.Env`，volume 是 `Mounts`，port 是 `HostConfig.PortBindings`，網路和 IP 是 `NetworkSettings.Networks`。

   下面以[用 Docker 安裝](docker.md)的例子為底。映像版本、volume 名稱、網路和 port 要換成你原本的。照抄可能會用到別的版本，或掛上空的 volume。

   ```bash
   docker run -d --name nexus-agent --init --stop-timeout 45 --restart on-failure \
     --network nexus-net --ip 172.30.65.10 \
     -p 8787:8787 \
     -v nexus-home:/var/lib/nexus-agent \
     -v nexus-workspace:/srv/nexus-agent/workspace \
     -v /etc/nexus-agent/tls:/etc/nexus-agent/tls:ro \
     -v /etc/nexus-agent/patch.yml:/etc/nexus-agent/patch.yml:ro \
     nexus-agent:0.7.0 \
     --workspace /srv/nexus-agent/workspace --port 8787 \
     --host 172.30.65.10 \
     --tls-cert /etc/nexus-agent/tls/cert.pem --tls-key /etc/nexus-agent/tls/key.pem \
     --trusted-host nexus.example.internal:8787 \
     --patch /etc/nexus-agent/patch.yml
   ```

   在原始碼目錄開發：停掉 serve，在啟動指令加 `--patch <檔的絕對路徑>` 再起。檔案擁有者是你自己。

4. 確認 serve 起來了。systemd 用 `systemctl status nexus-agent`，Docker 用 `docker logs nexus-agent`。起不來時，原因在 `journalctl -u nexus-agent` 或 `docker logs` 裡。

   用 Docker 部署：serve 起來之後，刪掉第 3 步存的檔。

   ```bash
   rm ~/nexus-agent-inspect.json
   ```

## 查誰做了什麼

稽核紀錄在 `$NEXUS_AGENT_HOME/account-audit.jsonl`，一行一筆。

1. 查一個帳號最近的紀錄。`amy` 換成你要查的帳號。

   用 systemd 部署：

   ```bash
   sudo -u nexus-agent grep '"id":"amy"' /var/lib/nexus-agent/account-audit.jsonl | tail -n 20
   ```

   用 Docker 部署：

   ```bash
   docker exec nexus-agent grep '"id":"amy"' /var/lib/nexus-agent/account-audit.jsonl | tail -n 20
   ```

   在原始碼目錄開發：

   ```bash
   grep '"id":"amy"' "${NEXUS_AGENT_HOME:-$HOME/.nexus-agent}/account-audit.jsonl" | tail -n 20
   ```

2. 看 `event` 是哪一種事件。登入失敗的原因在 `reason`。

每種事件記什麼，見[稽核事件](../reference/accounts.md#稽核事件)。帳號打錯而不存在時，紀錄裡不會有那個帳號，所以這個指令查不到。
