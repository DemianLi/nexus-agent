# 放在反向代理後面

這一頁給主機管理者。照著做完，使用者開 `https://app.example/nexus/` 就能用 nexus-agent。

這一頁的 `systemctl`、`journalctl` 和 `systemd-tmpfiles` 指令只適用 systemd 裝的主機。用 Docker 跑的見[用 Docker 安裝](docker.md)：要換啟動參數、環境變數或掛載時，移除容器再重新 `docker run`，原本有的參數和掛載都要帶。`docker restart` 沿用原本的參數。移除前先確認 home（`/var/lib/nexus-agent`）和工作區（`/srv/nexus-agent/workspace`）都掛了 volume 或主機目錄。沒掛的話，對話、帳號和金鑰會跟著容器一起不見。

代理要跟 serve 在同一台主機上。serve 改聽一個 Unix socket，只有代理連得進來。網域名稱、TLS 和 `/nexus/` 這段路徑都由代理處理。範例用 nginx，網域是 `app.example`，照你的環境換掉。

要把 `<nexus-chat>` 嵌進別的系統時，也是這樣架：`/nexus/` 轉給 serve，其餘路徑轉給那個系統的伺服器。元件怎麼放見[把對話框放進自己的網頁](embed-chat.md)。

## 1. 建 socket 的目錄

誰走得進這個目錄，誰就連得到 serve。

1. 確認代理的群組裡只有代理的帳號，並記下群組的數字 gid，也就是第三欄。

   ```bash
   getent group nginx
   ```

2. 建目錄。`/run` 每次開機都會清空，所以交給 systemd-tmpfiles 建。`nexus-agent` 是 serve 的帳號，`nginx` 是代理的群組。

   ```bash
   echo 'd /run/nexus-agent 0750 nexus-agent nginx -' | sudo tee /etc/tmpfiles.d/nexus-agent.conf
   sudo systemd-tmpfiles --create /etc/tmpfiles.d/nexus-agent.conf
   ```

目錄的擁有者、群組或權限不對，serve 就起不來，錯誤訊息會寫哪一項。完整的規則見[socket 的目錄](../reference/http.md#socket-的目錄)。

## 2. 讓 serve 改聽 socket

1. 改 serve 的啟動指令。用 systemd 的，把 `ExecStart` 的 `--port 8787` 換成這四個旗標，原本有的其他旗標（例如 `--patch`）留著。原本直接綁內網位址的，拿掉 `--host` 和兩個 `--tls-*`，不然 serve 起不來。

   ```bash
   serve --unix-socket /run/nexus-agent/serve.sock --socket-group <代理群組的 gid> \
         --trusted-host app.example --public-url https://app.example/nexus/ \
         --live --workspace /srv/nexus-agent/workspace
   ```

   - `--trusted-host` 是使用者網址列上的主機名。沒列到的一律回 `403`。
   - `--public-url` 是使用者開的網址，只用來印在啟動輸出。
2. 重啟 serve。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl restart nexus-agent
   ```

改完之後 serve 不聽任何 port，SSH 轉 port 就不能用了，使用者都要經代理連進來。

## 3. 設定 nginx

1. 把這一段放進 nginx 的設定，換掉網域、憑證和 `host_app` 的位址。沒有要嵌進別的系統時，拿掉 `upstream host_app` 和 `location /`。

```nginx
upstream nexus_agent {
    server unix:/run/nexus-agent/serve.sock;
}

# 宿主頁的伺服器，位址換成它實際的。沒有嵌入元件、只開獨立頁面的話，拿掉這段與下面的 location /。
upstream host_app {
    server 192.0.2.10:80;
}

map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      '';
}

server {
    listen 443 ssl;
    server_name app.example;
    ssl_certificate     /etc/nginx/tls/app.example.crt;
    ssl_certificate_key /etc/nginx/tls/app.example.key;

    # 裸的掛載路徑轉成帶 / 的：serve 看不到 /nexus，補不回來。
    location = /nexus {
        absolute_redirect off;
        return 308 /nexus/$is_args$args;
    }

    location /nexus/ {
        # 結尾的 / 剝掉 /nexus 前綴：serve 只認根路徑。
        proxy_pass http://nexus_agent/;
        # WebSocket 要 HTTP/1.1；舊版 nginx 預設 1.0。
        proxy_http_version 1.1;

        # Host 原樣轉：serve 拿它比 --trusted-host。$host 會丟掉 port，用 $http_host。
        proxy_set_header Host $http_host;

        # WebSocket（獨立頁面的 /threads/mux、元件的 /embed/threads/mux）。
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        # 會話 cookie 改成只送給掛載路徑，並只走 HTTPS。
        proxy_cookie_path / /nexus/;
        proxy_cookie_flags ~ secure;

        # nginx 預設只收 1m，附件上傳會回 413。要傳更大的檔就調高。
        client_max_body_size 300m;
    }

    location / {
        proxy_pass http://host_app;
        proxy_http_version 1.1;

        proxy_set_header Host $http_host;
        # 宿主頁的伺服器在代理後面看不到 https 與使用者的位址。
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $remote_addr;

        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;

        # 上傳的本文邊收邊轉。
        proxy_request_buffering off;
        # 長連線閒置到 1 小時才切斷（nginx 預設 60 秒）。
        proxy_read_timeout 1h;

        # 照宿主頁的伺服器自己的上限。
        client_max_body_size 100m;
    }
}
```

2. 檢查設定，再重新載入。

   ```bash
   sudo nginx -t
   sudo systemctl reload nginx
   ```

這些行不能少：

| 設定 | 少了會怎樣 |
| --- | --- |
| `proxy_pass` 結尾的 `/` | serve 收到 `/nexus/…`，認不得這個路徑 |
| `Host $http_host` | 改用 `$host` 會丟掉 port，跟瀏覽器送的 `Origin` 對不上，請求會回 `403` |
| `proxy_http_version 1.1`、`Upgrade`、`Connection` | WebSocket 連不上，網頁會改用 SSE |
| `proxy_cookie_path`、`proxy_cookie_flags` | 登入的 cookie 會送到宿主頁的路徑，也沒有 `Secure` |
| `location = /nexus` | 使用者少打結尾的 `/` 就開不了 |
| `client_max_body_size` | 超過 1 MB 的附件會被 nginx 回 `413` |

這些不要加：

- 不要用 `proxy_hide_header` 拿掉 serve 的安全標頭，也不要用 `add_header` 再送一份。
- 不要對 `/nexus/` 設 `proxy_cache` 或 `expires`。`embed.js` 設成長快取的話，升級後使用者會拿到舊檔。
- 不要在 serve 的 HTML 裡插腳本，例如監控片段。瀏覽器會照安全標頭擋掉。
- 不用替 `/nexus/` 關緩衝或加長逾時。serve 會自己處理串流，每 2 秒有心跳。

各標頭的值見[回應標頭](../reference/http.md#回應標頭)。

## 4. 確認

1. 在主機上執行。

   ```bash
   sudo ss -ltnp | grep node                       # 沒有 serve
   ls -ld /run/nexus-agent                          # drwxr-x--- nexus-agent nginx
   sudo curl --unix-socket /run/nexus-agent/serve.sock http://localhost/livez             # ok
   sudo curl --unix-socket /run/nexus-agent/serve.sock http://localhost/readyz            # ok
   sudo -u nobody curl --unix-socket /run/nexus-agent/serve.sock http://localhost/livez   # 連不進去
   curl -sI https://app.example/nexus               # 308，Location: /nexus/
   journalctl -u nexus-agent | grep 'nexus-agent 在 http' | tail -n 1   # https://app.example/nexus/
   ```

   `readyz` 也可能回 `closing` 或 `storage-full`，意思見[監看查閱表](../reference/monitoring.md#端點)。
2. 用瀏覽器開 `https://app.example/nexus/`，用帳號登入。還沒有帳號，先照[建第一個帳號](accounts.md#建第一個帳號)建一個。

外面也打得到 `https://app.example/nexus/livez` 和 `/nexus/readyz`。不想給外面看，就在 nginx 擋掉這兩個路徑。

## 5. 跟宿主頁的系統核對

只有嵌進別的系統時要做。那個系統搬到代理後面，看到的會是 `http` 和代理的位址。

1. 請對方用 `X-Forwarded-Proto` 判斷 `https`，用 `X-Forwarded-For` 取得使用者的位址。`X-Forwarded-For` 由 nginx 覆寫，使用者偽造不了。前面還有別層代理時，這裡拿到的是那一層的位址。
2. 請對方檢查自己產生的完整網址和轉址。照 `Host` 和協定組網址的，可能組出 `http://`。`Location` 用相對路徑，或照 `X-Forwarded-Proto` 組，就沒有問題。
3. 把 `location /` 的 `client_max_body_size` 改成對方系統自己的上限。
4. 對方的 cookie 是 `Path=/` 時，也會送到 `/nexus/`，serve 不讀它。反過來，serve 的頁面看得到宿主頁的哪些東西，見[放進網頁](embed-chat.md#放進網頁)。

`location /` 的 `proxy_read_timeout 1h`，是為了讓對方沒有心跳的長連線不會在閒置 60 秒時斷掉。`proxy_request_buffering off` 讓對方在上傳途中就收得到資料。

## 遇到問題

### nginx 回 `502`

1. 看 nginx 的錯誤紀錄。`Permission denied` 是目錄的群組不對，`No such file or directory` 是 serve 沒有起來。
2. 群組不對時，照[第 1 節](#1-建-socket-的目錄)重建目錄，再重啟 serve。

### serve 起不來，說 socket 上已經有行程在聽

1. 查是哪個行程，通常是另一台 serve。

   ```bash
   sudo ss -lxp | grep serve.sock
   ```

2. 停掉多的那一台再啟動。

serve 當機留下的 socket 檔不用處理，下次啟動會自己清掉。

### 宿主頁的串流一次才來一大段

先不要動 nginx。這份範本會逐筆轉送，不用關緩衝。真的有延遲時：

1. 請對方在串流的回應加 `X-Accel-Buffering: no`。
2. 對方改不了時，只替那條路徑另開一個 `location`，照抄 `location /` 的內容再加 `proxy_buffering off`。不要對整個 `location /` 關，不然慢的使用者下載大檔時，會一直佔住對方伺服器的連線。

## 測過的範圍

範本在 nginx 1.30.6 和 Debian 12 的 nginx 1.22.1 上測過。用 systemd 單元起 serve 的步驟還沒有實測。
