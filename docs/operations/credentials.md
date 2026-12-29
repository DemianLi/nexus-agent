# 放金鑰

這一頁給主機管理者。找金鑰的順序和格式見[金鑰查閱表](../reference/credentials.md)。

不要把金鑰的值貼進指令列、卡片或對話。同一台主機的人用 `ps` 看得到指令列，shell 也會留下紀錄。

## 給 serve 一把模型金鑰

金鑰的名字出廠是 `NVIDIA_API_KEY`。

1. 建立憑證檔。檔案已經在的話，這一步不會動到內容。

   用 systemd 部署：

   ```bash
   sudo -u nexus-agent sh -c 'umask 077; touch /var/lib/nexus-agent/.credentials.yaml'
   ```

   在自己的電腦上：

   ```bash
   (umask 077; mkdir -p ~/.nexus-agent; touch ~/.nexus-agent/.credentials.yaml)
   ```

2. 用編輯器打開它，照這個格式填。金鑰寫成一行，不要用 `|` 或 `>`。用 systemd 部署時用 `sudo -u nexus-agent "${EDITOR:-vi}" /var/lib/nexus-agent/.credentials.yaml` 打開。

   ```yaml
   version: 1
   refs:
     NVIDIA_API_KEY: <你的金鑰>
   ```

3. 把檔案權限設成 600。群組或其他人有任何權限時，帶 `--live` 的 serve 起不來。

   ```bash
   sudo -u nexus-agent chmod 600 /var/lib/nexus-agent/.credentials.yaml
   ```

   在自己的電腦上是 `chmod 600 ~/.nexus-agent/.credentials.yaml`。

4. 用 `--live` 起 serve。已經帶 `--live` 在跑的話就重啟它；原本沒帶的，加旗標是改啟動指令，見[改了設定之後怎麼重啟](permissions.md#改了設定之後怎麼重啟)。
5. 在伺服器日誌找 `NVIDIA_API_KEY：來自受管檔 …`。systemd 用 `journalctl -u nexus-agent`，Docker 用 `docker logs nexus-agent`。

Docker 的做法見[用 Docker 安裝](docker.md)。

## 換一把金鑰

1. 改憑證檔裡那一行的值。
2. 送一句話試試。下一個模型請求就用新的，不用重啟。

MCP server 用的憑證，新對話才會用新值。`per-thread` 的對話裡還沒連上的 server 例外，下一次提問就用新值，見[開對話時沒連上](../reference/mcp-tools.md#開對話時沒連上)。舊值要完全失效，就重啟 serve。

## 停用憑證檔裡的金鑰

1. 刪掉 `refs` 底下那一行。不要只把值清空，空的值會讓整份檔讀不了。
2. 啟動環境或 `.env` 還有同名的金鑰時，serve 會改用那一把。不要的話也拿掉。這兩種要重啟才會失效。環境變數寫在單元檔或 `docker run` 參數裡的，只重啟不夠，照[改了設定之後怎麼重啟](permissions.md#改了設定之後怎麼重啟)做。

## 確認用的是哪一把

憑證檔排在環境變數前面，而且兩邊都有時不會警告。

1. 看伺服器日誌裡 `NVIDIA_API_KEY：來自…` 那一行。它只在起動時印，之後改過檔就要重啟才看得到新的來源。
2. 要查兩邊是不是都有，只數名字，不印值。印出 `1` 是有，`0` 是沒有。

   下面兩條是 systemd 部署的。在自己的電腦上，第一條拿掉 `sudo -u nexus-agent`，路徑換成 `~/.nexus-agent/.credentials.yaml`。

   憑證檔：

   ```bash
   sudo -u nexus-agent grep -cE '^[[:space:]]+NVIDIA_API_KEY:' /var/lib/nexus-agent/.credentials.yaml
   ```

   serve 的環境變數：

   ```bash
   sudo cat /proc/$(systemctl show -p MainPID --value nexus-agent)/environ | tr '\0' '\n' | grep -c '^NVIDIA_API_KEY='
   ```

   Docker 部署用這兩條：

   ```bash
   docker exec nexus-agent grep -cE '^[[:space:]]+NVIDIA_API_KEY:' /var/lib/nexus-agent/.credentials.yaml
   docker exec nexus-agent sh -c "tr '\0' '\n' </proc/1/environ | grep -c '^NVIDIA_API_KEY='"
   ```

3. 兩邊都有時，留一把，拿掉另一把。

不要用 `systemctl show -p Environment` 查，它會印出值。也不要 `cat` 憑證檔。

## 用命令列或評測跑一次

`cli` 和 `eval` 不讀憑證檔。這樣你為這一次帶的金鑰，不會被共用的憑證檔換掉。

1. 建好檔案：`(umask 077; mkdir -p ~/.nexus-agent; touch ~/.nexus-agent/.env)`。
2. 用編輯器把金鑰放進去，一行一個 `名字=值`，並用 `chmod 600 ~/.nexus-agent/.env` 把檔案權限設成 600。
3. 執行 `pnpm --filter @nexus/harness run cli:live`。
4. 看標準錯誤裡 `NVIDIA_API_KEY：來自…` 那一行，確認來源。

`.env` 不檢查權限，要自己設好。

## 改用公司內部的模型閘道

1. 在 serve 的 `--patch` 檔改網址和金鑰的名字。沒寫的欄位會回到出廠值，所以之前改過的欄位也要寫。

   ```yaml
   - id: live-model
     config:
       baseUrl: 'https://<閘道的網址>/v1'
       apiKeyEnv: GATEWAY_KEY
   ```

2. 在憑證檔的 `refs` 底下加 `GATEWAY_KEY`。
3. [重啟 serve](permissions.md#改了設定之後怎麼重啟)，確認日誌印的是 `GATEWAY_KEY：來自…`。原本沒有給 `--patch` 的，加旗標是改啟動指令。

要改回出廠的端點就刪掉這一段，再重啟。檔裡沒有別的內容時寫 `[]`，空檔 serve 起不來。

`eval` 仍用 `NVIDIA_API_KEY`，不看這一列。

## serve 因為金鑰起不來

1. 看訊息指名哪一個檔、第幾行。訊息不會印出值。
2. 照訊息修：

   | 訊息 | 怎麼修 |
   | --- | --- |
   | 其他使用者讀得到 | 執行訊息裡的 `chmod 600`。systemd 部署前面加 `sudo -u nexus-agent` |
   | 缺少環境變數 | 照[給 serve 一把模型金鑰](#給-serve-一把模型金鑰)放一把 |
   | 認不得 | 照格式改。常見的是少了 `version: 1`、鍵重複、值是空的 |
   | 是空白的，或含有 HTTP 標頭放不下的字元 | 重貼金鑰，中間不能有空白、換行或全形字 |
   | 這個名字只有啟動環境可以設 | 把那個變數從 `.env` 拿掉，改在啟動環境設 |
   | 舊位置 … 已經不再讀取 | 執行 `mkdir -p ~/.nexus-agent`，把舊的 `.env` 搬到 `~/.nexus-agent/.env`。那裡已經有檔時，把內容併進去。只有 serve 用的金鑰也可以改放受管憑證檔，`cli` 和 `eval` 不讀它 |

3. [重啟 serve](permissions.md#改了設定之後怎麼重啟)。

serve 起來之後才把憑證檔改壞，它會繼續用上一次讀到的內容，只在標準錯誤警告一次。修好檔案就恢復，不用重啟。
