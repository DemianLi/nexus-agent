# 經代理連外

這一頁給主機管理者。主機要經公司的代理才能連外時照著做。模型請求和走 HTTP 的 MCP server 都會走這個代理。

這一頁的 `systemctl`、`journalctl` 和 `systemd-tmpfiles` 指令只適用 systemd 裝的主機。用 Docker 跑的見[用 Docker 安裝](docker.md)：要換啟動參數、環境變數或掛載時，移除容器再重新 `docker run`，原本有的參數和掛載都要帶。`docker restart` 沿用原本的參數。移除前先確認 home（`/var/lib/nexus-agent`）和工作區（`/srv/nexus-agent/workspace`）都掛了 volume 或主機目錄。沒掛的話，對話、帳號和金鑰會跟著容器一起不見。

## 設定代理

1. 在 home 的 `.env` 寫代理網址。用 systemd 部署的是 `/var/lib/nexus-agent/.env`，本機是 `~/.nexus-agent/.env`。

   ```bash
   HTTPS_PROXY=http://proxy.example.internal:8080
   HTTP_PROXY=http://proxy.example.internal:8080
   NO_PROXY=example.internal
   ```

   這個檔要讓 serve 的帳號讀得到。網址帶密碼時，擁有者設成 serve 的帳號，權限 `chmod 600`。

   沒帶 `--live` 的 serve 不讀 `.env`，要改在啟動環境 `export`。兩邊都有時，啟動環境的優先。

   **不要寫在目前資料夾的 `.env`**，serve 會拒絕啟動。目前資料夾就是 home 時沒有這個問題。
2. 要直連的內部主機寫進 `NO_PROXY`。寫主機名，寫法見[變數](#變數)。
3. 公司的代理會拆開 TLS 檢查時，把它的根憑證給 serve。這個變數只能放在啟動環境，不能寫在 `.env`。

   ```bash
   export NODE_EXTRA_CA_CERTS=/path/to/corporate-ca.pem
   ```

   那個檔要讓 serve 的帳號讀得到。用 systemd 的，在單元的 `[Service]` 加 `Environment=NODE_EXTRA_CA_CERTS=/path/to/corporate-ca.pem`。用 Docker 的，移除容器，帶著原本的參數和掛載重新 `docker run`，另外加上 `-e NODE_EXTRA_CA_CERTS=…` 和掛進憑證檔的 `-v`。
4. 重啟 serve。代理只在啟動時讀一次。用 systemd 的，改過單元檔要先 `daemon-reload`。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl restart nexus-agent
   ```

5. 看啟動輸出有沒有 `代理：` 開頭的警告。有的話，那個變數的值用不了，那個協定會改成直連。
6. 確認。用 `--live` 的 serve 送一則訊息，同時看代理的連線紀錄。

## 沒看到請求經過代理

1. 確認 serve 的行程真的拿到變數。只印名字，不印值，因為網址裡可能有密碼。

   ```bash
   sudo cat /proc/<serve 的 PID>/environ | tr '\0' '\n' | grep -i proxy | cut -d= -f1
   ```

   寫在 `.env` 的不會出現在這裡。那就檢查 `.env` 的位置和內容。
2. 檢查 `NO_PROXY` 有沒有放行那台主機。
3. 檢查網址是不是 `http://` 或 `https://` 開頭。

## MCP server 連不上

`per-thread` 是出貨的行程模型。它連 `https://` 的 MCP server 時，**只信 `NODE_EXTRA_CA_CERTS` 指的那個檔**，不信系統內建的憑證。經 `https://` 的代理連 MCP server 也一樣。

1. 看伺服器日誌。`沒設 NODE_EXTRA_CA_CERTS` 就是這個原因。
2. 把簽那台 server（或代理）的根憑證放進一個 PEM 檔。
3. 照[設定代理](#設定代理)第 3、4 步設好並重啟 serve。

## 變數

| 變數 | 說明 |
| --- | --- |
| `HTTP_PROXY` | `http://` 網址用的代理 |
| `HTTPS_PROXY` | `https://` 網址用的代理。沒設時用 `ALL_PROXY`，再沒有就用 `HTTP_PROXY` |
| `ALL_PROXY` | 上面兩個沒設時用它 |
| `NO_PROXY` | 要直連的主機，用逗號或空白分開 |

- 小寫的名字也可以，兩種都有時小寫優先。空白的值當成沒設。
- 要帳密就寫在網址裡，例如 `http://user:password@proxy:8080`。警告只寫變數名，不印網址。
- `NO_PROXY` 的 `example.com` 也包含 `api.example.com`。可以帶 `:port`。`*` 是全部直連。
- **`NO_PROXY` 不支援 `10.0.0.0/8` 這種網段**，要改寫成主機名。
- 本機位址永遠直連，不用列。
- **不支援 SOCKS**。設成 `socks5://` 時，那個協定會直連，不會改用另一個協定的代理。請改用代理軟體的 HTTP port。

## 要注意的事

- git 和用 stdio 起的 MCP server 會拿到同樣的代理變數，**包括網址裡的密碼**。在意的話，請公司提供不用帳密的代理入口。
- 用 Node 寫的 MCP server，Node 要 22.21 以上的 22.x 或 24 以上才會走代理，更舊的會直連。代理變數有一個值用不了時（例如 SOCKS），它也會直連。`curl` 和 `git` 還是讀得到那個值。
- 遙測一律直連，不走代理。主機不能直連時，遙測會送不出去，其他功能不受影響。
