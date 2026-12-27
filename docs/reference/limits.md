# 執行上限查閱表

操作步驟見[調整執行上限](../operations/limits.md)。子代理的設定見[子代理查閱表](subagents.md)。

## 清單上的列

| 列 | 欄位 | 出廠值 | 管什麼 | 改了何時生效 |
| --- | --- | --- | --- | --- |
| `recursion-limit` | `limit` | 100 | 一輪最多走幾步 | 新對話 |
| `turn-timeout` | `timeoutMs` | 1800000（30 分鐘） | 一輪最多跑多久。只有 `serve` 套用 | 重啟 |
| `agent-loop` | `maxParallelToolCalls` | 10 | 同一步最多同時跑幾個工具呼叫 | 新對話 |
| `goal-round-cap` | `limit` | 20 | 目標每次建立或恢復後，最多自己續行幾輪 | 重啟 |
| `background-subagents` | `maxActiveSubagents` | 8 | 每條主對話最多同時有幾個背景子代理 | 重啟 |
| `spill-policy` | `maxInlineTokens` | 12500 | 工具結果超過這麼多估算 token，全文改存檔 | 重啟 |
| `tool-result-stash` | `cleanupPeriodDays` | 30 | 存檔的工具結果保留幾天。`0` 是不清 | 重啟 |
| `tool-fs-search` | `grepMaxMatches` | 250 | `grep` 最多給模型幾筆命中 | 新對話 |
| `tool-fs-search` | `globMaxResults` | 100 | `glob` 與 `ls` 最多給模型幾筆 | 新對話 |
| `tool-fs-search` | `grepMaxLineBytes` | 2000 | `grep` 每一行最多幾個位元組 | 新對話 |
| `tool-fs` | `readLimit` | 2000 | 一次最多讀幾行 | 新對話 |
| `tool-fs` | `readMaxLineLength` | 2000 | 每一行最長多少 | 新對話 |
| `tool-fs` | `readMaxBytes` | 51200 | 一次最多讀幾個位元組 | 新對話 |
| `tool-fs` | `readStreamMinSize` | 10485760 | 檔案達到這麼多位元組，改用串流讀 | 新對話 |
| `attachment-images` | `imageCompressionConcurrency` | 2 | 每個行程同時轉幾張圖，1 到 8 | 重啟 |

- 數值都是正整數，`cleanupPeriodDays` 另外可以是 `0`。
- `timeoutMs` 最多 2147483647。
- `maxInlineTokens` 最小 256。
- `turn-timeout` 或 `goal-round-cap` 寫錯時，`serve` 與 CLI 都起不來，訊息會指出是哪一列。

### 把一列設成 `disabled: true`

| 列 | 結果 |
| --- | --- |
| `turn-timeout` | 一輪不限時間 |
| `goal-round-cap` | 只剩目標自己的上限 |
| `spill-policy` | 不外溢。`config` 裡沒寫 `maxInlineTokens`（例如 `config: {}`）也一樣。見[工具結果](#工具結果) |
| `tool-fs-search` | 三個搜尋上限都失效。結果超過 80,000 字元時截掉，原文不留 |
| `background-subagents` | 沒有背景子代理。`toolFilter` 也一起失效 |
| `recursion-limit`、`agent-loop`、`tool-fs`、`tool-result-stash`、`attachment-images` | 啟動失敗。這幾列不能關 |

## 步數

每一輪模型呼叫會佔幾步。上限是 100 時：

| 入口 | 每輪模型呼叫佔幾步 | 大約幾輪 |
| --- | --- | --- |
| CLI | 3 | 31 |
| `serve` | 4 | 23 |

每多掛一個在叫模型之前執行的插件，每輪就多佔一步。

上限的來源由先到後：程式直接傳的 `recursionLimit`、CLI 的 `--recursion-limit <n>`、清單的 `recursion-limit`、內建的 100。`serve` 沒有 `--recursion-limit`。評測的基準與普查自己傳 40。

### 撞到步數上限

| 在哪裡 | 看到什麼 |
| --- | --- |
| 網頁的狀態列 | 「這一輪失敗了：步數用完了，還沒整理出回答就停了下來。查詢結果可能不完整，不能當成結論；可以接著問，或把範圍縮小再試。」 |
| 會話日誌 | `turn/failed`，同一句話，失敗碼 `UNKNOWN` |
| 伺服器日誌 | `[輪次] thread …`，英文原文，含上限的步數 |
| 背景子代理給主對話的通知 | `Background subagent <id> ran out of steps before it finished.` 原文在伺服器日誌的 `[背景子代理] …` |
| CLI | 標準錯誤印英文原文。一次性模式的退出碼是 `2`，其他失敗是 `1`。REPL 只印一行，不退出 |

## 一輪的時間

| 項目 | 值 |
| --- | --- |
| 從哪裡起算 | 這一輪的 `turn/start` |
| 誰各自計時 | 主對話的每一輪、背景子代理的每一輪 |
| 前景子代理 | 算在主對話那一輪裡 |
| 等人核准 | 不算。核准之後是新的一輪，重新計時 |
| 排隊等模型名額 | 算 |
| 日誌的收尾 | `turn/end`，原因是 `{ kind: 'aborted', cause: { kind: 'hook', reason: 'turn-timeout' } }` |
| 人按停止的收尾 | 同一種 `turn/end`，`cause` 是 `{ kind: 'user' }` |
| 還沒開始的工具 | 不執行 |
| 正在跑的工具 | 等它結束。成功的結果換成 `ABORTED`。MCP 的呼叫會先送取消 |
| 正在叫的模型 | 馬上切斷，也不再重試 |
| 排在後面的話 | 停住，等使用者下一次送出 |
| 目標 | 仍是進行中，但不自己續行，要打 `/goal resume` |
| 背景子代理排著的工作 | 暫停到下一次有人對它說話 |
| 算不算失敗 | 不算。沒有 `turn/failed`，不進失敗計數 |
| 啟動時的那一行 | `一輪的時鐘：…`，寫毫秒數。關掉時寫「不限」 |
| 到點 5 秒後還沒收尾 | 伺服器日誌記一行 `warn`，帶還沒結束的工具名。主對話的開頭是 `[時鐘] thread …`，背景子代理的開頭是 `[背景子代理]`，帶它的編號 |

等會話日誌寫進磁碟，每次最多 120 秒，不能設定。

## 同時跑的工具

只有宣告可以重疊的工具會同時跑，其餘照模型給的順序一個一個跑，也會擋住後面的。`maxParallelToolCalls` 是 `1` 時全部一個一個跑。

| 工具 | 能不能重疊 |
| --- | --- |
| `read_file`、`task`、`subagent` | 可以 |
| `grep`、`glob`、`ls`、`write_file`、`edit_file`、`execute` | 不可以 |
| 插件的工具 | `metadata.concurrencySafe` 剛好是 `true` 才可以 |

不能重疊的工具要核准時，一次只問一個。幾個前景子代理同時跑時，可能同時有幾張核准卡。

## 目標

`goal` 那一列出廠停用。打開之後才有目標、`/goal` 與續行。

| 指令 | 作用 |
| --- | --- |
| `/goal` | 看目前的目標 |
| `/goal <目標>` | 建立目標 |
| `/goal edit <目標>` | 改敘述。續行輪數不重新算 |
| `/goal pause` | 暫停，並停掉正在跑的這一輪 |
| `/goal resume` | 恢復。`goal-round-cap` 從 0 重新算 |
| `/goal clear` | 清掉目標 |

控制詞要剛好是整句才算。`/goal status` 會建立一個叫「status」的目標。

### 續行

| 入口 | 預設 | 旗標 |
| --- | --- | --- |
| `serve` | 開 | `--no-goal-driver` 關掉。`--goal-driver` 也收，兩個一起給會報錯 |
| CLI | 關 | `--goal-driver` 打開 |

啟動時 `續行：…` 那一行寫這一次實際的狀態與上限。`goal` 沒有掛上時寫「沒有作用」。

### 續行的上限

| 上限 | 出廠值 | 誰設的 | 到了之後 |
| --- | --- | --- | --- |
| `goal-round-cap` | 20 | 部署的人 | 目標變成 `blocked`，代碼 `round-cap`。`/goal resume` 可以接著跑 |
| `max_goal_rounds` | 256 | 模型建立目標時填，也能用 `update_goal` 改 | 目標變成 `blocked`，代碼 `round-limit`。`/goal resume` 會被拒，要先請模型調高 |

- 先到的那一個生效。同時到的話，記 `round-limit`。
- CLI 的 `--max-goal-rounds <n>` 優先於 `goal-round-cap`，要配 `--goal-driver`，否則報錯。
- 模型在續行到第 `blockedAfterConsecutiveRounds` 輪（預設 3）之後，才能自己把目標標成 `blocked`。人說話的那一輪沒有這個限制。
- 續行提示裡的 `Round: N/M`，M 是 `max_goal_rounds`，N 是累計輪數。N 恢復後不歸零，M 不反映 `goal-round-cap`。

另外兩種 `blocked` 是 `queue-failed`（續行排不進佇列）與 `prompt-rejected`（對話已封存）。解除封存不會自動恢復目標。

### 停止與暫停

| | 停止按鈕 | `/goal pause` 或 `goal.pause` |
| --- | --- | --- |
| 正在跑的這一輪 | 中止 | 中止，不管是續行還是人說的那一輪 |
| 停在核准 | 收回問題 | 收回問題 |
| 目標的狀態 | 仍是進行中，不自己續行 | 暫停 |
| 排在後面的話 | 停住，下一次送出才繼續 | 同左 |
| 兩輪續行之間 | 有效，不會再排下一輪 | 有效 |
| 恢復 | `/goal resume`，會自己接著跑 | 同左 |

- 模型自己用 `update_goal` 暫停時，那一輪會照常跑完。
- `--no-goal-driver` 時也能暫停。
- 叫模型撞到輸出上限、出錯或日誌寫不進磁碟時，也會停止續行，要打 `/goal resume`。
- 在佇列上刪掉或改掉一件續行，等於暫停目標。
- 有背景子代理在跑時，續行會等它們停下來。

一輪正在跑時，只收宣告了 `runWhileBusy` 的命令，要跟宣告的字完全相同。`/goal` 只宣告 `pause`，`/goal PAUSE` 不收。這種命令不能插話。`slash.list` 會列出這一格。

### `goal.pause` 的錯誤碼

參數是目標的 `goalId` 與看到的 `revision`。

| 錯誤碼 | 意思 |
| --- | --- |
| `goal_stale` | `revision` 過期，`current` 是目前的目標 |
| `goal_not_active` | 目標不是進行中，`phase` 是目前的狀態 |
| `goal_not_found` | 沒有目標 |
| `not_supported` | 沒有掛目標功能 |
| `invalid_argument` | 少了參數 |

## 工具結果

| 工具 | 超過上限時 |
| --- | --- |
| 一般工具，超過 `maxInlineTokens` | 模型收到頭尾預覽與 `Full formatted result stored at: …`，全文用 `read_file` 讀 |
| 一般工具，超過 80,000 字元，而且沒有外溢 | 換成預覽。這一條不能關 |
| `read_file`、`history_read`、`history_search` | 不外溢，各自有分頁或筆數上限 |
| `grep` 的 `content` 輸出、`glob`、`ls` | 模型收到前段與 `Full grep result stored at: …` 這類的一句，全文用 `read_file` 讀 |
| `grep` 的 `count`、`files_with_matches` | 照原樣 |

- 錯誤結果與含有非文字內容的結果不外溢。
- 80,000 字元那一條不管 `ls`、`read_file`、`write_file`、`edit_file`、`delete`、`glob` 與 `grep`。
- 沒有會話日誌或存檔目錄寫不進去時，一般工具的結果不外溢。搜尋結果只留前段，並註明沒有存到。
- 外溢之後，會話日誌只記預覽。全文過了 `cleanupPeriodDays` 就讀不到。

`tool-result-stash` 的 `root` 可以改存檔位置，要寫絕對路徑或 `~` 開頭。出廠位置是 `$NEXUS_AGENT_HOME/tool-results/`。

## 檔案工具

| `tool-fs` 的欄位 | 出廠值 | 設成 `false` |
| --- | --- | --- |
| `write` | `true` | 模型看不到 `write_file` 與 `delete` |
| `edit` | `true` | 模型看不到 `edit_file` |
| `read` | `true` | 啟動失敗 |

這一列決定模型看得到哪些工具。能不能寫另由沙箱模式決定，見[檔案圍堵](../operations.md#檔案圍堵)。

`read_file` 在每行前面加行號與一個 tab。工具描述叫模型不要把它們抄進檔案，但寫入時不檢查。要逐字複製重要內容時，請自己核對結果。

### `glob` 與 `grep`

| | `glob` | `grep` |
| --- | --- | --- |
| 樣式 | 檔名樣式。沒有 `/` 時比對任何深度的檔名，有 `/` 時從工作區根算 | ripgrep 正規式。`glob` 參數是一個檔案過濾 |
| 隱藏檔與 `.gitignore` 忽略的檔 | 會列 | 不搜 |
| 順序 | 修改時間，舊的在前 | ripgrep 的順序 |

- `glob` 不列 `.git`、`.svn`、`.hg`、`.bzr`、`.jj`、`.sl` 底下的檔，也不跟著符號連結走。
- `grep` 的檔案過濾不收空字串、`!` 開頭的否定，也不收逗號清單。大括號裡可以有逗號。
- 超過 `grepMaxLineBytes` 的行會切斷，後面加 ` (line truncated)`。
- 兩個工具都用產品內附的 ripgrep，不看主機的 `PATH`，也不讀 `~/.ripgreprc` 與 `RIPGREP_CONFIG_PATH`。

| 錯誤碼 | 意思 |
| --- | --- |
| `SEARCH_INVALID_PATTERN` | 樣式不合法 |
| `SEARCH_FAILED` | 內附的 ripgrep 不能用、沙箱起不來，或搜尋的起點讀不到 |
| `SEARCH_ABORTED` | 超過 30 秒，或被取消。30 秒不能設定 |
| `SEARCH_RAW_OUTPUT_OVERFLOW` | 輸出超過 20,000,000 位元組。這個值不能設定 |

工作區裡有 serve 沒權限讀的檔時，其餘照樣搜完，結果最後加一句 `(2 paths were unreadable (permission denied) and skipped; results cover only the readable files)`。它只寫數量，不列路徑。檔名含換行時，數字會比實際多。附件目錄例外，那裡有讀不到的檔時整次失敗，原因只寫進伺服器日誌。

## 附件與圖片

| 項目 | 上限 |
| --- | --- |
| 上傳的檔案 | 沒有單檔上限，也沒有總量上限，要自己看磁碟空間 |
| 上傳以外的請求本文 | 300 MiB，超過回 `413` 並斷線 |
| 附件的檔名 | 255 位元組 |
| 一張圖 | 20 MiB、6400 萬像素、單邊 8192 像素 |
| 一句話的圖 | 20 張，合計 200 MiB |
| 圖片格式 | PNG、JPEG、GIF、WebP。宣告的類型要跟內容相同，base64 要是標準寫法 |
| 存下來的圖 | 2048×2048 個像素以內，目標 4 MiB 以內 |
| 送給模型的圖 | 2048×2048 個像素以內，目標每張 1 MiB 以內 |
| 一次請求的圖 | 型錄的 `imageBudget`，有 `maxImages`（張數）與 `maxBytes`（base64 總長度）。沒寫就不檢查 |

- 出廠型錄只有 `meta/llama-3.2-90b-vision-instruct` 收圖，一次請求最多 1 張。
- 出廠預設的 live 模型只收文字。送圖給它會回 `model_does_not_support_images`。
- 型錄沒有宣告 `input` 的模型，上傳與送出都照收圖。
- 對話中途換成型錄宣告只收文字的模型時，歷史裡的舊圖換成佔位字再送。
- 啟動輸出的 `圖片轉碼併發：N 張（超過的排隊）` 寫這一次的 `imageCompressionConcurrency`。
- 圖超過 `imageBudget` 時，最舊的先省略，模型會看到 `[image omitted to fit request image limits; …]`。
- `imageCompressionConcurrency` 是每個行程各一份。`per-thread` 時每條對話各有自己的名額，整台主機沒有總上限。
- 轉一張圖最多可能用到約 600 MiB 記憶體。這是 8192×8192、16-bit 帶透明度的 PNG 的實測值，一般 8-bit 照片約 280 MiB。
