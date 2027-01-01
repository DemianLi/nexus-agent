# 插件清單怎麼運作

這一頁給改這段程式的人。程式在 `harness/apps/harness/src/`。每一列的設定見[插件清單查閱表](../reference/plugins.md)，檔案格式見[插件清單的檔案與指令](../reference/plugin-files.md)，插件怎麼寫見[插件規範](plugin-contract.md)。

## 哪個檔負責什麼

| 檔案 | 負責 |
| --- | --- |
| `plugin-config.ts` | 疊層、驗格式、載模組、檢查檔案權限 |
| `plugin-row-rules.ts` | 每一列的規則：關不關得掉、何時生效、寫壞了起不起得來 |
| `startup-audit.ts` | 啟動時哪幾列掉了要起不來，和那一段警告 |
| `thread-plugin-list.ts` | 每條對話組裝時重讀清單 |
| `plugin-change.ts`、`plugin-cli.ts` | 寫入口 |
| `mcp-servers-import.ts` | `mcpServers` 片段轉列（只轉換，不寫） |
| `plugin-trial.ts` | 寫入前試掛 |
| `plugin-journal.ts` | 變更紀錄的格式、折疊、鎖 |
| `plugin-failure-recorder.ts` | serve 記 `failed` 和 `self-disabled` |
| `front-plugin-failures.ts` | `per-thread` 時，對話行程把這兩種，和[繞成一圈而沒接上的選配依賴](plugin-contract.md#依賴繞成一圈)交給前台；最後這種只印進日誌 |
| `plugin-snapshot.ts`、`plugin-live-versions.ts` | 對照快照和「哪條對話用哪一版」 |
| `plugin-compatibility.ts` | 載入檔案模組前比對版本 |
| `config-schema-dump.ts` | `--dump-config-schema` |

## 清單之外的一顆

`host-services` 由組裝點直接掛，不在清單上，`--dump-config` 也不印。它交的是協作者，不是功能，掛不上就整個起不來。

斜線命令的執行器也不在清單上，`cli.ts` 和 `wire-handler.ts` 各自建一個。

## 疊層

全部的層攤平成一次 `applyEntryPatches`，再驗每一列的形狀。`--dump-config` 走同一支，所以印出來的就是啟動會掛的。

`config` 整份替換、不做深層合併：一層疊一層時，深層合併的結果沒有人推得出來。

空檔不當成「沒有這一層」：清空和寫壞在磁碟上長得一樣，所以直接拒絕。

有 `protectedReason` 的列在驗形狀那一步就擋下 `disabled: true`，`--dump-config` 因此也擋。放到更後面的話，`--dump-config` 會印出一份看起來關掉了、實際沒關的清單。`approval-gate` 放進清單，也是為了讓人在 `--dump-config` 看得到核准是開的。

## 設定什麼時候讀

| `reload` | 誰讀 | 改了以後 |
| --- | --- | --- |
| `next-thread` | 每條對話組裝時 | 下一條對話 |
| `startup-read` | 行程啟動時，由 `startupSetting` 解一次往下傳 | 這個行程要重啟 |

`startup-read` 的列多半 `apply` 是空的，因為讀它的程式跑在任何 agent 建立之前。關掉的列和寫壞的列在 `startupSetting` 眼中都是「沒有這一列」，值回到 schema 的預設。`session-persistence`、`thread-title-llm`、`turn-label-llm` 和 `thread-search` 另外用 `startupEntryMounted` 問有沒有掛。

`startupEntryMounted` 比插件名，啟動器還沒載入模組，只能比模組名。`resolveEntryModule` 讓插件名 `session-persistence` 只能來自 `@nexus/core/session-persistence`，別的模組叫這個名字就掉在 `module`。所以讀同一份清單時，兩邊對「會話日誌有沒有掛」的答案一致。執行中改了清單而沒重啟，兩邊讀到的就不是同一份，見 [MCP 核准檢查](mcp-host.md#核准檢查)。

`per-thread` 時，每個對話行程各自在啟動時讀一次。所以改了之後才起來的行程用新值，預熱中的和已經起來的用舊值。交給監督行程的值（名額、閒置時間、模型請求上限）只有啟動器讀一次。

換程式版本一定要重啟：`import()` 有快取，同一個模組第二次拿到的是同一份。

## 掛不上的列

一列掉在四步之一：`module`、`config`、`apply`、`requires`。

- `startupFailure: 'always'` 的列掉了，啟動失敗。這幾列多半是限制，掉了會悄悄變成沒有限制。
- `live-model` 只在帶 `--live` 時算必要。不退回預設值，因為預設的端點在公網，會連金鑰一起送出去。
- 這份名單以列 `id` 比對，`protectedReason` 以模組名比對，兩份互不相干。
- `hooks` 宣告了擋得住或藏得掉工具呼叫的列，沒停用卻掉了，就不開對話，組合模式和 `single` 都一樣，見[插件規範](plugin-contract.md#manifest)。掉在 `apply`、`requires`，或因為 `manifest` 不合格而掉在 `module` 的都算。
- 上一條有兩種不算，只少那一列、對話照開：掉在 `config` 的，和模組載不進來的（含版本檢查沒過、插件名佔用了 `session-persistence`）。
- 組 thread 時才掉的也不開對話，每一種模式都一樣。啟動試組掉了照樣起來，之後每一條對話都再組裝它一次。
- 這種列組 thread 時才掉而對話照開的只有出貨的 `mcp` 丟 `McpUnreachableError`：它擋的只有自己那台的工具，那些工具本來就不在。

掉了的列以「列 `id` 加整份宣告」記住，宣告沒變就不再試。掉在 `requires` 的另外記當時最新一筆被接受的 `seq`，有新的才再試一次，因為缺的可能是別的列。`requires` 的檢查在 `apply` 之後，試一次就是真的跑一次 `apply`，所以不能每條對話都試。`failed`、`rejected` 和 `self-disabled` 不算被接受，否則會自己觸發自己。

依賴的列因為工作區而 `apply` 失敗時，連帶掉的那一列要等紀錄有改動才回來。

## 寫入

一次改動的順序：

1. 拿 `plugin-journal.jsonl.lock`，驗這一筆，記下最新的 `seq`，放開鎖。
2. 在鎖外試掛。
3. 再拿鎖，`seq` 和這一筆都沒變才寫，寫完 `fsync` 才回報。變了就重來，最多重試 5 次。

試掛放在鎖外，是因為 MCP 握手卡住時一次要約 120 秒，比鎖的等待上限 30 秒久。

試掛照 serve 啟動時的方式組一份、組完就收，不送模型請求。有列掉了，才再試掛一次改之前的清單，只有新冒出來的失敗才拒絕。必要的列掉了一律拒絕。樹上的列缺服務是在等提供者，不算失敗，所以會不會新繞成必要依賴的圈，在試掛之前另外照宣告算；會不會拿走別的列在用的服務，在試掛之前另外照宣告算（下一段）。它只知道你給的 `--patch` 和 `--workspace`，只在 serve 環境掉的列看不到。

第 1 步也拿改之前與改之後的清單比「啟用的列 × 它的必要服務」：某一項改之前有版本合的提供者、改之後沒有，就拒絕，列出那一列與那個服務（`plugin-change.ts` 的 `lostServices`）。用宣告算、不用試掛比，是因為試掛的樹上沒有 `memory` 這類只有內核給的服務，靠它的列改之前改之後都在等，看不出差別。提供者自己都要靠這個使用者才起得來的（必要依賴繞成一圈）不算失去，不然圈上哪一列都停不掉。`session-persistence` 那一列算 `sessionDurability` 的提供者。改設定讓提供者不再交出服務時，它自己試掛就會失敗，拒絕的訊息一樣列出直接用它的列。沒帶 `serve` 的 `--patch` 就看不到那裡面的列，由開對話那一層接住。

`nexus-plugin` 輸出排空就結束行程，不等還在握手的 MCP 子行程。

被拒絕的改動在同一把鎖裡記一筆 `rejected`，只記原因，不記要寫入的值。

## 變更紀錄

- 讀的一方不拿鎖，最後一行沒有換行就略過。寫的一方會先截掉那半行。
- 每一筆用 `strictObject` 驗，多一個欄位就算壞。舊版讀到不認得的 `op` 會拒絕，不略過：略過就是悄悄漏掉稽核。
- `rejected`、`failed` 和 `self-disabled` 佔序號但不折進清單。
- 同一次 `failed` 只記一次，鍵是列 `id` 加 `triggerSeq`。去重在鎖裡做，重啟或多個 serve 都不會重複。

`triggerSeq` 照兩條規則找：

1. 紀錄裡最後一筆碰過這一列、而且被接受的。
2. 沒有的話，四件事都成立才指到最新一筆被接受的：serve 正在跑、上一次還掛著、掉在 `requires`、這一列自己沒有改動。`apply` 不套這一條，因為它會隨每條對話的工作區不同。

它是歸因，不是原因。例如 A 很久以前改過設定，後來因為 B 被停用而掛不上，會指到 A 自己那一筆。

serve 記 `failed` 和 `self-disabled` 時最多等鎖 2 秒，寫不成只記日誌，不擋對話。紀錄檔不在就不記，也不建。

`per-thread` 時，對話行程不寫紀錄。它把每一筆推給前台，前台寫完才回條；沒回條的留著，重新接上時重送。前台用行程和序號去重，只認自己清單上有的列，模組名也用自己那一份。對話行程等回條最多 2 秒，前台還沒接上時不等。對話行程異常結束時，前台會重讀一次清單補記；只發生在那個行程、還沒送出的會漏掉。

## 插件自己停用自己

樹上的插件在 `apply` 裡呼叫 `ctx.fiber.dispose()` 時，只在這個行程裡停著，不改清單。同一份宣告不再重掛，也只記一筆 `self-disabled`。設定改了或重啟才再試。快照上它是 `disabled`。

## 對照快照

- 「執行中」是啟動時讀到、試組過的那一份。`next-thread` 的列改了之後，新對話其實已經在用新的。
- 組合模式下宿主只照啟動時的名單連 MCP（`host-mcp-servers.ts`），所以改過的 MCP 列另判 `restart`。組合模式開著沒有只問 `compositionModeOn`（`settings/process-model.ts`）：啟動器、寫入口、對照快照共用。
- `live` 在組裝成功之後才綁，只算真的掛上的列，只記主對話。`startup-read` 的列不算。
- `version` 是列 `id`、模組名和設定的帶鍵雜湊，鍵在 `config-hash-key.json`。落盤關掉時不建鍵檔，所以沒有 `live`。
- 組合模式的 MCP 列，`version` 用占位網址的設定加一個隨機代號算，不含網址。前台認得出的設定，每一份配一個代號，只放在記憶體；認不出的，每條對話自己一個。
- 所以這種列的 `version` 不能拿來判斷新舊，要看 `current`。前台重起後，還沒認出來的舊對話各自一個代號，同一份設定會列成好幾版。一條對話只要還有一列認不出來，每次重問都整條重配，代號不用再重起也會換。
- 對話行程沒有真的網址可以交出來，所以前台問它「你綁的那一份跟磁碟上現在的一樣嗎」，它在自己的行程裡比，只回是或不是。回不是、問不到，或問的前後設定變了，就標成不是 `current`，之後每次重寫快照前再問一次。
- 對話建到最後才失敗時，放掉綁定只動記憶體，檔案要到下一次寫快照才更新。
- 檔案先寫暫存檔再改名，寫入排成一條。寫不進去只警告一次，不影響 serve。
- 沒有網頁路由。檔案列出全部使用者的對話 `id`，只給進得了主機的人看。

## 為什麼檢查檔案權限

patch 檔、變更紀錄和它們指到的模組，決定 serve 載入什麼程式。別人寫得動那個檔，就能替你決定跑什麼，所以直接拒絕啟動，不降成「少掛一列」。出貨的清單不檢查：別人動得了安裝目錄，就已經動得了全部的程式。

## 版本比對

`insert` 進來的檔案模組，在 `import` 之前就比對版本，不合的一行都不會執行。比的是 `@nexus/core` 的版本。前提是所有 `@nexus/*` 套件同一個版號，由發版腳本保證。原始碼目錄裡每一份都是 `0.0.0`，要在那裡試，範圍寫 `workspace:*` 或 `>=0.0.0`。

改了插件看得到的形狀（欄位改名、註冊點換參數）卻沒有升版號，這道檢查擋不住。沒有程式守這件事。
