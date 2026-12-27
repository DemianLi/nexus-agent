# Docker 查閱表

操作步驟見[用 Docker 安裝](../operations/docker.md)。

## 主機支援狀態

「支援」是指在那種主機上，用 Docker 的預設權限，[驗證沙箱](../operations/docker.md#驗證沙箱)會通過。

| 主機 | 狀態 |
| --- | --- |
| Linux x86-64，核心 6.12 以上並開啟 Landlock | 支援。每次打包都在 GitHub 的 `ubuntu-latest` 上驗證 |
| Mac（Apple 晶片），Docker Desktop | 不支援。模擬 `linux/amd64` 時裝不上 seccomp，也沒有 Landlock |
| Windows，Docker Desktop（WSL2） | 還沒驗過。先跑驗證沙箱，看結果決定 |

- 沒有 `linux/arm64` 的映像。
- 主機是 cgroup v1 時，serve 看不到容器的記憶體上限。要另外設 `maxProcesses`，見[限制同時開幾條對話](../operations/systemd.md#限制同時開幾條對話)的 patch。
- Landlock 看的是主機的核心，不是映像。完整強制要 Landlock ABI 6。

## 映像

由 [`harness/deploy/Dockerfile`](../../harness/deploy/Dockerfile) 建，內容只來自 Release 的 `tar.gz`，不從原始碼建。

| 項目 | 值 |
| --- | --- |
| 平台 | `linux/amd64` |
| 基底映像 | `node:22-bookworm-slim`。要換的話，glibc 要 2.28 以上，Node 要 22.19 以上的 22.x 或 24 以上 |
| 帳號 | `nexus-agent`，uid 10001 |
| 安裝目錄 | `/opt/nexus-agent`，擁有者是 root，serve 只能讀 |
| 資料目錄（home） | `/var/lib/nexus-agent`，權限 `0700` |
| 工作區 | `/srv/nexus-agent/workspace` |
| port | 8787 |
| node 的 heap 上限 | `--max-old-space-size=2867`，配 4 GiB 的容器 |
| 行程模型 | `per-thread` 加組合模式 |
| 預設參數 | `--workspace /srv/nexus-agent/workspace --port 8787` |

容器用 `--memory` 設了別的上限時，heap 上限要一起改，算法見[記憶體上限怎麼配](systemd.md#記憶體上限怎麼配)。它寫在映像的 `ENTRYPOINT`，要改 `Dockerfile` 再重建。

## 啟動參數

`docker run` 的：

| 參數 | 意思 |
| --- | --- |
| `--init` | 要加。替 serve 清掉結束的子行程 |
| `--stop-timeout 45` | 要加。停止最壞要 41 秒，見[停止要多久](systemd.md#停止要多久)。沒設的話 Docker 會提早強制結束 |
| `--restart on-failure` | 失敗時自動重啟 |
| `--network`、`--ip` | 給容器固定的 IP，`--host` 要用 |
| `-p 8787:8787` | 主機的 8787 轉到容器 |
| `-v nexus-home:…` | 資料目錄。同一個 volume 同時只能給一個容器用 |
| `-v nexus-workspace:…` | 工作區 |

給 serve 的，寫在映像名稱後面：

| 參數 | 意思 |
| --- | --- |
| `--workspace`、`--port` | 要再寫一次。後面給了任何參數，映像的預設參數就不算了 |
| `--host <IP>` | 聽哪個位址。不寫是容器裡的 `127.0.0.1`，外面連不進來。不收 `0.0.0.0` 和 `::` |
| `--tls-cert`、`--tls-key` | `--host` 不是 `127.0.0.1` 時一定要給，否則起不來 |
| `--trusted-host <主機:port>` | 瀏覽器實際開的位址，可以給多次。沒列的回 `403` |
| `--live` | 用真實模型 |
| `--patch <檔>` | 疊上自己的設定，可以給多次 |

資料目錄改掛主機的目錄時，擁有者要是 uid 10001，權限 `0700`。用具名 volume 不用管，第一次掛上會沿用映像裡的設定。

## 驗證沙箱查什麼

用跟正式環境一樣的組態，在容器的暫存目錄跑一台 serve，查這五件事：

- 啟動日誌寫 `沙箱：Landlock ABI <數字>，完整強制`。
- 啟動日誌寫 `對話行程：寫入受 Landlock 限制（ABI <數字>），只准寫進寫根`。
- 用內建的假模型跑一輪，寫一個檔，再用 grep 找到它。
- 該有的行程都在跑，對話行程不能再提高權限。
- 一般模式的工具讀不到允許範圍以外的檔，全權模式讀得到同一個檔。

| 輸出 | 結束碼 |
| --- | --- |
| `通過` | 0 |
| `不通過`，下面每行一條原因 | 1 |

## 沙箱不完整時

serve 照樣起得來，影響如下。「這些工具」是 `grep`、`glob` 和改動卡用的 git。

| 狀況 | 全權模式 | 其他模式 |
| --- | --- | --- |
| 沒有 Landlock | 可以用 | 不能用，`grep`、`glob` 回 `SANDBOX_UNAVAILABLE` |
| spawner 起不來 | 不能用 | 不能用 |
| Landlock 只有部分強制 | 可以用 | 可以用，但保護不完整 |
