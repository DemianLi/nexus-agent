# 用 Docker 安裝

這一頁給主機管理者。照著做，會用 Release 的 `tar.gz` 建一個映像，跑一台從內網用 `https` 連得到的 serve。

先看[主機支援狀態](../reference/docker.md#主機支援狀態)。下面以 0.8.0 為例，版號換成你要裝的。

## 建映像

1. 下載 `nexus-agent-0.8.0-linux-x64.tar.gz`、`nexus-agent-0.8.0-linux-x64.cdx.json` 和這兩個檔的 `.sha256`，照[核對安裝內容](verify-install.md)第 1 步核對雜湊。
2. 開一個空目錄，放進 `tar.gz` 和 [`Dockerfile`](../../harness/deploy/Dockerfile)。安裝檔裡沒有 `Dockerfile`，要另外下載。
3. 在那個目錄建映像。

   ```bash
   docker build --platform linux/amd64 --build-arg NEXUS_VERSION=0.8.0 -t nexus-agent:0.8.0 .
   ```

## 驗證沙箱

每台要部署的主機都先做一次。它用暫存目錄跑一台 serve，不會碰到正式的資料。

1. 跑檢查。

   ```bash
   docker run --rm --init --entrypoint node nexus-agent:0.8.0 /opt/nexus-agent/current/lib/docker-check.js
   ```

2. 印 `通過` 就可以部署。印 `不通過` 時，照第一條原因處理。

   | 原因裡寫 | 怎麼做 |
   | --- | --- |
   | `這台主機沒有 Landlock` | 在主機上（不是容器裡）看 `/sys/kernel/security/lsm` 有沒有 `landlock`。沒有就要在核心打開它，見[主機條件](../reference/permissions.md#主機條件)。有的話，確認 Docker 沒有用自訂的 seccomp 設定 |
   | `只有部分強制` | 主機的核心太舊，要升級到 6.12 以上 |
   | `spawner 起不來` | 看輸出裡 `不通過` 上方，`沙箱 spawner 起不來：` 後面的原因。原因是 `seccomp: Invalid argument`，而且主機是 Apple 晶片的 Mac，就是不支援 |

不要為了通過加 `--privileged`、`--cap-add` 或 `seccomp=unconfined`，也不要改用 root。

不通過時 serve 照樣起得來，但搜尋檔案的工具會失敗，檔案的保護也不完整。

## 啟動

1. 準備 TLS 憑證，放在主機的 `/etc/nexus-agent/tls`，檔名是 `cert.pem` 和 `key.pem`。

   - 憑證由你們的內網 CA 簽發，要包含瀏覽器會開的主機名稱。
   - 私鑰不能加密。
   - 容器裡的帳號（uid 10001）要讀得到這兩個檔。

   ```bash
   sudo chown -R 10001 /etc/nexus-agent/tls
   sudo chmod 700 /etc/nexus-agent/tls
   sudo chmod 600 /etc/nexus-agent/tls/key.pem
   ```

2. 建一個網路。網段換成你們沒用到的。

   ```bash
   docker network create --subnet 172.30.65.0/24 nexus-net
   ```

3. 啟動。主機名稱和 IP 換成你們的。

   ```bash
   docker run -d --name nexus-agent --init --stop-timeout 45 --restart on-failure \
     --network nexus-net --ip 172.30.65.10 \
     -p 8787:8787 \
     -v nexus-home:/var/lib/nexus-agent \
     -v nexus-workspace:/srv/nexus-agent/workspace \
     -v /etc/nexus-agent/tls:/etc/nexus-agent/tls:ro \
     nexus-agent:0.8.0 \
     --workspace /srv/nexus-agent/workspace --port 8787 \
     --host 172.30.65.10 \
     --tls-cert /etc/nexus-agent/tls/cert.pem --tls-key /etc/nexus-agent/tls/key.pem \
     --trusted-host nexus.example.internal:8787
   ```

   兩個 `-v nexus-…` 不能少，少了的話容器刪掉，資料就跟著不見。每個參數的意思見[啟動參數](../reference/docker.md#啟動參數)。

4. 看啟動日誌。

   ```bash
   docker logs nexus-agent
   ```

   要看到這三行：

   - `nexus-agent 在 https://…`
   - `沙箱：Landlock ABI <數字>，完整強制`
   - `對話行程：寫入受 Landlock 限制（ABI <數字>），只准寫進寫根`

   少了後面兩行，照[驗證沙箱](#驗證沙箱)處理。

5. 從另一台機器確認連得到。兩個都要印 `ok`。

   ```bash
   curl --cacert <內網 CA 的根憑證> https://nexus.example.internal:8787/livez
   curl --cacert <內網 CA 的根憑證> https://nexus.example.internal:8787/readyz
   ```

   回 `403` 是 `--trusted-host` 跟網址對不上。

6. [建第一個帳號](accounts.md#建第一個帳號)，再打開網址登入。

這時用的是假模型，只會回固定的內容。

## 接真實模型

1. 把 API key 寫進資料目錄的 `.credentials.yaml`。輸入指令後貼上三行內容，按 Ctrl-D 結束。它會蓋掉整個檔，裡面已經有別的憑證時，要一起貼進去。

   ```bash
   docker exec -i nexus-agent sh -c 'umask 077; cat > /var/lib/nexus-agent/.credentials.yaml'
   ```

   ```yaml
   version: 1
   refs:
     NVIDIA_API_KEY: <你的 key>
   ```

2. 移除容器，資料在 volume 裡，不會不見。

   ```bash
   docker stop nexus-agent
   docker rm nexus-agent
   ```

3. 用[啟動](#啟動)第 3 步的指令再啟動一次，最後加上 `--live`。原本另外加過的參數和掛載（例如 `--patch`、`--env-file`、`-e`、`-p`）也要帶。

- 找不到 key 時，serve 拒絕啟動。
- key 不要寫進映像。用 `--env-file` 傳也可以，但能用 Docker 的人用 `docker inspect` 看得到。
- 要改成公司內部的模型閘道，用 patch 改 `live-model` 那一列的 `baseUrl`，做法見下一節。key 的其他放法見[放金鑰](credentials.md)。

## 加 patch 或 MCP server

1. 在 `Dockerfile` 的 `USER nexus-agent` 前面，把 patch 檔放進映像。擁有者一定要是 `nexus-agent`，而且群組和其他人不能寫，否則 serve 拒絕啟動。`COPY` 會沿用主機上的權限，所以建映像之前先改好。

   ```bash
   chmod 600 nexus.patch.yml
   ```

   ```dockerfile
   COPY --chown=nexus-agent:nexus-agent nexus.patch.yml /etc/nexus-agent/nexus.patch.yml
   ```

   檔案內容不能是空的，也不能只剩註解，否則 serve 起不來。拿掉最後一列時，內容要寫 `[]`。要刪掉檔案，先從啟動指令拿掉 `--patch`。

2. 在容器裡執行的（stdio）MCP server，它的程式和相依也要放進映像。patch 裡的 `command` 寫絕對路徑，例如 `/usr/local/bin/node`。
3. 重建映像，照[接真實模型](#接真實模型)第 2 步移除容器，再用[啟動](#啟動)第 3 步的指令啟動一次，最後加上 `--patch /etc/nexus-agent/nexus.patch.yml`。原本另外加過的參數和掛載（例如 `--live`、`--env-file`、`-e`、`-p`）也要帶。

需要新目錄時，先用 `RUN install -d` 建好再 `COPY`。`COPY --chmod=644` 順便建的目錄也會是 644，serve 進不去。

## 停止

```bash
docker stop nexus-agent
```

容器啟動時沒有加 `--stop-timeout 45` 的，用 `docker stop -t 45 nexus-agent`。等不夠久，最後幾筆對話紀錄可能不見。

換憑證之後要用 `docker restart -t 45 nexus-agent` 重啟才會生效。換版本照[升級與回滾](upgrade.md)做。
