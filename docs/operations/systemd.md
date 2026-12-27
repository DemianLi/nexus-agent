# 用 systemd 安裝

這一頁給主機管理者。照著做，會用 `nexus-agent` 這個系統帳號跑一台 serve，開機自動啟動。

單元檔是 [`nexus-agent.service`](../../harness/deploy/nexus-agent.service)，安裝檔裡沒有，要另外下載。每個值的意思見 [systemd 查閱表](../reference/systemd.md)。

## 安裝

下面的 `<版本>` 換成你下載的版號，例如 `0.7.0`。

1. 確認主機符合[主機要求](../reference/systemd.md#主機要求)。

   ```bash
   node --version
   ldd --version
   systemctl --version
   stat -fc %T /sys/fs/cgroup
   ```

   最後一行印的不是 `cgroup2fs` 時，做完第 6 步先照[限制同時開幾條對話](#限制同時開幾條對話)設定，再做第 7 步。

2. 下載 `nexus-agent-<版本>-linux-x64.tar.gz`、`nexus-agent-<版本>-linux-x64.cdx.json` 和這兩個檔的 `.sha256`，照[核對安裝內容](verify-install.md)第 1 步核對雜湊。第 2 步起要等這裡的第 5 步解開之後才做得了。

3. 建系統帳號、資料目錄和工作區。

   ```bash
   sudo useradd --system --home-dir /var/lib/nexus-agent --shell /usr/sbin/nologin nexus-agent
   sudo install -d -m 0700 -o nexus-agent -g nexus-agent /var/lib/nexus-agent
   sudo mkdir -p /opt/nexus-agent /srv/nexus-agent/workspace
   sudo chown nexus-agent:nexus-agent /srv/nexus-agent/workspace
   ```

4. 放模型的 API key。先建一個只有這個帳號讀得到的空檔，再用編輯器填。檔案已經存在時不要跑第一行，它會把檔案清空，裡面的憑證全部不見。

   ```bash
   sudo -u nexus-agent install -m 600 /dev/null /var/lib/nexus-agent/.credentials.yaml
   sudo -u nexus-agent "${EDITOR:-vi}" /var/lib/nexus-agent/.credentials.yaml
   ```

   填這三行。改過 `live-model` 那一列的 `apiKeyEnv` 的，名字換成你改的那個。

   ```yaml
   version: 1
   refs:
     NVIDIA_API_KEY: <你的 key>
   ```

   key 不要寫在指令或單元檔裡。指令會留在 shell 的歷史紀錄，單元檔的內容用 `systemctl show` 就看得到。其他放法見[放金鑰](credentials.md)。

5. 解開安裝檔，把 `current` 指到這一版。

   ```bash
   sudo tar --no-same-owner -xzf nexus-agent-<版本>-linux-x64.tar.gz -C /opt/nexus-agent
   sudo ln -sfn /opt/nexus-agent/nexus-agent-<版本>-linux-x64 /opt/nexus-agent/current
   ```

   接著從[核對安裝內容](verify-install.md)第 2 步做完。

6. 把[單元檔](../../harness/deploy/nexus-agent.service)存成 `/etc/systemd/system/nexus-agent.service`。`node` 不在 `/usr/bin` 時，`ExecStart` 換成 `which node` 印的路徑。之後的 `sudo … node` 指令說找不到 `node` 時，也換成那個路徑。然後檢查一次，沒有輸出就是沒問題。

   ```bash
   systemd-analyze verify /etc/systemd/system/nexus-agent.service
   ```

7. 啟動。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl enable --now nexus-agent
   ```

8. 確認起來了。第一行要看到 `active (running)`，第二行印出網址。

   ```bash
   systemctl status nexus-agent
   sudo journalctl -u nexus-agent | grep 'nexus-agent 在 http' | tail -n 1
   ```

9. [建第一個帳號](accounts.md#建第一個帳號)，再打開網址登入。serve 每次重啟，所有人都要重新登入。

多人共用這台主機的，接著照[在多人共用的主機上部署](shared-host.md)檢查一遍。

## 讓別人連得進來

serve 預設只聽 `127.0.0.1`，其他機器連不到。三種做法選一種：

1. 只有少數人用：用 SSH 轉 port，見[用 SSH 轉 port](shared-host.md#用-ssh-轉-port)。
2. 已經有反向代理：見[放在反向代理後面](reverse-proxy.md)。
3. 直接從內網連：見[直接綁內網位址](shared-host.md#直接綁內網位址)。

## 改記憶體上限

`MemoryMax` 和 `--max-old-space-size` 要一起改。只加大 `MemoryMax`，node 用不到多的部分。

1. 算出新的 `--max-old-space-size`：`MemoryMax` 換成 MiB，乘 0.7，小數捨去。例如 8G 是 8192 MiB，得到 5734。
2. 改 `/etc/systemd/system/nexus-agent.service` 的 `MemoryMax` 和 `ExecStart`。
3. 照[改單元檔之後](#改單元檔之後)套用。

## 限制同時開幾條對話

主機是 cgroup v1 時一定要做。serve 在這種主機上看不到 `MemoryMax`，會照整台主機的記憶體算，開太多就會被系統殺掉。

1. 建資料夾。它屬於 root，serve 只要讀得到就好。

   ```bash
   sudo install -d -m 0755 /etc/nexus-agent
   ```

2. 寫一個 patch 檔，例如 `/etc/nexus-agent/nexus.patch.yml`。`maxProcesses` 是同時活著的對話行程數，預先開好的那一個也算。數字怎麼估見[名額](../reference/process-model.md#名額)。

   ```yaml
   - id: thread-capacity
     config:
       maxProcesses: 8
   ```

   檔案內容不能是空的，也不能只剩註解，否則 serve 起不來。拿掉最後一列時，內容要寫 `[]`。要刪掉檔案，先從啟動指令拿掉 `--patch`。

3. 檔案和它的目錄都不能讓別人改，檔案的擁有者要是 `nexus-agent`，否則 serve 拒絕啟動。

   ```bash
   sudo chown nexus-agent:nexus-agent /etc/nexus-agent/nexus.patch.yml
   sudo chmod 600 /etc/nexus-agent/nexus.patch.yml
   ```

4. 在 `ExecStart` 最後加上 `--patch /etc/nexus-agent/nexus.patch.yml`。
5. 還沒啟動過的，接著做[安裝](#安裝)第 7 步。已經在跑的，照[改單元檔之後](#改單元檔之後)套用。

## 改用單一行程

預設每條對話各有自己的行程。要全部放在同一個行程：

1. 在 `ExecStart` 的 `serve.js` 後面加 `--process-model single`。
2. 照[改單元檔之後](#改單元檔之後)套用。

## 改單元檔之後

重啟會斷開進行中的對話，所有人也要重新登入。

1. 套用新的單元檔。

   ```bash
   sudo systemctl daemon-reload
   sudo systemctl restart nexus-agent
   ```

2. 確認改到的值有生效，例如：

   ```bash
   systemctl show -p OOMPolicy -p MemoryMax -p TimeoutStopUSec nexus-agent
   ```

自己寫單元檔的，至少要有 `OOMPolicy=continue`、`KillMode=mixed`，`TimeoutStopSec` 要大於 41。少了 `OOMPolicy=continue`，一條對話用光記憶體，整個服務都會停。

不要加 `ProtectSystem=`、`PrivateTmp=` 這類 systemd 沙箱設定。它們會改變 MCP server 和檔案工具看得到的路徑。一定要加，就先在自己的機器上試過。檔案的保護由 serve 自己做，見[檔案圍堵](../internals/sandbox.md#檔案圍堵)。

## 起不來或停下來了

1. 看狀態和最後幾行日誌。

   ```bash
   systemctl status nexus-agent
   sudo journalctl -u nexus-agent -n 50
   ```

2. 照訊息處理。

   | 看到什麼 | 怎麼做 |
   | --- | --- |
   | `缺少環境變數 NVIDIA_API_KEY` | 照[安裝](#安裝)第 4 步補上 key |
   | `已經有另一個 serve 在用` | 同一個資料目錄只能跑一台。停掉另一台，或給這一台自己的資料目錄和 port |
   | 指名資料目錄裡某個檔 | 照[修好壞掉的狀態檔](upgrade.md#修好壞掉的狀態檔) |
   | 只有結束碼 | 查[結束碼](../reference/systemd.md#結束碼) |
   | `JavaScript heap out of memory` | [改記憶體上限](#改記憶體上限) |
   | `killed by the OOM killer` | 有行程用光記憶體。`sudo journalctl -k` 看得到是哪一個。記憶體不夠就[改記憶體上限](#改記憶體上限) |
   | `serve 收尾逾時` | 上次停止時有東西沒收完，最後幾筆對話紀錄可能不見了 |

3. 單元變成 `failed` 之後不會再自己重啟。處理好原因，再啟動一次。

   ```bash
   sudo systemctl reset-failed nexus-agent
   sudo systemctl start nexus-agent
   ```

## 換版本

照[升級與回滾](upgrade.md)做。不能只把 `current` 指回舊版，舊版不保證讀得了新版寫過的資料。

## 不用這份單元檔

從原始碼跑，或自己寫腳本啟動的，要自己設 node 的記憶體上限。沒設也能跑，但 node 通常只用到容器上限的一半左右。沒有設記憶體上限的主機不用做。

1. 照[改記憶體上限](#改記憶體上限)第 1 步算出數字。
2. 用其中一種方式給：
   - 啟動指令寫 `node --max-old-space-size=<數字> …`。
   - 在啟動環境設 `NODE_OPTIONS=--max-old-space-size=<數字>`。

不能寫在 `.env`。`.env` 裡有 `NODE_OPTIONS`，serve 會拒絕啟動。
