# systemd 查閱表

安裝步驟見[用 systemd 安裝](../operations/systemd.md)。

## 主機要求

| 項目 | 要求 | 怎麼看 |
| --- | --- | --- |
| 平台 | Linux x86-64 | `uname -m` |
| Node | 22.19 以上的 22.x，或 24 以上。不支援 23 | `node --version` |
| C 函式庫 | glibc 2.28 以上，例如 RHEL／Rocky 8、Debian 10、Ubuntu 20.04。不支援 Alpine 這類用 musl 的系統 | `ldd --version` |
| cgroup | v2。v1 要另外設 `maxProcesses` | `stat -fc %T /sys/fs/cgroup` 印 `cgroup2fs` 是 v2 |
| systemd | 243 以上才認得 `OOMPolicy=` | `systemctl --version` |

systemd 小於 243 的主機（RHEL／Rocky 8 是 239，Debian 10 是 241）會忽略 `OOMPolicy=` 那一行，`systemctl show -p OOMPolicy` 也不會印。照 systemd 的原始碼看，這些版本不會因為一個行程用光記憶體就停掉整個服務，所以不用另外處理。這一點沒有實測。

## 位置

| 路徑 | 內容 |
| --- | --- |
| `/opt/nexus-agent/nexus-agent-<版本>-linux-x64` | 每一版各一個安裝目錄 |
| `/opt/nexus-agent/current` | 指到現在用的那一版。換掉它不影響正在跑的行程 |
| `/var/lib/nexus-agent` | 資料目錄（home），見[資料目錄查閱表](home-files.md) |
| `/srv/nexus-agent/workspace` | 工作區 |
| `/etc/systemd/system/nexus-agent.service` | 單元檔 |

- 資料目錄和工作區不能重疊，重疊了 serve 起不來。
- 一個資料目錄同時只能跑一台 serve。
- 工作目錄就是資料目錄，所以只讀 `/var/lib/nexus-agent/.env` 這一份 `.env`。工作目錄換成別的，那裡的 `.env` 也會讀，而且優先。代理設定只能寫在資料目錄的那一份，寫在另一份 serve 拒絕啟動。

## 單元檔的值

| 設定 | 值 | 意思 |
| --- | --- | --- |
| `StartLimitIntervalSec`、`StartLimitBurst` | 60、5 | 60 秒內啟動 5 次還不行就停手 |
| `Restart`、`RestartSec` | `on-failure`、5 | 失敗時隔 5 秒重啟 |
| `MemoryMax` | `4G` | 整個服務的記憶體上限，包括 MCP 子行程 |
| `--max-old-space-size` | 2867 | 每個 node 行程的 heap 上限，MiB |
| `OOMPolicy` | `continue` | 一個行程用光記憶體被殺時，其他行程照跑 |
| `KillSignal`、`KillMode` | `SIGTERM`、`mixed` | 停止時只通知主行程，由它照順序停其他行程 |
| `TimeoutStopSec` | 45 | 停止最多等幾秒，過了就強制結束 |
| `--port` | 8787 | 只聽 `127.0.0.1` |
| `--live` | 有 | 用真實模型，要有 API key |

## 停止要多久

| 行程模型 | 最壞幾秒 |
| --- | --- |
| `per-thread` 加組合模式（預設） | 41 |
| `per-thread`，`composition: false` | 32 |
| `single` | 5 |

這些是照程式的逾時加起來的，沒有實際量過。41 是 5 ＋ 4 ×（6 ＋ 3）：先等前台停收新請求 5 秒，再依序停四段行程，每段先等 6 秒、通知後再等 3 秒。

`TimeoutStopSec`、滾動更新和健康檢查的等待時間都要大於這個數字。

## 結束碼

預設的 `per-thread`：

| 結束碼 | 意思 |
| --- | --- |
| 0 | 正常停止。有行程沒收好也是 0，要看日誌 |
| 1 | 還沒起來就停了，例如變更紀錄壞了，或 `run/`、`supervisor-audit.jsonl` 的權限不對 |
| 3 | 幾支程式的版本對不上，安裝不完整 |
| 4 | 宿主行程連續 5 次起不來 |
| 5 | 宿主行程的插件清單壞了 |
| 6 | 前台起不來，例如缺 API key、狀態檔壞了。訊息在日誌裡 |

`single`：

| 結束碼 | 意思 |
| --- | --- |
| 0 | 正常停止，或停止時超過 5 秒被強制結束 |
| 1 | 起不來、停止時有東西沒收好、或發生沒接住的錯誤 |
| 134 | node 的 heap 用完 |

- 不是 0 的都會自動重啟，用 `systemctl stop` 停的不會。
- 超過 5 秒強制結束的，日誌會有一行 `serve 收尾逾時`。結束碼一樣是 0，要靠這一行分辨。

## 記憶體上限怎麼配

`--max-old-space-size` ＝ `MemoryMax`（MiB）× 0.7，小數捨去。剩下的三成給 heap 以外的東西，例如檔案快取、`rg` 和 MCP 子行程。

用 stdio 的 MCP server 是另外的子行程。一份設定一個子行程，各對話共用，兩種行程模型都一樣，不隨對話數增加。

記憶體警告出廠是關的。要先把 `memory-gauge` 那一列的 `reportIntervalMs` 設成例如 `60000`，再重啟 serve，用量超過門檻（預設 75%）時日誌才會印。欄位見[記憶體讀數與警告](capacity.md#記憶體讀數與警告)，怎麼改見[管理插件](../operations/plugins.md)。

- 不給 `--max-old-space-size` 時，node 自己推的上限大約是容器上限的一半。
- 打開記憶體警告之後，警告裡的 heap 上限會比旗標大一點，例如 2867 印 `2915.0 MiB`。
- 預設的 `per-thread` 下，這是每個行程各自的上限，不是合計。七成是用 `single` 量出來的，`per-thread` 還沒量過。

量測結果，用假模型一條一條開對話，直到 serve 停掉。量的時候打開了記憶體警告，每一組在停掉之前，日誌都先印過至少一行 `[記憶體] 警告`。

這組量測沒有開 MCP。開了會多出上面說的子行程，用量要另外加上去。打開記憶體警告，看 `記憶體用量` 那一種，不夠就加大 `MemoryMax`，或把 `--max-old-space-size` 往下調。

| 容器 | `--max-old-space-size` | 停掉前的記憶體用量 | 開到幾條 |
| --- | --- | --- | --- |
| 1g | 不給 | 66.0% | 202 |
| 1g | 614（60%） | 77.1% | 256 |
| 1g | 716（70%） | 86.5–88.5% | 304–309 |
| 1g | 768（75%） | 95.0% | 337 |
| 4g | 不給 | 58.1% | 1008 |
| 4g | 2867（70%） | 79.9% | 1439 |

75% 離上限太近。再多用一點，行程會直接被系統殺掉，日誌上沒有任何訊息。

## 用光記憶體時

| 誰被殺 | 結果 |
| --- | --- |
| 一條對話的行程 | 系統會先挑對話行程。只斷那一條，其他照常 |
| 主行程 | 整個服務停掉再自動重啟，受 `StartLimitBurst` 限制 |

systemd 會記一行 `A process of this unit has been killed by the OOM killer.`，不寫是哪個行程。核心日誌（`journalctl -k`）才看得到。

## 還沒實測的部分

`KillMode`、`OOMPolicy` 和自動重啟的行為，是照 systemd 的手冊和 v257 原始碼寫的，沒有在真的 systemd 上跑過。
