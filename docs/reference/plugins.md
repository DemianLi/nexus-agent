# 插件清單查閱表

清單上的每一列是一個插件或一組設定。怎麼停用、啟用、改設定，見[管理插件清單](../operations/plugins.md)。patch 檔、變更紀錄和指令的格式見[插件清單的檔案與指令](plugin-files.md)。

## 每一列

標「serve」的只有 serve 載，CLI 沒有。其餘 serve 和 CLI 共用。

| `id` | 做什麼 | 出廠 | 關閉 | 改了生效 | 設定寫錯 |
| --- | --- | --- | --- | --- | --- |
| `echo` | 接線檢查用的工具，原樣回一句話 | 關 | 可以 | 新對話 | 這一列不掛 |
| `agent-instructions` | 把工作區的 `AGENTS.md` 送給每個 agent | 開 | 可以 | 新對話 | 這一列不掛 |
| `skill-invocation` | 使用者打 `/名字` 時，把那份技能說明送給模型 | 開 | 可以 | 新對話 | 這一列不掛 |
| `time-context` | 告訴模型現在幾點，見[時間讀數](time-context.md) | 開 | 可以 | 新對話 | 這一列不掛 |
| `skills` | 把工作區的技能列進提示詞 | 開 | 可以 | 新對話 | 這一列不掛 |
| `plan-mode` | 計劃模式和 `/plan` | 開 | 可以 | 新對話 | 這一列不掛 |
| `goal` | 長期目標和 `/goal` | 關 | 可以 | 新對話 | 這一列不掛 |
| `todo` | 模型自己的待辦清單 | 開 | 可以 | 新對話 | 這一列不掛 |
| `feedback` | 評分和 `/feedback` | 開 | 可以 | 新對話 | 這一列不掛 |
| `present` | 模型指名這一輪交付哪些檔 | 開 | 可以 | 新對話 | 這一列不掛 |
| `diagram` | 模型給資料，程式畫成 SVG | 開 | 可以 | 新對話 | — |
| `ask-user` | 模型停下來問使用者 | 開 | 可以 | 新對話 | — |
| `submit-record` | 經人核准後，把一筆資料寫成 CSV 的一列 | 關 | 可以 | 新對話 | — |
| `trajectory` | 觀測分頁的逐輪軌跡 | 開 | 可以 | 新對話 | — |
| `token-meter` | 觀測分頁的逐輪用量 | 開 | 可以 | 新對話 | — |
| `system-prompt` | 系統提示詞和 persona，見[系統提示詞](system-prompt.md) | 開 | 可以 | 新對話 | 起不來 |
| `repeat-reminder` | 模型一直用同樣參數叫同一個工具時提醒它 | 開 | 可以 | 新對話 | 這一列不掛 |
| `tool-result-pruner` | 做摘要之前，先剪掉過長工具結果的中段 | 開 | 可以 | 新對話 | 這一列不掛 |
| `summarization` | 對話太長時，把舊訊息摘要成一則 | 開 | 可以 | 新對話 | 這一列不掛 |
| `observation-policy` | 模型沒讀過的檔不准改 | 開 | 可以 | 新對話 | — |
| `model-usage` | 把每次模型呼叫的 token 用量記進會話日誌 | 開 | 可以 | 新對話 | — |
| `session-checkpoint-policy` | 呼叫模型和動用工具之前，先把會話日誌寫到磁碟 | 開 | 可以 | 新對話 | — |
| `approval-gate` | 核准閘門 | 開 | 關不掉 | 新對話 | — |
| `session-persistence` | 把會話日誌寫到磁碟 | 開 | 可以 | 重啟 | 不落盤 |
| `thread-title` | 對話標題的長度上限 | 開 | 關不掉 | 重啟 | 當作沒寫 |
| `thread-title-llm` | 帶 `--live` 時由模型產生標題，見[模型連線](live-model.md#標題) | 開 | 可以 | 重啟 | 不產生標題 |
| `turn-label-llm` | 帶 `--live` 時替每一題貼主題和「答了沒」，見[每輪標籤](turn-labels.md) | 關 | 可以 | 重啟 | 不貼標籤 |
| `thread-search` | 側欄按內容搜尋以前的對話。出廠 `openAt: never`，沒在搜，見[下面](#thread-search) | 開 | 可以 | 重啟 | 搜尋一律失敗 |
| `turn-stats` | 統計的日期照哪個時區切，見[下面](#turn-stats) | 開 | 關不掉 | 重啟 | 起不來 |
| `session-reference` | 用 `@` 引用別的對話時的上限 | 開 | 關不掉 | 重啟 | 起不來 |
| `thread-capacity` | 對話數、閒置時間和會話日誌的上限，見[容量與記憶體](capacity.md) | 開 | 關不掉 | 重啟 | `per-thread` 起不來；macOS 原生回到出廠值 |
| `memory-gauge` | 把記憶體用量寫進伺服器日誌，見[容量與記憶體](capacity.md#記憶體讀數與警告) | 開 | 可以 | 重啟 | 當作沒寫 |
| `ops-endpoints` | 探針和指標端點，見[監看查閱表](monitoring.md#端點) | 開 | 可以 | 重啟 | 當作沒寫 |
| `embed-login` | 嵌入方換票登入，見[嵌入換票查閱表](embed-login.md) | 開 | 可以 | 重啟 | 當作沒寫 |
| `browser-session` | 沒有作用。登入時效看 `account-session` | 開 | 關不掉 | 重啟 | 起不來 |
| `account-policy` | 密碼、鎖定和閒置停用的規則，見[帳號查閱表](accounts.md#設定) | 開 | 關不掉 | 重啟 | 起不來 |
| `account-session` | 登入時效和登入次數上限，見[帳號查閱表](accounts.md#設定) | 開 | 關不掉 | 重啟 | 起不來 |
| `deliverable-files` | 網頁看交付檔時的大小上限 | 開 | 關不掉 | 重啟 | 當作沒寫 |
| `tool-text` | 送到網頁的工具資料和摘要的大小上限 | 開 | 關不掉 | 重啟 | 當作沒寫 |
| `projection-flush` | 一輪跑到一半時，多久更新一次用量、軌跡這類畫面 | 開 | 關不掉 | 重啟 | 當作沒寫 |
| `downlink` | 伺服器推送事件的心跳、排隊上限和壓縮 | 開 | 關不掉 | 重啟 | 當作沒寫 |
| `tool-result-stash` | 過大的工具結果暫存在哪裡、留多久 | 開 | 關不掉 | 重啟 | 當作沒寫 |
| `spill-policy` | 工具結果超過多少 token 就改存成檔案，只給模型看頭尾 | 開 | 可以 | 重啟 | 當作沒寫 |
| `tool-fs-search` | 搜尋檔案工具的結果上限 | 開 | 可以 | 新對話 | 這一列不掛 |
| `tool-fs` | 檔案工具的開關和讀檔上限 | 開 | 關不掉 | 新對話 | 當作沒寫 |
| `background-subagents` | 背景子代理，見[子代理查閱表](subagents.md) | 開 | 可以 | 重啟 | 起不來 |
| `subagent-model-selection` | 准不准模型替子代理挑模型，見[`subagent-model-selection`](subagents.md#subagent-model-selection) | 開 | 可以 | 重啟 | 當作沒寫 |
| `live-model` | 帶 `--live` 時的端點、金鑰名字和模型，見[模型連線](live-model.md) | 開 | 可以 | 重啟 | 帶 `--live` 起不來 |
| `agent-default-model` | 沒帶 `--live` 時用哪個假模型 | 開 | 關不掉 | 新對話 | 當作沒寫 |
| `cli-script` | 假模型照著念的腳本 | 開 | 可以 | 新對話 | 這一列不掛 |
| `recursion-limit` | 一輪最多跑幾步，見[執行上限查閱表](limits.md) | 開 | 關不掉 | 新對話 | 當作沒寫 |
| `turn-timeout` | 一輪最多跑多久，見[一輪的時間](limits.md#一輪的時間) | 開 | 可以 | 重啟 | 起不來 |
| `goal-round-cap` | 長期目標自動續行的輪數上限 | 開 | 可以 | 重啟 | 起不來 |
| `thread-deletion-store` | 刪掉的對話放哪裡、多久內能還原，見[改存放區的位置或期限](../operations/session-log.md#改存放區的位置或期限) | 開 | 可以 | 重啟 | 當作沒寫 |
| `agent-loop` | 同時執行的工具呼叫上限 | 開 | 關不掉 | 新對話 | 當作沒寫 |
| `sandbox-policy` | 把檔案限制告訴模型，並處理放寬的請求，見[升級](permissions.md#升級request_sandbox_escalation) | 開 | 沒有 `--workspace` 才能關 | 新對話 | — |
| `permission-presets` | `/permission` 的權限組合，見[設定](permissions.md#設定permission-presets) | 開 | 沒有 `--workspace` 才能關 | 新對話 | 起不來 |
| `workspace-changes`（serve） | 記下每一輪改了工作區哪些檔 | 開 | 可以 | 新對話 | 這一列不掛 |
| `logger-console`（serve） | 伺服器日誌的等級和格式，見[監看查閱表](monitoring.md#日誌的設定) | 開 | 關不掉 | 重啟 | 當作沒寫 |
| `attachment-images`（serve） | 同時轉換幾張附件圖片 | 開 | 關不掉 | 重啟 | 當作沒寫 |
| `host-tools`（serve） | 嵌入時，宿主頁提供的工具 | 開 | 可以 | 重啟 | 當作沒寫 |
| `process-model`（serve） | 對話跑在同一個行程，還是一條一個行程，見[行程模型查閱表](process-model.md) | 開 | 停用時 `serve` 起不來 | 重啟 | `serve` 起不來 |

- **關閉**：「關不掉」的列寫了 `disabled: true`，serve 會起不來。關掉這種列不會關掉功能，只會讓值回到「沒寫時」那一欄，所以直接擋下。
- **改了生效**：「新對話」是下一條新對話就用新設定。「重啟」是要重啟 serve。`per-thread` 時，之後才起來的對話行程會先用到新值，已經起來的不會。改了「重啟」的列，下一次開新對話時伺服器日誌記一行 `[清單] 「…」改了，已儲存，待重啟：…`。
- **設定寫錯**：「當作沒寫」和「這一列不掛」都只在啟動時印警告，其他功能照常。
- 帶 `--workspace` 時，`sandbox-policy` 或 `permission-presets` 沒掛上，新對話一律開不起來。
- 自己用 `insert` 加的列可以關。設定改了，新對話就生效；寫錯只有那一列不掛。例外是組合模式下的 MCP 列，改設定、新增，或啟用啟動時停用的列要重啟 serve，見[對照快照](plugin-files.md#對照快照)。
- 停用的列不檢查設定。
- `tool-fs` 寫錯時會回到全開。原本關掉寫檔的，寫錯一個字就會放回來，改完要看啟動警告。

## 改設定的規則

- 改一列的 `config` 是整份換掉，不是合併。沒寫的欄位用「沒寫時」那一欄的值，不是出廠值。
- 這幾格的出廠值跟「沒寫時」不同，改同一列時要一起寫：`session-reference` 的 `referenceContextFraction`、`thread-search` 的 `openAt`、`spill-policy` 的 `maxInlineTokens`、`background-subagents` 的 `backgroundMode`、`process-model` 的 `mode` 和 `composition`、`system-prompt` 的 `core` 和 `includeHarnessIdentity`、`live-model` 的 `models`。
- 多寫一個不認得的欄位，算設定寫錯。
- 程式直接傳的參數優先於清單，例如 CLI 的 `--recursion-limit`。

## 每一列的設定

這幾列的欄位在自己的頁面：[`system-prompt`](system-prompt.md#設定)、[`live-model`](live-model.md#設定)、[`thread-title-llm`](live-model.md#標題)、[`turn-label-llm`](turn-labels.md#設定)、[`thread-capacity`](capacity.md#設定)、[`memory-gauge`](capacity.md#記憶體讀數與警告)、[`time-context`](time-context.md#設定)。

這幾列沒有設定：`diagram`、`ask-user`、`submit-record`、`trajectory`、`token-meter`、`observation-policy`、`model-usage`、`session-checkpoint-policy`、`approval-gate`、`sandbox-policy`。其中 `approval-gate` 和 `session-checkpoint-policy` 寫了 `config` 只會警告，其餘的寫了就算設定寫錯。

關掉下面這幾列之前，先知道代價：

| 關掉 | 會怎樣 |
| --- | --- |
| `system-prompt` | 模型拿不到核心規則、persona 和組織規則 |
| `observation-policy` | 模型可以改沒讀過的檔。只適合只寫新檔的批次工作 |
| `model-usage` | 會話日誌沒有逐次用量，成本分頁的「目前大小」那一列也不見 |
| `session-checkpoint-policy` | 行程被強制結束時，可能丟掉一整輪的紀錄 |

### `echo`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `prefix` | `回聲` | `回聲` | 字串 | 回話前面加的字 |

### `agent-instructions`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `maxBytes` | 65,536 | 65,536 | 大於 0 | 指令內容最多幾個位元組 |
| `contextFraction` | 0.1 | 0.1 | 大於 0，最多 1 | 指令內容最多佔模型窗口的比例。跟 `maxBytes` 取小的 |
| `maxSourceBytes` | 1,048,576 | 1,048,576 | 整數，至少 1 | 單一檔案超過這個大小就不讀 |

### `skill-invocation`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `maxBytes` | 65,536 | 65,536 | 大於 0 | 技能說明最多幾個位元組 |
| `contextFraction` | 0.1 | 0.1 | 大於 0，最多 1 | 技能說明最多佔模型窗口的比例。跟 `maxBytes` 取小的 |

### `skills`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `sources` | `[/skills/]` | `[/skills/]` | 清單 | 技能放在哪些目錄。同名時，後面的目錄蓋過前面的 |

### `plan-mode`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `guidance` | `You are in plan mode. Explore and design; change nothing. When the plan is complete, submit it with exit_plan_mode and wait for approval.` | 必填 | 字串 | 計劃模式中給模型的指示。不能是空的 |
| `startActive` | `false` | `false` | `true`、`false` | 新對話一開始就在計劃模式 |

### `goal`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `defaultMaxGoalRounds` | 256 | 256 | 正整數 | 建立目標時沒說輪數，就用這個上限 |
| `blockedAfterConsecutiveRounds` | 3 | 3 | 正整數 | 連續幾輪沒進展，模型才能回報卡住 |

輪數另外受 [`goal-round-cap`](#goal-round-cap) 限制。

### `todo`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `allowParallelInProgress` | `true` | 必填 | `true`、`false` | 准不准同時有幾項在進行中 |

### `feedback`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `maxNoteBytes` | 8,192 | 必填 | 整數，至少 1 | 一則回饋最多幾個位元組 |

### `present`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `maxFiles` | 8 | 8 | 整數，至少 1 | 一次最多交付幾個檔 |

### `repeat-reminder`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `thresholds` | `[3, 5, 8]` | `[3, 5, 8]` | 整數清單 | 連續重複幾次時提醒。每個值至少 2，不能重複 |
| `include` | `[]` | `[]` | 清單 | 只看這些工具，可用 `*`。空的是全部都看 |
| `exclude` | `[]` | `[]` | 清單 | 不看這些工具 |
| `argumentsPreviewChars` | 500 | 500 | 整數，至少 1 | 提醒裡最多引用幾個字的參數 |

### `tool-result-pruner`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `thresholdChars` | 8,192 | 8,192 | 數字 | 超過幾個字才剪 |
| `headChars` | 4,096 | 4,096 | 數字 | 開頭留幾個字 |
| `tailChars` | 1,024 | 1,024 | 數字 | 結尾留幾個字。頭尾加上標記不能超過 `thresholdChars` |

`summarization` 關掉時，這一列沒有作用，但設定照樣檢查。

### `summarization`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `trigger` | `[{type: tokens, value: 100000}, {type: messages, value: 60}]` | `[{type: tokens, value: 100000}, {type: messages, value: 60}]` | 清單 | 幾道門檻，到了任何一道就摘要。模型窗口較小時，`tokens` 那一道會自動降到窗口裝得下的數 |
| `retainRatio` | 0.16 | 0.16（`retainTokens` 也沒寫時） | 數字 | 摘要後原文保留多少，用窗口的比例算。跟 `retainTokens` 只能寫一個 |
| `retainTokens` | — | — | 數字 | 同上，直接寫 token 數 |
| `truncateArgs` | `{trigger: {type: messages, value: 20}, keep: {type: messages, value: 20}}` | `{trigger: {type: messages, value: 20}, keep: {type: messages, value: 20}}` | 表 | 截短舊的工具參數。寫了就要把 `trigger` 和 `keep` 都寫出來 |
| `historyPathPrefix` | `/conversation_history` | `/conversation_history` | 字串 | 被換掉的原文存在哪個目錄 |
| `compactionRetries` | 1 | 1 | 0、1 | 摘要後還是太長時，再試幾次。只收 0 或 1 |

- 關掉這一列，也不會先剪工具結果，網頁上的用量表整個不畫。模型回報對話太長時，沒有補救。
- 換到窗口更小的模型前，先確認 `trigger` 塞得進它的窗口。

### `session-persistence`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `windowMs` | 10 | 10 | 整數，0 到 2,147,483,647 | 每隔幾毫秒寫一次磁碟。0 是每一筆都立刻寫。組合模式下不生效 |

關掉這一列，對話只留在記憶體，重啟就沒了。

`session-persistence` 這個插件名只給 `@nexus/core/session-persistence` 用。別的模組叫這個名字，那一列不會掛，serve 起得來時會印警告。直接用檔案路徑指到這個模組也一樣。

### `thread-title`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `maxWords` | 5 | 5 | 整數，至少 1 | 從第一句話截出來的標題最多幾個詞 |
| `maxBytes` | 40 | 40 | 整數，至少 1 | 從第一句話截出來的標題最多幾個位元組 |
| `maxTitleBytes` | 80 | 80 | 整數，至少 1 | 任何標題最多幾個位元組。不能小於 `maxBytes` |

### `thread-search`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `openAt` | `never` | `startup` | `startup`、`first-search`、`never` | `never` 不開；`first-search` 第一次搜尋才建索引；`startup` 啟動時就建 |

- 要 Node 22.13 以上。Node 太舊時，`startup` 會讓 `serve` 起不來；`first-search` 只有搜尋失敗。
- 索引放在記憶體，serve 重啟後第一次搜尋會重建。1,000 條對話、日誌共 343 MB 時，約多用 350 MB 記憶體。
- 搜得到使用者的話、模型的回覆、工具名字和參數、摘要。搜不到推理、工具結果、標題和已經被摘要換掉的訊息。
- 英文不分大小寫，連續空白算一個。
- `never` 時沒有對話可搜會回空的結果；關掉整列則一律失敗。兩種情況網頁都改成只比標題。
- 對話不落盤時一律搜不到。

### `turn-stats`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `timeZone` | `Asia/Taipei` | `Asia/Taipei` | IANA 時區名稱，或 `UTC` | 一天從哪裡切。整台 serve 同一個 |

- 統計的日期和 [`nexus-label-backfill`](turn-labels.md#nexus-label-backfill) 只寫日期的 `--from`、`--to` 都照它。
- 改了不用重建統計表，存的是時刻。

### `session-reference`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `maxReferences` | 3 | 3 | 整數，1 到 3 | 一則訊息最多引用幾條 |
| `candidateLimit` | 50 | 50 | 整數，至少 1 | 打 `@` 時最多列幾筆 |
| `maxReferenceBytes` | — | — | 整數，至少 1 | 每條來源最多留幾個位元組。寫了就不看 `referenceContextFraction` |
| `referenceContextFraction` | 0.1 | 0.2 | 0 到 1 | 每條來源最多佔模型窗口的比例。至少留 65,536 位元組 |

- 每條來源的上限是 `max(65536, 窗口 × 4 × referenceContextFraction)` 位元組。窗口看下一次請求要用的模型。沒帶 `--live` 時是 65,536。
- 超過上限的來源會截短，訊息裡會註明。
- 一則訊息引用太多條時，送出就失敗，錯誤碼是 `invalid_argument`。
- 不要把比例調回 0.2 以上：三條很長的中文對話會逼近摘要門檻。

### `ops-endpoints`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `probes.enabled` | `true` | `true` | `true`、`false` | 開不開 `/livez` 和 `/readyz` |
| `probes.drainMs` | 500 | 500 | 整數，0 到 2,000 | 停機時，先回報「沒準備好」幾毫秒再收線 |
| `metrics.enabled` | `false` | `false` | `true`、`false` | 開不開 `/metrics` |
| `metrics.tokenFile` | — | — | 字串 | 指標 token 放在哪個檔，要是絕對路徑 |

### `embed-login`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `embedders` | `[]` | `[]` | 清單 | 有哪些嵌入方。每一項有 `id`，可加 `credentialFile` |
| `ticketTtlSeconds` | 60 | 60 | 整數，10 到 300 | 登入票幾秒後作廢 |
| `cookieMaxAgeSeconds` | 900 | 900 | 整數，60 到 86,400 | 嵌入登入幾秒後失效 |

### `browser-session`

這一列留著只為了檢查格式。

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `maxAgeDays` | 30 | 30 | 整數，至少 1 | 沒有作用，但仍要是正整數 |

### `account-policy`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `minPasswordLength` | 12 | 12 | 整數，至少 1 | 密碼最短長度 |
| `passwordHistoryDepth` | 3 | 3 | 整數，至少 1 | 新密碼不能跟最近幾次相同 |
| `passwordMaxAgeDays` | `null` | `null` | 整數，至少 1、`null` | 密碼幾天要換一次。`null` 是不強制 |
| `lockoutThreshold` | 5 | 5 | 整數，至少 1 | 連續輸錯幾次就鎖定 |
| `lockoutMinutes` | 15 | 15 | 整數，至少 1 | 鎖幾分鐘 |
| `resetTokenTtlHours` | 24 | 24 | 整數，至少 1 | 重設符記幾小時後過期 |
| `idleDisableDays` | 90 | 90 | 整數，至少 1 | 幾天沒登入就不能登入 |
| `scryptCost` | 16,384 | 16,384 | 整數，至少 1,024 | 密碼雜湊的成本，要是 2 的次方 |

### `account-session`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `idleTimeoutMinutes` | 30 | 30 | 整數，至少 1 | 閒置幾分鐘後登入失效 |
| `maxSessionHours` | 12 | 12 | 整數，至少 1 | 登入滿幾小時後失效 |
| `loginAttemptsPerWindow` | 60 | 60 | 整數，至少 1 | 全站在一個時間窗內最多幾次登入嘗試 |
| `loginWindowSeconds` | 60 | 60 | 整數，至少 1 | 時間窗幾秒 |

### `deliverable-files`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `maxBytes` | 2,097,152 | 2,097,152 | 整數，至少 1 | 一頁最多幾個位元組，也是一次讀取的上限 |
| `maxFileBytes` | 33,554,432 | 33,554,432 | 整數，至少 1 | 讀整個檔時，檔案最大幾個位元組 |
| `maxLines` | 5,000 | 5,000 | 整數，至少 1 | 一頁最多幾行，也是沒指定行數時的頁長 |

### `tool-text`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `maxBytes` | 50,000 | 50,000 | 整數，至少 128 | 搜尋、改檔的資料和摘要的上限。讀檔的資料是這個數的兩倍 |

- 工具結果的文字不受這一格限制，由 [`spill-policy`](#spill-policy) 和讀檔的上限管。
- 網頁一頁歷史的上限是 8,000,000 位元組，照出廠值算的。改了這一格，要自己重算一頁裝不裝得下，程式不會提醒。

### `projection-flush`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `flushMs` | 100 | 100 | 整數，至少 1 | 合併幾毫秒內的更新。一輪結束時一定會送出最後的值 |

### `downlink`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `heartbeatIntervalMs` | 2,000 | 2,000 | 整數，1 到 2,147,483,647 | 心跳間隔。連兩次送不出去就斷線重連 |
| `maxQueuedBytes` | 2,097,152 | 2,097,152 | 整數，至少 1 | 一條連線排隊超過這麼多位元組就斷線重連 |
| `webSocketCompression` | `false` | `false` | `true`、`false` | 要不要壓縮，見[壓縮下行 WebSocket](http.md#壓縮下行-websocket) |

### `tool-result-stash`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `root` | — | — | 字串 | 暫存目錄，要是絕對路徑或 `~` 開頭。沒寫是 `$NEXUS_AGENT_HOME/tool-results` |
| `cleanupPeriodDays` | 30 | 30 | 整數，至少 0 | 留幾天。0 是不清 |

別人寫得動的暫存目錄不會清。

### `spill-policy`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `maxInlineTokens` | 12,500 | — | 整數，至少 256 | 超過這麼多 token 就存成檔案。沒寫就不存、不截 |

關掉這一列，工具結果全文都會送給模型和網頁。

### `tool-fs-search`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `grepMaxMatches` | 250 | 250 | 整數，至少 1 | 搜尋內容最多回幾筆 |
| `globMaxResults` | 100 | 100 | 整數，至少 1 | 找檔名最多回幾個檔 |
| `grepMaxLineBytes` | 2,000 | 2,000 | 整數，至少 1 | 搜尋結果一行最多幾個位元組 |

### `tool-fs`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `read` | `true` | `true` | `true` | 只能是 `true`，讀檔關不掉 |
| `write` | `true` | `true` | `true`、`false` | 准不准寫檔。`false` 連刪檔一起關 |
| `edit` | `true` | `true` | `true`、`false` | 准不准改檔 |
| `readLimit` | 2,000 | 2,000 | 整數，至少 1 | 讀檔一次最多幾行 |
| `readMaxLineLength` | 2,000 | 2,000 | 整數，至少 1 | 一行最多幾個字 |
| `readMaxBytes` | 51,200 | 51,200 | 整數，至少 1 | 讀檔一次最多幾個位元組 |
| `readStreamMinSize` | 10,485,760 | 10,485,760 | 整數，至少 1 | 檔案超過幾個位元組就分段讀 |

要讓模型只能讀，寫 `write: false` 和 `edit: false`。

### `background-subagents`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `backgroundMode` | `continuable` | `one-shot` | `one-shot`、`continuable` | `continuable` 做完還能接著問；`one-shot` 做完就結束 |
| `maxActiveSubagents` | 8 | 8 | 整數，至少 1 | 一條對話同時最多幾個 |
| `toolFilter` | — | — | 表 | 子代理能用哪些工具。`allow` 和 `deny` 至少寫一個 |

### `subagent-model-selection`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `enabled` | `false` | `false` | `true`、`false` | 開不開 |
| `allowedModels` | `[]` | `[]` | 清單 | 可以挑的模型。開著時不能是空的，而且都要在 `live-model` 的 `models` 裡 |

### `agent-default-model`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `provider` | `cli-script` | `cli-script` | 字串 | 清單上哪一列提供假模型，填那一列的 `id` |

- 找不到那一列、那一列停用，或它不是假模型，啟動就失敗。
- 帶 `--live` 時不看這一列。要換真的模型，改 [`live-model`](live-model.md)。

### `cli-script`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `turns` | 四格示範 | 必填 | 清單 | 一格是一次模型回覆，至少一格。每格有 `content`，可加 `toolCalls`、`usage`、`error`、`tokenDelayMs` |

- 換假模型的腳本，直接改這一列的 `turns`。
- 另外插一列 `@nexus/plugin-model-script` 再改 `agent-default-model`，在組合模式下起不來。

### `recursion-limit`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `limit` | 100 | 100 | 整數，至少 1 | 步數上限。CLI 的 `--recursion-limit` 優先 |

100 步大約是 CLI 的 31 次模型呼叫，serve 的 23 次。

### `turn-timeout`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `timeoutMs` | 1,800,000 | 1,800,000 | 整數，1 到 2,147,483,647 | 一輪最多幾毫秒 |

關掉這一列就不限時間。

### `goal-round-cap`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `limit` | 20 | 20 | 整數，至少 1 | 人每授權一次，最多自動續行幾輪 |

關掉這一列，只剩目標自己的上限。

### `thread-deletion-store`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `path` | — | — | 字串 | 存放目錄，要是絕對路徑。沒寫是 `$NEXUS_AGENT_HOME/sessions-deleted` |
| `graceDays` | 30 | 30 | 整數，1 到 3,650 | 幾天內能還原 |

### `agent-loop`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `maxParallelToolCalls` | 10 | 10 | 整數，至少 1 | 同一步最多同時跑幾個工具。1 是一個一個跑 |

### `permission-presets`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `presets` | `read-only`、`workspace-write` 兩組 | `read-only`、`workspace-write` 兩組 | 表 | 有哪些組合。每組有 `sandbox` 和 `approval`，可加 `name` 和 `description` |
| `defaultPreset` | — | — | 字串 | 新對話用哪一組 |

沒有 `--workspace` 時，這一列什麼都不做。

### `workspace-changes`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `timeoutMs` | 30,000 | 30,000 | 數字 | 一次 git 指令最多跑幾毫秒 |
| `outputMaxBytes` | 8,388,608 | 8,388,608 | 數字 | 一次 git 指令最多收幾個位元組的輸出 |
| `maxFiles` | 500 | 500 | 數字 | 最多列幾個檔 |
| `maxFileBytes` | 2,097,152 | 2,097,152 | 數字 | 超過這個大小的檔不比較內容 |
| `diffTimeoutMs` | 100 | 100 | 數字 | 比較一個檔最多花幾毫秒 |
| `tempRoot` | — | — | 字串 | 暫存目錄。沒寫是系統的暫存目錄 |
| `git` | — | — | 字串、`null` | git 執行檔的路徑。沒寫就從 `PATH` 找；`null` 是當作沒有 git |

沒有 `--workspace` 時，這一列什麼都不做。

### `logger-console`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `format` | `text` | `text` | `text`、`json` | `text` 或 `json` |
| `levels` | `{default: info}` | `{default: info}` | 表 | 每個 logger 的等級門檻。`default` 管沒寫到的 |
| `showTime` | `yyyy-MM-dd hh:mm:ss ` | `yyyy-MM-dd hh:mm:ss ` | 字串 | 文字格式的時間寫法。空字串是不印 |
| `colors` | `false` | `false` | `false`、0、1、2、3 | 文字格式的顏色。`false` 是不上色 |
| `maxLength` | — | — | 整數，至少 1 | 一行最多幾個字。沒寫是 10,240 |

### `attachment-images`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `imageCompressionConcurrency` | 2 | 2 | 整數，1 到 8 | 同時轉換幾張，超過的排隊 |

### `host-tools`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `approval.exempt` | `[]` | `[]` | 清單 | 不用先問人的工具，填宿主頁宣告的名字 |
| `timeoutMs` | 30,000 | 30,000 | 整數，至少 1 | 宿主頁幾毫秒沒回應就算逾時 |

### `process-model`

| 欄位 | 出廠值 | 沒寫時 | 可填 | 說明 |
| --- | --- | --- | --- | --- |
| `mode` | `per-thread` | `per-thread` | `per-thread` | `per-thread` 一條對話一個行程；寫 `single` 時 `serve` 不啟動 |
| `supervisorBinary` | — | — | 字串 | 監督程式的絕對路徑。沒寫就用安裝包裡的 |
| `startTimeoutMs` | — | — | 整數，至少 0 | 對話行程幾毫秒內要起來。0 是不限；沒寫是 30,000 |
| `composition` | `true` | `false` | `true`、`false` | 組合模式，只跟 `per-thread` 一起用 |
