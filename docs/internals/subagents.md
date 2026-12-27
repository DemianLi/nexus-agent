# 子代理怎麼運作

這一頁給改這段程式的人。工具、設定與錯誤碼見[子代理查閱表](../reference/subagents.md)。程式在 `harness/apps/harness/src/` 與 `harness/packages/nexus-core/src/`。

## 哪個檔負責什麼

| 檔案 | 負責 |
| --- | --- |
| `background-subagents.ts` | 背景子代理的名額、佇列、結算與接回 |
| `background-delegation.ts` | `subagent`、`list_agents`、`send_message`、`interrupt_agent` |
| `background-cold.ts` | 重啟後從日誌認出子代理 |
| `subagent-model-selection.ts`、`model-selection-policy.ts` | 子代理用哪個模型、模型可以選哪些 |
| `subagent-definition.ts` | 檢查插件註冊的定義 |
| `nexus-core` 的 `subagent-tool-filter.ts` | 套 `toolFilter` |
| `nexus-core` 的 `subagent-mention.ts` | 點名的提示文字 |

## 前景子代理

前景只有一條路，就是 `task` 工具。`subagent` 帶 `run_in_background: false` 時會改派給它。主對話停著等它，所以它跟主對話共用一輪的時間，也跟著主對話停止。

### 核准

前景子代理要核准的操作，會把卡片送到使用者面前。

- 核准政策跟主對話共用，每次問人之前才讀。主對話中途改成 `never`，子代理的下一次操作就會被拒絕。
- `input.requested` 的 `namespace` 第一段指向那次委派，畫面靠它知道是哪個子代理在問。同一個中斷只送一次。
- 主對話那張委派卡一直是「執行中」。重新整理後也一樣。
- 拒絕只拒那一次。子代理會收到「有人看過並拒絕了 …」，人附了話就收到那段話。
- 按停止會收回所有待答的問題。

一次性模式沒有人可以問，沒有存檔點的組裝接不回答案，這兩種都直接拒絕。

子代理一開始就會被告知核准怎麼處理。有人可以問時是 `operations that require approval go to the user, and you wait for the answer`，否則是 `operations that require approval are rejected automatically`。

問答工具與沙箱升級在子代理裡一律拒絕。升級的核准只給一次，而且不給子代理，問了也用不到。

### 稽核記在哪一份日誌

| 情形 | `approval/asked` 與 `approval/decided` 記在 |
| --- | --- |
| 真的問了人 | 主對話的日誌。`callId` 對得上子代理日誌裡的 `tool/call` |
| 沒有問人就拒絕 | 叫工具的那個子代理自己的日誌 |

serve 重啟後，掛著的核准就沒有了，跟主對話一樣。畫面上那幾張卡會顯示失敗。這是讀程式得到的，沒有對子代理實測過。

## 背景子代理

`serve` 才有背景子代理。CLI 答完就退出，或一行一輪，結果送回來時沒有可以叫醒的一輪。

### 結算

子代理做完、被停、撞到上限或失敗時，會送一則通知給主對話。

- 主對話閒著時，開新的一輪讀通知。
- 主對話正在跑時，通知放進當下那一輪的下一步，不另開一輪。
- 對話已經關閉，或使用者按過停止時，不叫醒。

所以一次派多個子代理，會多用一些模型請求，最多是每個子代理多一輪。模型也可能先回答使用者，之後才被叫醒補上結論。這樣開的一輪不畫成使用者的話。

通知和子代理寫來的話，都不算使用者的直接授權。目標功能判斷「這一輪背後有沒有人」時，不採計它們。

到了 `maxTurns` 的子代理，結算原因仍是 `completed`。只有摘要不同，日誌的 `turn/end` 原因是 `max-turns`。

### 核准

背景子代理背後沒有人在等，要核准的操作一律拒絕。它的日誌上有 `approval/policy`，值是 `never`，`source` 是 `delegation`。前景子代理的日誌沒有這一筆。

### 停止

停止主對話不會停背景子代理。要停一個子代理，用 `subagent.interrupt` 或 `interrupt_agent`。兩個都停當下那一輪，排著的工作暫停到下一次有人對它說話。還沒起跑，或重啟後正在接回時，也停得到。

「暫停」只在行程裡。serve 再重啟，暫停中的話會消失，不會自己跑。

關閉一條對話時，會先中止進行中的背景輪、丟掉排著的，再等它們收尾。

### 會話

每個背景子代理有自己的會話日誌，會話 id 是 `<主對話>/<編號>`。磁碟上的目錄名是這個 id 編碼之後的結果。

它不是一條對話。把它當對話打開時，serve 只讀 header 就拒絕，不拿寫租約，也不動它的日誌。判斷由 `isSubagentSessionHeader` 做：`origin` 是 `subagent`，或有 `parentSession` 而不是分叉來的。`GET /threads` 用同一個判斷。分叉出來的對話也有 `parentSession`，但它是一般對話。

### 重啟後接回來

子代理是哪一種、用哪個模型與推理強度，記在它自己日誌的 `subagent/descriptor`，位置在第一輪之前。

重啟後，載入一條對話時會讀主對話日誌上的 `subagent/catalog`，再把每個子代理的日誌讀一次。它們會列為閒著，但不會自己跑起來。主對話沒有派過背景子代理時，不做這件事。

有人對它說話時才接回來，順序是：

1. 先佔名額。滿了就拒絕，不拿寫租約。
2. 拿寫租約，補上當掉那一輪的收尾。
3. 照日誌上的身分組裝，把對話從日誌重播回去。
4. 照一般的方式投遞那句話。

接不回來的情形：

- 日誌沒有身分，或日誌檔不在、壞了。`list_agents` 會列出它並寫 `cannot be resumed: <原因>`，`subagent.send` 回 `subagent_not_found`。
- 接回來時失敗，例如寫租約在別的行程手上。這時回 `unknown_error`，子代理維持原狀，修好可以再送。
- 會話沒有寫到磁碟的 serve 與 CLI，不認得重啟之前的子代理。

`subagent` 派新的被拒時，工具結果帶 `ACTIVATION_LIMIT_REACHED`。`send_message` 因為名額滿被拒時，只有訊息，沒有代碼。

## 用哪個模型

政策在新對話建立時取樣一次，寫進主對話日誌的 `subagent/model-selection-policy`，之後只讀日誌。所以打開設定不影響舊對話，關掉設定也不影響打開時建立的對話。

沒有指定時，順序是定義寫的、主對話當下選的、部署預設。前景子代理每次叫模型都重算，跑到一半換模型就跟著換。背景子代理在派出去的那一刻定下來。

模型在派工時指定的優先於定義寫的。它換了模型又沒給推理強度時，定義寫的強度會丟掉。

`allowedModels` 只管模型自己選的。模型建不起來時，工具結果會寫原因，主對話那一輪不受影響。

## 工具清單

`toolFilter` 只拿掉子代理從主對話那一層繼承來的工具，不動它自己帶的。它只改請求裡的工具清單，不改提示文字，所以檔案系統的說明可能仍會提到被拿掉的工具。

## 點名

點名沒有另外的執行路徑。伺服器在使用者那句話後面接一個文字區塊，請模型用委派工具派給那個子代理。派不派仍由模型決定，核准、模型選擇與深度的規則都一樣。

`run.start` 的 `mention` 在收下附件之前檢查，被拒絕時不會用掉附件收據。

| 那句話的階段 | 位置 |
| --- | --- |
| 還在排隊、已經開了一輪 | 佇列項目與 `turn/start` 的 `mention` |
| 一輪中途被領走的插話 | `user/message` 的內容區塊 |

- `mention` 從格式 42 起有，`mention.tool`（當時的委派工具名）從格式 56 起有。兩個都沒有標 `ignorable`，因為舊版略過它就會悄悄丟掉點名。
- 線上的 `text` 不含點名與提示文字，點名放在 `WireQueuedInput.mention`、`claimed`、`claimedNextStep` 與 `HumanEntry.mention`。
- 送給模型的訊息與摘要器的輸入看得到提示文字，摘要可能帶到它。標題、搜尋與畫面上的泡泡看不到。
