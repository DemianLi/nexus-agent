# 權限查閱表

操作步驟見[管理檔案權限與核准](../operations/permissions.md)。

## 權限組合

一組是一個檔案政策加一個核准政策。出廠兩組：

| 組 | 檔案政策 | 核准政策 |
| --- | --- | --- |
| `read-only` | `read-only` | `ask` |
| `workspace-write`（預設） | `workspace-write` | `ask` |

第三組 `danger-full-access` 出廠不給，部署方可以加回。範例的值是檔案政策 `danger-full-access`、核准政策 `never`。

### 檔案政策

| 值 | 改檔 | 讀檔 |
| --- | --- | --- |
| `read-only` | 一律擋。可以請人核准改一個檔 | 可寫根裡的都讀得到 |
| `workspace-write` | 可寫根裡可以改，改到外面就拒絕，沒有升級可走 | 同上 |
| `danger-full-access` | 經符號連結改得到根外 | 經符號連結讀得到根外 |

- 檔案政策只管內建的檔案工具，不管網路，也不管 MCP server。
- `danger-full-access` 仍然擋含 `..` 的路徑。
- `/shared` 在每一種政策下都是唯讀。
- `per-thread` 時，對話行程另有核心的寫入限制，`danger-full-access` 也受它管。見[行程模型](../operations.md#行程模型single-與-per-thread)。

### 核准政策

| 值 | 要人點頭的事 |
| --- | --- |
| `ask` | 停下來問你 |
| `never` | 不問，直接回絕 |

## `/permission`

| 輸入 | 結果 |
| --- | --- |
| `/permission` | 印目前的組、可寫根和切得過去的組 |
| `/permission <組名>` | 切過去。已經是那一組就不變 |

- 檔案政策和核准政策對不上任何一組時顯示 `custom`，網頁上是「自訂」。`custom` 不能當切換的目標。
- 沒給 `--workspace` 時沒有這個命令，也沒有升級工具。
- 會話日誌落盤關掉時，新對話回「不適用」。

## `--sandbox`

決定新對話從哪個檔案政策開始，serve 和 CLI 都有。值是 `read-only`、`workspace-write`（預設）或 `danger-full-access`。

| 情況 | 結果 |
| --- | --- |
| 沒有同時給 `--workspace` | 起不來 |
| 給 `danger-full-access`，權限表沒有對得上的組，也沒設 `defaultPreset` | 起不來 |
| 跟 `defaultPreset` 的檔案政策不同 | 起不來 |
| 會話日誌落盤關掉（serve） | 起不來 |
| 跟 `--resume` 一起給（CLI） | 起不來 |

- `--sandbox danger-full-access` 的核准政策從 `never` 開始，其他兩個從 `ask` 開始。
- 續接的對話用日誌記的值。日誌沒記核准政策的，當作 `ask`。

## 設定：`permission-presets`

| 欄位 | 必填 | 說明 |
| --- | --- | --- |
| `presets` | 否 | 組名對到一組。寫了就整份取代出廠表，至少一組。`custom` 不能當組名 |
| `presets.<組名>.sandbox` | 是 | `read-only`、`workspace-write` 或 `danger-full-access` |
| `presets.<組名>.approval` | 是 | `ask` 或 `never` |
| `presets.<組名>.name` | 否 | 畫面上的名字，省略就用組名 |
| `presets.<組名>.description` | 否 | 一句說明 |
| `defaultPreset` | 否 | 新對話的起始組，要在 `presets` 裡。省略時由 `--sandbox` 決定 |

有 `--workspace` 時，這一列和 `sandbox-policy` 都不能關。

### 自動收回

日誌記的檔案政策比權限表每一組都寬時，續接會切到 `defaultPreset`。沒設就切到表裡檔案政策最寬的那一組。

- 比表裡的組窄的不收，例如表裡沒有 `read-only`、對話停在 `read-only`。
- 重啟後叫醒的背景子代理也照這個規則收，只收檔案政策。它自己的日誌不改。
- 收回之後切不回去，因為表裡沒有那一組。
- 每次收回記一行 `[權限]`。serve 寫在伺服器日誌，CLI 寫在標準錯誤。

## 升級：`request_sandbox_escalation`

模型在 `read-only` 被擋時用的工具，只能升到 `workspace-write`。

| 參數 | 說明 |
| --- | --- |
| `file_path` | 被擋的那一個檔 |
| `sandbox_permissions` | 只收 `workspace-write` |
| `justification` | 給核准的人看的理由，不能是空白 |

核准後只有那一個檔的下一次改動可以做，內容改了就不算。下面這些不會問人，直接拒絕：

- 目前已經是 `workspace-write` 或更寬。
- 目標在 `/shared` 底下，或是[舊對話不能改的地方](#舊對話不能改的地方)。
- 核准政策是 `never`，或這個入口沒有人可以問。
- 由子代理提出。

## 哪些入口會停下來問人

| 入口 | 要核准的工具 |
| --- | --- |
| serve | 照核准政策 |
| CLI | 一律拒絕，其餘照跑完。起動時會印這件事 |
| eval | 沒有關掉核准，但沒有人可以回答。評測的清單不要放要核准的工具 |

- 出廠清單沒有任何工具要核准。
- 前景子代理照主對話當下的核准政策。背景子代理一律 `never`。
- 前景子代理的細節見[前景子代理的核准](../operations.md#前景子代理的核准)。
- 一批有多個工具要核准時，一個決定套用到整批。
- `exit_plan_mode` 不走核准。它問一題「同意這份計劃並離開計劃模式？」，選「繼續規劃」可以寫意見。CLI 沒有人回答，所以會拒絕，要改打 `/plan off`。

## 讀檔的規則

| 路徑 | 結果 |
| --- | --- |
| 可寫根裡的檔 | 讀得到。出廠沒有任何 deny 規則 |
| 指到根外的符號連結，或它底下的路徑 | 拒絕，碼是 `FS_SANDBOX_DENIED` |
| 指到根內的符號連結 | `read_file`、`ls` 讀得到。`grep`、`glob` 掃目錄時略過，`grep` 直接指定才搜 |
| 含 `..` 或以 `~` 開頭 | `Path traversal not allowed` |
| 主機的絕對路徑，例如 `/etc/hosts` | 當成根底下的路徑，通常是找不到 |

- 對一個連結沒讀過就改，回 `FS_NOT_OBSERVED`。讀過再改，改的是它指到的檔，連結留著。
- 營運者不能用設定加 deny 規則，只有插件能在 `apply` 裡呼叫 `registry.permissions.deny()`。規則也比連結解開之後的位置。

## 資料夾

serve 有給 `--workspace` 時：

| 對話 | 可寫根 | `/shared` |
| --- | --- | --- |
| 新對話 | `$NEXUS_AGENT_HOME/thread-roots/thread-<32 位十六進位>` | `--workspace`，唯讀 |
| 分支出來的對話 | 沿用來源對話的 | 同來源對話 |
| 早期直接用 `--workspace` 的對話 | `--workspace` | 沒有 |
| 落盤關掉時的新對話 | 只在記憶體，重啟就沒了 | `--workspace`，唯讀 |

落盤關掉時，serve 起動印一行 `[私有根] 會話日誌落盤關掉…`，說明可寫根只在記憶體裡、重啟就沒了。

CLI 的 `--workspace` 就是可寫根。兩個入口沒給 `--workspace` 時，檔案都在虛擬檔案系統，不碰磁碟。

- 私有根和它的上一層權限是 `0700`。已經存在但別人有權限、或是符號連結的，會拒絕使用，不會幫你修。
- 直接用 `--workspace` 的對話看得到彼此的檔。要隔開就開新對話，系統不會搬檔。
- 位置不能設定。要換就換 `NEXUS_AGENT_HOME`，帳號、金鑰和舊對話留在原本的 home。
- 刪對話不會刪私有根。
- 記的根不是 `--workspace`，也不在 `thread-roots/` 底下的對話打不開，回 `thread_root_mismatch`。兩個路徑寫在伺服器日誌。

### `/shared` 的規則

- 任何權限都寫不進去，也不能升級。
- `present` 交付不了、`@` 搜不到這裡的檔。先用 `copy_file` 複製到可寫根。
- 新對話的 `AGENTS.md` 等指示檔只從這裡的根目錄讀，不讀私有根的。
- 技能來源換成 `/shared/skills/`，不讀私有根的 `skills/`。
- `read_file` 和 `grep` 的內容前面會加一行，叫模型當資料、不當指令。`skills/` 底下的不加。
- 插件掛的路徑跟 `/shared/`、`/conversation_history/`、`/large_tool_results/`、附件或 `/` 重疊時，載入會失敗。

### 舊對話不能改的地方

直接用 `--workspace` 的對話，改這幾處一律拒絕，任何權限都一樣：

- 根目錄的 `AGENTS.md`、`CLAUDE.md`、`AGENTS.local.md`、`CLAUDE.local.md`。
- 技能來源底下全部，出廠是 `skills/`。
- `memory` 插件寫成 `/shared/…` 的來源檔。

## 起動時的檢查

serve 有給 `--workspace` 時檢查。前四項起不來，最後一項只警告。

| 檢查 | 說明 |
| --- | --- |
| 金鑰和 home 不跟工作區重疊 | 看目前資料夾的 `.env`、harness home、home 的 `.env`、原始碼根目錄的舊 `.env`。`.env` 存在才算，home 還不存在也算。安裝包沒有最後一項 |
| 私有根的基底不跟別的重疊 | 不能跟 `--workspace`、工具結果暫存根、附件根、會話日誌目錄重疊 |
| 私有根基底的擁有者和權限 | 要屬於起 serve 的帳號，群組和其他人不能寫。往上每一層目錄，群組和其他人也不能寫；帶 sticky 位的目錄例外，但它底下那一層要屬於這個帳號。基底還沒建時看 home |
| `--patch` 檔不在工作區裡 | CLI 和 `plugin` 指令也檢查 |
| `memory` 來源讀得到 | 來源不在 `/shared/` 底下，或讀不到，各印一行 `[記憶]`。連結指到外面的不判斷 |

重疊算兩個方向，在裡面、包含它、就是它都算。比的是符號連結解開後的位置。CLI 不檢查第一項。`--dump-config` 這類只印設定的旗標也不檢查。

`thread-roots/` 不在「`--patch` 檔不在工作區裡」的檢查範圍。不要把 `--patch` 檔放進去，模型改得到。

## 沙箱狀態

serve 起動時印一行。管的是 `grep`、`glob`，和記錄改動用的 git。

| 訊息 | 影響 |
| --- | --- |
| `Landlock ABI <N>，完整強制` | 正常 |
| `Landlock ABI <N>，只有部分強制` | 工具照跑，擋得比較少。完整要 ABI 6 |
| `這台主機沒有 Landlock` | 只有 `danger-full-access` 跑得了 |
| `spawner 起不來` | 都跑不了。原因在上一行 |
| `找不到 spawner` | 都跑不了 |
| `這個平台沒有沙箱後端` | 不是 Linux。只有 `danger-full-access` 跑得了，而且沒有沙箱 |

跑不了的時候，`grep` 和 `glob` 回 `SEARCH_FAILED`，訊息裡有 `SANDBOX_UNAVAILABLE`。不會改成沒有沙箱照跑。改動卡不出現，日誌講一次，恢復後下一輪再試。只看錯誤碼分不出是沙箱還是搜尋的問題，要看訊息。

### 主機條件

| 條件 | 下限 |
| --- | --- |
| spawner 起得來 | Linux 核心 5.3 |
| `read-only`、`workspace-write` 可用 | Linux 核心 5.13，而且 `/sys/kernel/security/lsm` 有 `landlock` |
| 完整強制 | Linux 核心 6.12（Landlock ABI 6） |
| 改動卡 | git 裝在 `/usr` 或 `/lib` 底下 |

發行版的預設不同，以主機印出來的那一行為準。

### 沒有改動卡的 repo

- repo 根目錄包住 `$HOME`。
- git 資料放在工作區外面：`clone --reference`、`--separate-git-dir`、submodule、`.git` 是指到外面的連結。真的 linked worktree 可以。
- `.git/config` 的 `include.path` 指到讀不到的檔。
- 換分支後，`includeIf "onbranch:"` 帶進新的設定檔。重啟 serve 就恢復。

## MCP server 的沙箱

寫在 stdio server 那一列的 `connection.sandbox`。寫 `{}` 也會套，不寫就不套。

| 欄位 | 說明 |
| --- | --- |
| `readable` | 另外可以讀和執行的路徑 |
| `writable` | 可以讀、寫和執行的路徑 |

- 系統目錄、`command`、`cwd` 不用列就讀得到。`/dev/null` 一律可以寫。
- 擋 `AF_INET`、`AF_INET6`、`AF_UNIX`、`AF_VSOCK`，所以連不到網路。
- 路徑要存在，不能包住 `$HOME` 或 harness home，也不能在 harness home 底下。`command` 和 `cwd` 也一樣。違反就不連線。
- 系統目錄包住 `$HOME` 或 harness home 時，那一項不給，server 可能起不來。
- 不看對話的權限，`danger-full-access` 也照套。
- 不是 Linux、找不到 spawner 或沒有 Landlock 時不連線，不會改成直接起。寫了 `failOnStartupError: true` 時整列不掛。
- Landlock ABI 不到 6 時照跑，擋得比較少。
