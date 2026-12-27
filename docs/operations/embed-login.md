# 開通嵌入換票登入

使用者已經登入你們自己的系統時，可以不必再登入一次 nexus。你們的後端替他向 serve 換一張登入票，網頁上的對話框拿票登入。

[開通一個嵌入方](#開通一個嵌入方)到[查誰登入過](#查誰登入過)給主機管理者。[後端換一張票](#後端換一張票)和[網頁用票登入](#網頁用票登入)給嵌入方的工程師。欄位、端點和錯誤碼見[嵌入換票查閱表](../reference/embed-login.md)。

「嵌入方」是把 `<nexus-chat>` 放進自己網頁的系統。下面用 `crm` 當例子，檔案路徑用 `/var/lib/nexus-agent`，指令照 systemd 部署寫。用 Docker 部署時換成：

| systemd | Docker |
| --- | --- |
| `sudo systemctl restart nexus-agent` | `docker restart -t 45 nexus-agent` |
| `journalctl -u nexus-agent` | `docker logs nexus-agent 2>&1` |
| `sudo -u nexus-agent <指令>` | `docker exec -i nexus-agent <指令>` |
| `sudo <指令>`，動 `/var/lib/nexus-agent` 裡的檔案時 | `docker exec -i nexus-agent <指令>` |

映像照範本建的話，容器裡沒有編輯器。要改對應表時，用[開通一個嵌入方](#開通一個嵌入方)第 2 步的指令重寫整份。

## 開通一個嵌入方

serve 重啟會斷開進行中的對話，用帳號密碼登入的人也要重新登入。用票登入的人不用。先挑沒有人在用的時候做。

1. 在設定加上嵌入方。整份設定會被取代，所以原本的嵌入方和之前改過的欄位也要寫。這一步要到重啟才生效。

   serve 的啟動指令有帶 `--patch` 時，改那個檔：

   ```yaml
   - id: embed-login
     config:
       embedders:
         - id: crm
   ```

   沒帶 `--patch` 時，用 `plugin config set`，不用改啟動指令：

   ```bash
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent \
     node /opt/nexus-agent/current/lib/plugin-cli.js config set embed-login --file - \
     --workspace /srv/nexus-agent/workspace <<'YAML'
   embedders:
     - id: crm
   YAML
   ```

   用 Docker 部署時，前兩行換成 `docker exec -i nexus-agent node /opt/nexus-agent/current/lib/plugin-cli.js config set embed-login --file - \`。想改用 `--patch` 檔，見[第一次加 `--patch` 檔](#第一次加---patch-檔)。

2. 寫身分對應表。`subject` 是嵌入方那邊的帳號，`userId` 是 nexus 這邊的使用者代號。

   已經有別的嵌入方在用時，從存檔到第 3 步重啟完成，**所有**嵌入使用者都會被擋下，因為跑著的 serve 還不認得新的嵌入方。存檔後馬上重啟。

   ```bash
   sudo -u nexus-agent sh -c 'umask 077; cat > /var/lib/nexus-agent/embed-identities.json' <<'JSON'
   {
     "version": 1,
     "mappings": [
       { "embedder": "crm", "subject": "alice", "userId": "alice" }
     ]
   }
   JSON
   ```

   這個指令會蓋掉原本的表。表已經存在時，改用編輯器加進去。

3. 重啟 serve。

   ```bash
   sudo systemctl restart nexus-agent
   ```

4. 看伺服器日誌，要有 `嵌入換票：開 POST /embed/exchange`，結尾的筆數要跟你寫的一樣。

   ```bash
   journalctl -u nexus-agent | grep '嵌入換票' | tail -n 1
   ```

   日誌只寫憑證放在哪個檔，不寫憑證本身。serve 因為對應表起不來時，日誌會寫是哪個檔、第幾筆有問題。

5. 把 `/var/lib/nexus-agent/embed-credential-crm` 的內容交給嵌入方的後端工程師。這是服務憑證，serve 第一次啟動時產生。

拿到服務憑證的人可以冒充表上這個嵌入方的任何人。它只能放在後端，不能進瀏覽器，也不要寄在聊天訊息裡。

### 第一次加 `--patch` 檔

檔案的擁有者要是執行 serve 的帳號。檔案和每一層上層資料夾都不能讓群組或其他人寫，否則 serve 起不來。也不能放在 `--workspace` 的資料夾裡。下面只適用 systemd 部署。

1. 建資料夾和檔案。資料夾屬於 root，權限要是 `0755`，不是的話執行 `sudo chmod 755 /etc/nexus-agent`。檔案已經存在時不要跑 `install`，它會把檔案清空。

   ```bash
   sudo mkdir -p /etc/nexus-agent
   sudo install -m 0600 -o nexus-agent -g nexus-agent /dev/null /etc/nexus-agent/patch.yml
   ```

2. 用 `sudoedit /etc/nexus-agent/patch.yml` 寫進上面那段 `embed-login`。空的檔案會讓 serve 起不來。
3. 用 `sudoedit /etc/systemd/system/nexus-agent.service`，在 `ExecStart` 那一行最後加 `--patch /etc/nexus-agent/patch.yml`，再讓 systemd 重讀單元檔。

   ```bash
   sudo systemctl daemon-reload
   ```

4. 回到[開通一個嵌入方](#開通一個嵌入方)第 2 步，寫對應表再重啟。

用 Docker 部署時，`docker restart` 沿用舊的啟動參數，要移除容器，再加上 `--patch` 重新 `docker run`，原本的參數和掛載都要照帶。檔案怎麼放進容器，見[在 Docker 裡跑](../operations.md#在-docker-裡跑)。

## 加一個人或拿掉一個人

1. 編輯 `/var/lib/nexus-agent/embed-identities.json`，在 `mappings` 加一筆或刪一筆。
2. 確認權限還是 `0600`，擁有者還是 `nexus-agent`。

   ```bash
   sudo ls -l /var/lib/nexus-agent/embed-identities.json
   ```

3. 存檔後等兩秒，用一個還在表上的帳號，照[後端換一張票](#後端換一張票)第 2 步打一次。看到 `200` 才算完成。加人時就用新加的帳號。

   `$CREDENTIAL` 先設成服務憑證：

   ```bash
   CREDENTIAL=$(sudo cat /var/lib/nexus-agent/embed-credential-crm)
   ```

   看到 `403` 和 `identity_rejected` 時，看日誌的最後一筆：

   ```bash
   journalctl -u nexus-agent | grep '嵌入換票' | tail -n 1
   ```

   那一筆寫「換票與兌換一律拒絕」，就是表寫壞了，前面是原因。照原因改對，或把剛才的改動還原，再打一次。不是這一筆，就是這個帳號不在表上。

serve 只在有人用嵌入版時才重讀表，所以日誌沒有錯誤，不代表表是對的。

不用重啟。被拿掉的人最多一秒後就不能再送請求，開著的對話最多兩秒後斷開。

表寫壞或權限變寬時，**所有**嵌入使用者都會被擋下，開著的對話也會斷開。修好之後，換票和登入自動恢復。已經被斷開的對話框不會自己接回，使用者要重新整理，或由宿主頁再 `signIn` 一次。

## 換服務憑證

服務憑證可能外洩時：

1. 刪掉憑證檔。

   ```bash
   sudo rm /var/lib/nexus-agent/embed-credential-crm
   ```

2. 重啟 serve，它會產生新的一把。
3. 把新的內容交給嵌入方的後端。換好之前，新的登入都會失敗。

已經登入的人不受影響，到各自的登入到期為止。要立刻擋下某個人，把他從對應表[拿掉](#加一個人或拿掉一個人)。要讓所有人的登入立刻失效，再做下一節。

## 讓所有嵌入登入失效

1. 停掉 serve。
2. 刪掉 `/var/lib/nexus-agent/browser-session.json`。這是 cookie 的簽章密鑰，serve 啟動時會產生新的。
3. 啟動 serve。

用 Docker 部署時，容器停了就不能 `docker exec`。先刪檔，再重啟容器，結果一樣。

用帳號密碼登入的人也要重新登入。

## 關掉一個嵌入方

1. 從設定拿掉它。這一步要到重啟才生效。

   寫在 `--patch` 檔的，從檔案的 `embedders` 刪掉它。

   用 `plugin config set` 加的，還有別的嵌入方要留時，照[開通一個嵌入方](#開通一個嵌入方)第 1 步的指令重寫整份，不寫這一個。一個都不留時，執行：

   ```bash
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent \
     node /opt/nexus-agent/current/lib/plugin-cli.js config reset embed-login \
     --workspace /srv/nexus-agent/workspace
   ```

   兩種都用過的，兩邊都要拿掉。只拿掉 `--patch` 檔那一列時，`plugin config set` 寫的那一份會重新生效。

2. 從對應表刪掉它的每一筆。留著的話，serve 會因為不認得這個嵌入方而起不來。
3. 重啟 serve。它簽出去的登入都會失效。

最後一個嵌入方也刪掉之後，日誌會寫 `嵌入換票：關`。

`--patch` 檔的最後一列也刪掉時，檔案內容要留 `[]`，空檔會讓 serve 起不來。要刪掉整個檔，先從啟動指令拿掉 `--patch`。

## 查誰登入過

稽核紀錄在 `/var/lib/nexus-agent/embed-audit.jsonl`，一行一筆。

1. 查一個人最近的紀錄。

   ```bash
   sudo -u nexus-agent grep '"subject":"alice"' /var/lib/nexus-agent/embed-audit.jsonl | tail -n 20
   ```

2. 看 `event` 和 `outcome`。被拒的原因在 `reason`，意思見[稽核紀錄](../reference/embed-login.md#稽核紀錄)。

## 後端換一張票

1. 先確認這個請求來自已經登入你們系統的使用者。serve 只看服務憑證和帳號，不會替你們驗使用者。
2. 用服務憑證換票。`subject` 要跟對應表寫的一樣，大小寫也要一樣。

   ```bash
   curl -w ' %{http_code}\n' -X POST https://app.example/nexus/embed/exchange \
     -H "Authorization: Bearer $CREDENTIAL" \
     -H 'Content-Type: application/json' \
     -d '{"subject":"alice","sessionId":"3f9c1a72e0b84d56"}'
   ```

   `sessionId` 是使用者在你們系統這一次登入的編號。同一次登入一直用同一個值，對話框才接得回上一條對話。用猜不到的隨機值，不要用帳號或遞增的號碼，因為它的雜湊會記進稽核和對話。

3. 把回應裡的 `ticket` 交給網頁。票預設 60 秒內要用，只能用一次。

serve 回 `403 identity_rejected` 時，再試也一樣，請主機管理者查對應表。

## 網頁用票登入

1. 建立元素，先登入，再放進頁面。先放進頁面的話，它會先試著接上瀏覽器記得的那一條對話。

   ```ts
   const chat = document.createElement('nexus-chat');
   const ticket = await fetchTicketFromYourBackend(); // 你們後端的 API，照上一節換票
   await chat.signIn(ticket);
   container.append(chat);
   ```

   這段程式要在 `embed.js` 載入之後才跑，可以先等 `await customElements.whenDefined('nexus-chat')`。

2. 監聽續期。快到期或登入失效時，元素會發 `nexus-ticket-needed`。

   ```ts
   chat.addEventListener('nexus-ticket-needed', async () => {
     try {
       await chat.signIn(await fetchTicketFromYourBackend());
     } catch (error) {
       showSignInProblem(error); // 你們自己的提示
     }
   });
   ```

   兩次登入成功之間只會發一次。這一次失敗了，元素不會再提醒，要由你們決定重試或告訴使用者。

3. `signIn` 失敗時看 `error.code`，做法見[`signIn` 的錯誤](../reference/embed-login.md#signin-的錯誤)。

同一個人續期時，畫面和進行中的回覆都不會斷。換了人登入，會改接那個人自己的對話。

登入成功卻看到「這不是你的對話」時，先開 `/nexus/` 登出。同一個瀏覽器還留著 nexus 的帳號登入時，serve 會先認帳號，不認票。

票不要寫進元素的屬性或 `localStorage`。頁面上的任何腳本都讀得到那些地方。
