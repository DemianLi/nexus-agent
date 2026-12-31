# 行程模型查閱表

操作步驟見[管理行程模型](../operations/process-model.md)，運作方式見[行程模型怎麼運作](../internals/process-model.md)。

## 平台

沒給 `--process-model` 旗標時：

| 平台 | 怎麼跑 |
| --- | --- |
| Linux、Docker | 照 `process-model` 那一列，出貨是 `per-thread` 加組合模式。這一列寫壞時不會停下，改跑 `single`，啟動日誌有一則「設定驗不過」的警告 |
| macOS | 設定列是出貨的樣子時，起一個組合行程加一個宿主。只給開發用，對話之間沒有隔離，啟動時會印一行提醒。`composition` 關著或設定列寫壞就停下，結束碼 1 |
| Windows 和其他平台 | 停下，結束碼 1 |

- `--process-model single` 在每個平台都能用。
- `--process-model per-thread` 只有 Linux 能用，其他平台停下並寫出原因。帶了這個旗標而設定列寫壞時，也會停下，結束碼 1。
- 旗標蓋過設定列。停用 `process-model` 那一列等於 `single`。

## 行程

| 行程 | 執行檔 | 數量 | 做什麼 |
| --- | --- | --- | --- |
| 監督行程 | `nexus-supervisor` | 1 | 起其他行程、管生死、寫稽核 |
| 前台 | Node | 1 | 收網頁請求、登入、搜尋、指標 |
| 宿主 | `nexus-host` | 1 | 連 MCP server，所有對話共用 |
| 對話行程 | Node | 一條對話 1 個 | 跑對話 |
| 組合行程 | `nexus-composition` | 一條對話 1 個，組合模式才有 | 管插件、寫會話日誌、代發 MCP |

原生執行檔要放在同一個資料夾。從 tar.gz 安裝的在 `native/`。

## 行程模型的設定

`process-model`。啟動時讀一次，改了要重啟。patch 會整份取代 `config`，沒寫的欄位回到「沒寫時」那一欄。

| 欄位 | 出貨值 | 沒寫時 | 說明 |
| --- | --- | --- | --- |
| `mode` | `per-thread` | `single` | `single` 或 `per-thread` |
| `composition` | `true` | `false` | 組合模式。只有 `per-thread` 有作用，macOS 沒給旗標時也會看 |
| `supervisorBinary` | 沒寫 | 自動往上找 `native/nexus-supervisor` | 監督行程的絕對路徑。宿主和組合行程要在它旁邊 |
| `startTimeoutMs` | 沒寫 | 30000 | 對話行程啟動的時限，毫秒。0 是不限。只有 `per-thread` 有作用 |

在原始碼目錄，監督行程放 `harness/native/nexus-supervisor`。放在 repo 根或它的上一層會報錯。

macOS 和 CLI 找執行檔的順序：

| 執行檔 | 順序 |
| --- | --- |
| 組合行程 | `NEXUS_COMPOSITION_BIN`，再來是監督行程旁邊的 `nexus-composition` |
| 宿主 | `NEXUS_HOST_BIN`，再來是組合行程旁邊的 `nexus-host` |

執行檔的限制：

- 監督行程、宿主、組合行程和 Node 的執行檔不能帶 setuid 或 setgid，Node 行程不能帶 capability，否則拒絕啟動。用 root 跑時不檢查 capability。
- 不要對監督行程執行檔做 `setcap`。這一項檢查不到，不會擋，但監督行程被強制結束時會留下沒人管的行程。

## 名額

名額是同時活著的對話行程數。組合模式的一對算一個。預熱、啟動中、正在收和只看歷史的都算。

`thread-capacity` 這一列裡，`per-thread` 會用到的欄位：

| 欄位 | 範圍 | 沒寫時 | 說明 |
| --- | --- | --- | --- |
| `maxProcesses` | 1 到 4294967295 | 照記憶體算 | 名額 |
| `warmProcesses` | 0 到 4294967295 | 1 | 預先起好幾個行程，算進名額。0 是不預熱 |
| `idleEvictAfterMs` | 0 以上 | 7200000 | 閒置多久收掉，毫秒。0 是不收 |
| `readOnlyIdleEvictAfterMs` | 0 以上 | 300000 | 只看歷史、沒講話的閒置多久收掉，毫秒。0 是不照時間收 |

- 啟動時讀一次，改了要重啟。寫壞了，`per-thread` 會停下，結束碼 1。
- `maxThreads` 在 `per-thread` 沒有作用。
- 會話日誌不落盤時，`idleEvictAfterMs` 沒有作用，有內容的對話不會被收。
- 這一列的其他欄位見[容量與記憶體查閱表](capacity.md)。

照記憶體算的公式，單位 MiB，結果無條件捨去，最少 1：

```text
(上限 − 上限的一半 − 19 − 150) ÷ 209
```

19 是監督行程，150 是前台，209 是一個對話行程的峰值，一半留給主機上的其他程式。

| 記憶體上限 | 名額 |
| --- | --- |
| 讀不到 | 1 |
| 2 GiB | 4 |
| 4 GiB | 8 |
| 8 GiB | 18 |

- 上限取 cgroup v2 每一層的 `memory.max` 和主機總記憶體裡最小的。
- cgroup v1 的上限讀不到，會用整台主機的記憶體算。
- 這幾個數字是量單一 Node 對話行程得到的，還沒照出貨的組合模式重量。
- 只數行程，不看實際用量。長對話可能超過 209 MiB，名額沒滿記憶體就先用完。反過來，記憶體還很空，名額滿了一樣拒收。

啟動時印的那一行：

| 訊息 | 意思 |
| --- | --- |
| `容量 N 個對話行程（記憶體上限 M MiB）` | 照記憶體算的 |
| `讀不到記憶體上限，容量用 1` | 讀不到上限 |
| `容量 N 個對話行程（--capacity 給的，不照記憶體算）` | 寫了 `maxProcesses` |

## 時限

不能改的，除非另外註明。

| 項目 | 時間 |
| --- | --- |
| 對話行程沒有回報就當作卡死 | 15 秒 |
| 對話行程啟動 | 30 秒，可用 `startTimeoutMs` 改 |
| 同一條對話連續失敗後再起 | 第一次馬上，之後從 1 秒加倍，最長 30 秒。隔 60 秒以上沒失敗就重新算 |
| 預熱行程起不來後再補 | 從 1 秒加倍，最長 30 秒 |
| 前台重起 | 1 秒 |
| 宿主重起 | 從 1 秒加倍，最長 30 秒。活過 60 秒就重新算 |
| 宿主啟動 | 30 秒 |
| 第一次連 MCP server | 等 5 秒，超過的這條對話先不帶它的工具 |
| 斷線時呼叫 MCP 工具，等重連 | 同一句話 10 秒，可用 `reconnectWaitMs` 改 |
| 插件載入或收尾沒有任何進展 | 30 秒 |
| 單一插件載入、單一插件收尾 | 各 10 秒 |
| 組合行程斷線後，等目前這一輪跑完 | 120 秒 |
| 對話行程連組合行程 | 20 秒 |
| 關機時等前台停收請求 | 5 秒 |

## 整台的結束碼

| 結束碼 | 意思 |
| --- | --- |
| 1 | 啟動前就停下：平台不支援、找不到執行檔、`thread-capacity` 寫壞。macOS 上，或旗標明講 `per-thread` 時，`process-model` 寫壞也是。監督行程開不了 `run/` 或稽核檔。macOS 上組合行程或宿主起不來也是 |
| 2 | 監督行程不認得參數，通常是只換了其中一支執行檔 |
| 3 | 前台或宿主的協定版本不同，通常是只換了其中一支執行檔 |
| 4 | 宿主還沒準備好就連續失敗 5 次 |
| 5 | 宿主第一次啟動時 `host-plugins.json` 就壞了 |
| 6 | 第一個前台因為設定錯起不來，或前台準備好之前連續失敗 5 次 |
| 70 | macOS：組合行程死了 |

前台自己因為設定錯結束時是 78，只出現在稽核檔。

## 對話行程的死因

| `cause` | 意思 |
| --- | --- |
| `heap` | Node 的 heap 用完 |
| `memory` | 超過監督行程的記憶體上限。出貨沒有設上限 |
| `host-oom` | 主機或容器記憶體用完，被核心殺掉 |
| `stalled` | 卡死，或啟動太久 |
| `crash` | 其他不正常的結束 |
| `protocol` | 執行檔版本不同 |
| `evicted` | 閒置被收掉，正常 |
| `shutdown` | 整台關機，正常 |

對話行程自己結束的結束碼。這兩個的死因都寫 `crash`：

| 結束碼 | 意思 |
| --- | --- |
| 70 | 跟組合行程斷線 |
| 71 | 連不上組合行程 |

組合行程的結束碼 4 是綁定對話失敗。

客戶端收到什麼：

| 什麼時候 | 收到什麼 |
| --- | --- |
| 事件連線開著時行程死掉 | 最後一則 `process/down`，帶 `cause`，接著斷線。它沒有 `seq`，也不寫進會話日誌 |
| 開連線、讀取或下命令時行程沒起來 | 錯誤碼 `thread_process_down`，帶 `cause` |
| 正在關機 | 錯誤碼 `server_closing` |
| 名額滿了 | 錯誤碼 `thread_at_capacity` |

- `evicted` 和 `shutdown` 不送 `process/down`。
- 行程死掉時客戶端沒連著，之後不會補送。
- 自己寫的客戶端收到 `process/down` 或 `thread_process_down` 之後，不要自動重連，行程很可能再死一次。隨附的網頁目前仍會自動重連。

## 稽核檔

`$NEXUS_AGENT_HOME/supervisor-audit.jsonl`，一行一筆 JSON。權限 `0600`，不能是連結。只會往後加，`serve` 不讀、不截斷。

行程結束的紀錄用 `role` 分：

| `role` | 主要欄位 |
| --- | --- |
| `conversation`、`composition` | `thread`、`pid`、`cause`、`turns`、`rss_kb`、`max_silence_ms`、`pair`、`exit_code`、`signal` |
| `front` | `pid`、`exit_code`、`signal` |
| `host` | `pid`、`ready`、`exit_code`、`signal`、`error` |

組合模式的一對裡，因為另一半先結束而被收掉的那一個，`cause` 是 `peer`。

事件用 `event` 分：

| `event` | 意思 |
| --- | --- |
| `protocol` | 有連線違反宿主的協定，被斷線。監督行程起的行程會被隔離，只在剛隔離時寫一行，之後它再怎麼連都不再寫。下面這些不隔離，每次都寫一行，`role` 是 `unknown`：不是監督行程起的、已經結束的行程留下的連線，以及身分還沒寫到宿主就送壞框的行程 |
| `denied` | 行程叫了不准叫的宿主服務 |
| `backoff` | 一條對話連續失敗，暫時不起。`failures` 是連續第幾次，`wait_ms` 是等多久。每段等待只記一行，不是被擋的次數 |
| `sweep` | 宿主結束後，清掉它留下的行程 |
| `conversation-landlock` | 核心擋不住對話行程亂寫。`status` 是 `partial` 或 `none` |
| `conversation-oom-score-adj` | 調不了對話行程的記憶體優先順序 |

每一筆都有 `ts_ms`。欄位和值以後只會增加，讀它的程式遇到不認得的要略過。

## 對話行程能寫哪裡

`per-thread` 才有這個限制，由 Linux 的 Landlock 執行。只限制寫，不限制讀和網路。

| 位置 | 說明 |
| --- | --- |
| `$NEXUS_AGENT_HOME/thread-roots/` | 各對話的工作資料夾 |
| 會話日誌的資料夾 | 出廠是 `$NEXUS_AGENT_HOME/sessions/`，可用 `--session-log` 改 |
| 工具結果暫存 | 出廠是 `$NEXUS_AGENT_HOME/tool-results/`，可用 `tool-result-stash` 的 `root` 改 |
| `$NEXUS_AGENT_HOME/attachments/`、`$NEXUS_AGENT_HOME/cache/` | |
| `$NEXUS_AGENT_HOME/run/` | 只能建 socket，不能刪、改名或建別的檔 |
| 自己的暫存資料夾 | `run/t<序號>`，行程結束就刪掉。寫不進系統的 `/tmp` |
| `/dev/null` | |
| `--workspace` | 只有舊對話，也就是會話日誌沒記工作資料夾、或記的就是這個 `--workspace` 的 |

- 憑證、`.env`、稽核檔、`serve.lock`、`plugin-journal.jsonl` 和 `config-hash-key.json` 都寫不到，但**讀得到**。別條對話的日誌也讀得到。
- 對話之間在這一層沒有分開，寫得到別條對話的工作資料夾。行程裡的[檔案圍堵](../internals/sandbox.md#檔案圍堵)仍然分開。
- 核心沒有 Landlock，或版本在 6.12 以前時，對話行程照樣啟動，但沒有限制或只有部分限制。啟動日誌和稽核檔會寫。
- 可寫的資料夾在啟動後被刪掉，新的對話行程就起不來。
- `--workspace` 要在啟動 `serve` 之前就存在，之後才建的要重啟。
- `single` 和 CLI 沒有這一層。

`run/` 的完整路徑加 32 個字元要在 108 bytes 以內，超過就起不來，訊息是 `--run-dir 太長`。

## 記憶體不夠時先殺誰

`per-thread` 把對話行程和 stdio MCP server 的 `oom_score_adj` 調到 800，核心會先殺它們，不會先殺讓所有對話一起斷的行程。監督行程、宿主、前台和組合行程不調。

- 部署方自己設過 `oom_score_adj` 時，兩個值不相加。已經是 800 以上的照原值。
- 對話行程和 MCP server 起的子行程也是同一個值。
- 調不了時照樣啟動，日誌和稽核檔會寫。
- macOS 和 CLI 的 `--composition` 不調。

## MCP 的差別

| 項目 | `single` | `per-thread` |
| --- | --- | --- |
| 誰連 MCP server | `serve` 自己 | 宿主，所有對話共用 |
| 連不上時什麼時候報 | 印網址之前 | 印網址之後 |
| 第一次連線等多久 | 等到連上或失敗 | 最多 5 秒，之後在背景繼續連 |
| 開對話時沒連上 | 這條對話沒有它的工具，要開新對話 | 之後每次提問再連，連上就[補上](mcp-tools.md#開對話時沒連上) |
| 斷線時呼叫工具 | 直接失敗 | 先重連，同一句話最多等 10 秒，可用 `reconnectWaitMs` 改 |
| 放棄重連之後 | 工具不給模型看，要開新對話 | 工具還在，呼叫時會重連 |
| `failOnStartupError: true` 連不上 | 之後的新對話都沒有它，要重啟或改設定 | 每條新對話各試一次 |
| HTTP 回應大小 | 不設上限 | 一則最多 16 MiB，不能調 |
| 憑證 | 見[金鑰查閱表](credentials.md) | 組合模式只讀 `$NEXUS_AGENT_HOME/.credentials.yaml`，不讀環境變數和 `.env` |

- 超過 5 秒時，啟動報告寫 `still connecting after <ms>ms`。連上之後，新對話就有它的工具，開著的對話下一次提問時補上。
- stdio server 一次連線嘗試最久 30 秒。HTTP server 是 `connectTimeoutMs`，預設 30 秒。到了算失敗，照那一列的 `reconnect` 重試，用完就放棄。`reconnect.enabled` 是 `false` 的不重試。
- 寫了 `failOnStartupError: true` 的，第一次就失敗時不在背景重試，開新對話或管理者按重連才再試。
- 好幾台都連不上時一台一台等，時間會加起來。
- macOS 沒給旗標時起的 `serve`，憑證也只讀 `$NEXUS_AGENT_HOME/.credentials.yaml`。
- 組合模式改了 MCP 那一列的設定，要重啟 `serve` 才會連到新的。

宣告了 `sandbox` 的 stdio server 包不起沙箱時就連不上，日誌會寫原因：

| 訊息 | 意思 |
| --- | --- |
| `這台主機沒有沙箱，宣告了 sandbox 的 server 不連線` | 不是 Linux，或找不到沙箱的執行檔 |
| `找不到可執行的 …` | `command` 指的程式不存在，或不能執行 |
| `sandbox 的路徑不存在：…` | `sandbox` 列的路徑不存在 |
| `sandbox 不能開這個路徑：…` | `sandbox` 列的路徑是 `serve` 的資料夾、在它裡面，或在它上層。使用者的家目錄和它的上層也不行 |

回應超過 16 MiB 時：

- 只有那一次呼叫失敗，連線和其他對話不受影響。要拿大量資料，在 MCP server 那邊分頁或減少欄位。
- JSON 回應算整個內容。SSE 算一個事件，連前綴和換行都算。
- 模型收到 `response exceeded the size limit of 16 MiB — this call failed; the connection stays up`。SSE 斷線續傳的那一段超過時，收到的是 `response stream closed before its final response`。
- 結果轉成文字後才超過的，訊息是 `結果有 <N> 位元組，超過上限 16777216`。數字用指數寫法時，轉換後會變長。
- `tools/list` 的一頁超過時，那台 server 整台連不上。
- HTTP 狀態碼不是 2xx 的內容，上限是 64 KiB。

## 宿主的插件清單

`$NEXUS_AGENT_HOME/host-plugins.json`，權限 `0600`，因為裡面可能有代理的帳密和 MCP 網址裡的 token，不要外傳。每次啟動 `serve` 整份重寫，手改的不會留下。

| 欄位 | 說明 |
| --- | --- |
| `name` | 必填。出貨只有 `mcp` |
| `config` | 選填，由插件自己檢查 |
| `disabled` | 選填，`true` 或 `false` |

`mcp` 的 `config` 由 `serve` 填：

| 欄位 | 什麼時候有 |
| --- | --- |
| `roots` | 設了 `NODE_EXTRA_CA_CERTS`。宿主只信任這個檔裡的憑證，不讀系統的 |
| `proxy` | 解得出代理設定。帶 `--live` 時也看 `$NEXUS_AGENT_HOME/.env`。目前資料夾是別處時，那裡的 `.env` 設了代理，`serve` 就拒絕啟動 |
| `servers`、`credentials`、`stdioHost` | 組合模式 |

檔案有問題時：

| 情況 | 結果 |
| --- | --- |
| 檔案不存在 | 宿主照常啟動，沒有插件 |
| 讀不了、超過 1 MiB、不是 JSON、有不認得的欄位或插件名 | 宿主起不來。第一次啟動就這樣，整台停下，結束碼 5；之前成功過，就一直重試，對話照常 |
| 插件不收它的 `config` | 只有那一列沒掛。`mcp` 沒掛上時，`per-thread` 的 MCP 工具都連不上，對話行程不會改成自己連 |
| `NODE_EXTRA_CA_CERTS` 的檔讀不了或格式不對 | MCP 照常掛上，但 `https` 的 server 和要走 `https` 代理的 server 連不上 |

不支援 `intercept` 欄位，寫了算清單壞掉。

## 宿主服務的錯誤碼

給寫插件的人。插件呼叫宿主服務失敗時，多半丟 `HostCallError`，看它的 `code`。怎麼呼叫見[插件呼叫宿主服務](../internals/process-model.md#插件呼叫宿主服務)。

| `code` | 意思 | 能不能重試 |
| --- | --- | --- |
| `unknown_service`、`unknown_method` | 宿主沒有這個服務或方法 | 不能。名字對不上，或宿主沒掛提供它的插件 |
| `bad_payload` | 參數不合 | 不能，先改參數 |
| `busy` | 這條連線已經有 64 個呼叫在跑 | 等手上的結束再送 |
| `cancelled` | 呼叫端自己用 `signal` 取消 | 不用處理 |
| `too_large` | 結果或其中一塊超過 256 KiB | 不能，服務要改成分段 |
| `denied` | 這種行程不准叫這個服務 | 不能 |
| `service_error` | 服務自己失敗、不分段的方法送了分段、一次送出超過 1 MiB，或提供服務的插件中途卸載 | 看 `message` |
| `host_absent` | 這個行程沒有宿主，或連線已經關掉 | 不能 |
| `host_unavailable` | 等了 5 秒還沒連上宿主，呼叫沒有送出 | 能，隔一下再試 |
| `host_lost` | 送出之後斷線，不知道宿主做了沒有 | 重做也沒關係的才能重送，其他的先查狀態 |

參數送不過去時丟的是 `HostProtocolError`，也沒有送出：

- 整個呼叫超過 256 KiB。
- 含 NaN、無限大、不成對的代理字元，或不是純物件。
- 巢狀超過 32 層。

## CLI 的組合模式

`cli --composition` 跟出廠的 CLI 差在哪裡：

| 項目 | 出廠 | `--composition` |
| --- | --- | --- |
| 行程 | 一個 Node | Node 加組合行程和宿主 |
| 插件 | 都能掛 | 只有 `contract: 'v2'` 的能掛，其他的在標準錯誤寫沒有掛上 |
| MCP 第一次連線 | 沒有上限 | 最多 5 秒。`failOnStartupError: true` 的整列不掛 |
| MCP 的憑證 | 讀環境變數，帶 `--live` 時也讀 `.env` | 只讀 `$NEXUS_AGENT_HOME/.credentials.yaml` |
| 會話日誌 | Node 寫 | 組合行程寫，格式相同 |

| 結束碼 | 意思 |
| --- | --- |
| 1 | 組合行程或宿主起不來。每一步各等 30 秒 |
| 70 | 組合行程中途死掉。不等目前這一輪 |
| 71 | 連不上組合行程 |

- 宿主中途死掉時印 `[宿主] 結束了`，對話繼續，之後的 MCP 呼叫都失敗，不會重起。
- 每個平台都沒有核心層級的檔案限制。
- 被強制結束時，暫存資料夾會留下 `nxc-` 開頭的資料夾，可以刪掉。
- 啟動時間和出廠差不多，多用約 14 MiB 記憶體。這是一台 macOS 機器量的，不是保證。

## 已知限制

- **MCP server 吃光記憶體時，沒有任何一層會先擋。** 被核心殺掉的那台 server，正在跑的那次呼叫會失敗。
- **正在忙的對話有時會跟著 server 一起被殺。** 可能是 Linux 核心的錯，從標給 6.19 的 [`a72f73c4dd9b`](https://github.com/torvalds/linux/commit/a72f73c4dd9b209c53cf8b03b6e97fcefad4262c) 開始，[`ff056011e9f7`](https://github.com/torvalds/linux/commit/ff056011e9f7604683694c9c4a3daf102c785921) 修掉。這是從時間順序推論的，沒有用修好的核心對照過。你的發行版有沒有這個錯，要自己查。
- **server 還沒長得比對話大時，先被殺的可能是對話。** 核心殺的是當時最大的那一個。
- **server 用很多小行程一起吃記憶體時，先死的是對話。** 每個小行程都比對話行程小。那條對話之後可能以 `host-oom` 起不來。
- **對話跟組合行程斷線後、結束之前，仍然佔一個名額。** 這段時間送的話會收到 `server_closing`。
- **宿主可能每 30 秒重起一次，一直不停。** 整台不會因此停下，要看稽核檔才知道。
- **`single` 遇到 stdio 的 MCP server 主行程死了、它的子行程還握著 stdout 時，不會重連。** 呼叫逾時之後認得出來，但等不到舊的連線關掉，就不再連。原本的對話救不回來，開新對話會重新連，不用重啟 `serve`。`per-thread` 會[自己重連](mcp-tools.md#時限與重連)。
- **macOS 上 MCP server 可能留下來。** `serve` 或宿主被強制結束，或 server 自己換了行程組時，收不到它。
