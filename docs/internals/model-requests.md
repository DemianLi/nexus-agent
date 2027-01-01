# 模型請求怎麼運作

這一頁給改這段程式的人。設定見[模型連線查閱表](../reference/live-model.md)和[每輪標籤查閱表](../reference/turn-labels.md)。

## 哪個檔負責什麼

沒寫目錄的在 `harness/apps/harness/src/`。

| 檔案 | 負責 |
| --- | --- |
| `harness/packages/nexus-model/src/live/config.ts`、`catalog.ts` | `live-model` 的格式、型錄、推理等級 |
| `live-model.ts` | 連線、串流檢查、失敗分類 |
| `harness/packages/nexus-core/src/stream-retry.ts` | 重試 |
| `model-selection-host.ts` | 使用者替一條對話選模型 |
| `request-gate.ts`、`supervisor-request-gate.ts` | 同時請求數 |
| `session-title-llm.ts` | 模型產生的標題 |
| `turn-labels/` | 每輪標籤、主題清單、補標 |
| `thread-search.ts` | 按內容搜尋對話 |
| `session-reference-budget.ts` | 引用別的對話時的大小 |

## 重試

- 只有 `retryModelCall` 一層會重試，SDK 的次數固定是 0。打到端點的請求數就是 `maxRetries + 1`。
- 標題、摘要和評測也用同一份政策，但不寫 `llm/retry`。
- 要不要重試只看錯誤碼。`classifyTurnFailure` 是唯一的分類，`llm/retry` 和 `turn/failed` 用同一個碼。
- 等待每次加倍，先乘抖動再夾到上限。`retry-after` 不加抖動。
- 不收 `mode: always`：一輪沒有盡頭，回覆到一半失敗時每次都重付整個回覆。
- 出廠 6 次的等待加起來約 25.5 秒，蓋得過量到的 16 秒限流。那次量的不是現在的出廠模型。

決定重試的當下：

1. 送 `message-discard`，畫面擦掉寫到一半的回覆。
2. 送 `llm-retry`，畫面顯示幾秒後重試。
3. 日誌留 `assistant/attempt`（不進模型）、`llm/retry` 和 `llm/retry-started`。失敗那次的 `model/end` 是 `outcome: error`，用量照記。

等待中按停止就中止這一輪。子代理已經畫出去的字不會擦，畫面上會多一則斷掉的回覆。

舊欄位 `maxRetries` 和 `streamRetry` 直接拒收。它們分別管回覆開始前和之後，合成一個數字沒有不失真的方法。

## 串流檢查

從 `fetch` 那一層看位元組，不改內容：

| 檢查 | 結果 |
| --- | --- |
| 第一段之前超過 `timeoutMs`，或兩段之間超過 `streamIdleTimeoutMs` | `TIMEOUT` |
| 看到 `[DONE]` 或連線關閉，卻沒有 `finish_reason` | `TRANSPORT` |
| `finish_reason` 不是 `stop`、`length`、`max_tokens`、`tool_calls`、`function_call`、`content_filter` | `UNKNOWN` |
| 同一個字母類字元連續 256 個 | `TRANSPORT` |

- 沒有 `finish_reason` 要擋，是因為反向代理收掉連線時看起來像正常結束，答案會停在一半卻記成成功。
- `supportsFinishReason: false` 關掉中間兩項，不關重複檢查。
- 重複檢查的正文和推理各數各的，以 code point 計，跨事件累計。工具參數不看。抓不到兩個字以上的循環。使用者真的要一長串同樣的字（例如 base64 的 `AAAA…`）也會被擋。
- 非串流的請求（標題、每輪標籤、`langgraph` 的一次性 CLI）沒有重複檢查。
- `EMPTY_RESPONSE` 只在 `stop` 而且沒有文字、推理或工具呼叫時產生。標題、摘要和評測不經過這一步。

## 換模型

- 每一步開頭快照選擇，跑到一半的那一步不換。
- 選擇記成 `model/selection`，實際走的記在 `model/start` 的 `route`。接續時的順序是：使用者最後選的、最近一次請求走的、部署的預設。
- 換了模型時，下一個請求多一則 `[model changed: …]` 通知，記成 `user/message`，來源是 `model-selection`。只換推理等級不附。
- 摘要門檻、`{{model}}`、token 估算和標題都跟著當下的模型。
- 摘要的 token 門檻取設定值，和「窗口 × 0.8」、「窗口 − 輸出上限」裡最小的。
- 變更經 `model-selection` 投影推給每個分頁。

## 同時請求數

- 名額先來先給，直接交給排在最前面的。逾時拋 `LocalCapacityError`，沒有送出請求，不重試，也不算進 `timeoutMs`。
- `single` 在行程裡數。`per-thread` 在監督行程數，對話行程每次請求前去要名額，不看自己讀到的設定。
- 拿著名額的行程死掉時，監督行程收回名額。監督行程在收某個對話行程時，它排著的請求當場以 `LOCAL_CAPACITY` 結束。
- 出廠不限，因為供應商的配額各不相同，沒有依據給數字。

## 標題

- 只在新對話第一則打了字的話之後，等主回覆的第一個 `model/start` 出現才送，不拖慢主回覆。
- 接續的對話、分叉的對話、第二句和子代理都不送。
- 先寫 `session/title-llm-request`（原文、`maxTokens`、`route`，有推理等級就加 `reasoningEffort`），回覆在時限內回來就寫 `session/title-llm-response`（`finishReason`）。
- 只收 `finish_reason` 是 `stop`、沒有工具呼叫、正規化後不是空的文字。`length` 不收，否則推理的草稿會變成標題。
- 只取第一個非空行，並剝掉包住整行的星號。
- 標題呼叫不寫 `model/usage`，不進會話統計。
- 出廠模型不關推理時，64 個輸出 token 會全被推理用完。所以有 `off` 的模型一律關推理，關不掉的給 1,024。

## 每輪標籤

- 一題收尾之後才送，不進主模型的內容，也不經過同時請求數的閘。
- 全機名額是 `<home>/cache/turn-label-slots/` 裡的鎖檔，因為 `per-thread` 的對話行程只寫得到 `cache` 這類目錄。持有者每 10 秒更新一次，超過 30 秒沒更新就算空出來。極端情況下名額會多發一點。
- 停在核准點的那一輪不算收尾。被下一題拋下的留給補標。
- 失敗、被停止的回答以空字串送，主題照問題判。
- 一題要不要送由 `needsLabel` 判：沒有標籤，或符合重貼。重貼寫第二筆 `turn/label`。
- 三種事件（`turn/label-request`、`turn/label`、`turn/label-correction`）都標 `ignorable`，舊版讀得回來。
- 每次分類前重讀主題清單。檔案壞了就不分類，不退回出廠那一份。

補標不在命令列直接寫，因為一條對話的日誌只有一個寫者，模型和金鑰也在 serve。流程：

1. 管理網頁或命令列要求開始。命令列先看 `<home>/label-backfill/serve.alive` 確認 serve 在收件，再寫 `<id>.request.json`，serve 每 2 秒掃一次。
2. 前台從統計表算出是哪幾題（跟預覽同一支），先記稽核，再寫 `job.json`。整台只有這一份。
3. 一條一條對話交給持有寫租約的行程，一題做完回一行，前台記進 `<id>.done.jsonl`。每一題送之前和寫之前都查一次要不要貼。
4. 停止先把 `stopped` 寫進 `job.json` 再中止；serve 收尾只中止、不改檔，所以下一個 serve 接著做的只有沒被停止的。
5. 做完記 `end` 稽核。命令列開的另外寫 `<id>.result.json`。

讓新題先走：線上貼標第一次搶不到名額，就在名額目錄放一個 `live-<uuid>`。補標看到它就不搶，手上在送的也中止、把名額讓出來。記號跟名額一樣 30 秒沒更新就過期。同一條對話裡，新題收尾時直接中止補標那一題。

`per-thread` 時，本來沒有行程的對話用 `read-only` 開，做完送 `release`，監督行程等它閒了就收；中間有人講話就變成一般的，不會被收。刪除對話會先請補標讓開。前台斷線時，對話行程上的補標跟著中止。

更正先查權限。沒有這條對話和你不能改它，回同一個 `thread_not_found`，免得拿更正來探別人的對話在不在。

## 對話內容搜尋

- 索引是記憶體裡的 `node:sqlite` FTS5。每次搜尋先列出看得到的對話，變了的才重讀。
- 正在用的對話，`single` 讀記憶體那一份；`per-thread` 的前台先請各行程把日誌寫出去，再從磁碟讀。磁碟上還沒有檔的對話不搜。
- 搜的是模型現在看得到的那一串，被摘要換掉的不在裡面。推不出那一串的舊日誌整份都搜。
- 斷詞用 trigram，比對用 `LIKE`。預設的斷詞把連續的中文當成一個詞，句子中間的詞會搜不到。
- 搜尋途中對話有變動就整次重來，最多兩次，還不穩就回失敗。
- 合成的 1,000 條對話、每條 40 輪、共 343 MB：第一次約 2.7 秒，之後約 0.1 秒，兩個字的中文約 0.2 秒，命中很多的英文約 0.6 秒。RSS 從 286 MB 漲到 639 MB。

## 引用別的對話

每條來源的上限是 `max(65536, floor(窗口 × 4 × referenceContextFraction))`。窗口由呼叫端查型錄，每一批訊息各算一次，所以換了模型，下一次引用就用新的窗口。

出廠比例是 0.1，不是格式預設的 0.2。每個 token 算 4 個位元組是照英文定的，中文三條滿的來源在 0.2 會逼近摘要門檻。量法在 `session-reference-budget.test.ts` 和 `cordis.yml` 那一列的註解。這一列因此寫壞會起不來，也關不掉。

截短的來源帶 `Reference omissions` 標記。

## 一頁歷史的大小

`HISTORY_PAGE_MAX_BYTES` 是 8,000,000，照每張工具卡的最壞大小算。`tool-text` 的 `maxBytes` 改了之後，這個比例就不成立，只有出廠值有測試守著。上限是軟的：頁只在輪的邊界切，單獨一輪就超過時照樣送出，伺服器日誌記一行。

## 時間讀數

- 掛在 `agent/pre-step`，一次呼叫只跑一次，排在 `AGENTS.md` 和技能說明之後。
- 節流和經過時間從會話日誌推，不另存狀態。一輪的基線是那一輪之前最後一則模型看得到的訊息。
- 只加在請求結尾，前綴快取不會失效。
- 讀數的來源是 `source.plugin`，所以網頁不當成使用者的話。

## 執行步數

`recursion-limit` 的單位是圖的節點，不是模型呼叫次數。CLI 每次模型呼叫用三格，serve 用四格，開頭另外扣幾格，所以 100 步是 31 次和 23 次。每多一個 `agent/pre-step` 的插件就多用一格。逐格的算法在 `settings/recursion-limit.ts` 的檔頭。

`agent-loop` 的 1 不直接交給 LangGraph 的 `maxConcurrency: 1`：它跑完第一個工具就結束那一步，其餘的不跑也不報錯。實際交 2，再把每個工具當成要獨佔的。

## 模型歷史

模型看到的歷史一律從會話日誌推，root 和子代理各用自己的日誌。推不出來時那一輪失敗，不退回別的來源。太舊而推不出來的對話，只能另開一條。CLI 的 `--history-source` 只收 `log`。

## 寫到磁碟的時機

`session-checkpoint-policy` 讓模型請求和工具動手之前先把會話日誌寫出去。關掉它之後，一輪之中只剩兩處會等：核准接回前最多等 120 秒，到了就記一行警告並照樣往下跑；開著[核准檢查](mcp-host.md#核准檢查)時，每次 MCP 工具呼叫也會馬上寫，[等落盤才送](mcp-host.md#落盤才轉送)。其他時候要等批次時間到，或正常收尾。
