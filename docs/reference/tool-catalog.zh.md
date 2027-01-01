# 工具 schema 目錄

[`tool-catalog.md`](tool-catalog.md) 的中文對照版，給不讀英文的開發者看。**模型收到的是英文**，以英文為準；這份不出貨、不進評估。
改工具的描述或參數說明時，同一個 PR 一起改這裡。CI 只比對兩份的章節標題，不比對內容。每個工具的「重做標示」兩版一樣，意思見 [plugin-contract](../internals/plugin-contract.md#工具的重做標示)；型別、必填與 enum 看英文版；英文版沒給說明的參數標「（沒有參數說明）」。

## 基座（deepagents）

### `delete`

重做標示：先看現況

刪除一個檔案或目錄（遞迴）。無法復原。

- `file_path`：要刪的檔案的絕對路徑，不可用相對路徑。

### `edit_file`

重做標示：先看現況

替換檔案裡的一段完全相符的字串。編輯前必須先讀過檔案；保留原縮排，不要帶行號前綴。

- `file_path`：要編輯的檔案的絕對路徑
- `old_string`：被替換的字串（要完全相符）
- `new_string`：替換成的字串
- `replace_all`：是否替換所有出現處

### `glob`

重做標示：可以重做

照路徑樣式找檔案（不含目錄），隱藏檔與被忽略的檔也算，依修改時間排序（舊的在前）；不走符號連結目錄。要搜內容用 `grep`。

- `pattern`：比對檔案路徑的 glob 樣式。不含 `/` 的樣式比對任何深度的基名；要限定深度就帶上分隔符。
- `path`：起始目錄。

### `grep`

重做標示：可以重做

用 ripgrep 正規式搜尋檔案內容（`/conversation_history/` 底下是字面比對）；不走符號連結目錄。找檔名用 `glob`，已知是哪個檔用 `read_file`。

- `pattern`：要搜的正規式（ripgrep 語法）。
- `path`：起始目錄。
- `glob`：一個挑檔案的 glob 篩選。不是清單；不支援否定。
- `max_count`：總符合筆數上限；截斷時會註明。
- `output_mode`：預設 `content`。

### `history_read`

重做標示：可以重做

用條目編號或段 id（用 `history_search` 找）逐字讀回被摘要取代掉的內容。一頁 16000 字元，並給下一頁的 offset。

- `entry`：摘要 `<index>` 裡的條目編號。
- `segment`：`history_search` 給的段 id。
- `offset`：字元位移，預設 0。

### `history_search`

重做標示：可以重做

在被摘要取代掉的內容裡找字面字串（不分大小寫；還在脈絡裡的訊息不搜），供 `history_read` 使用。

- `query`：字面字串，不是正規式。
- `entry`：摘要 `<index>` 裡的條目編號。
- `segment`：`history_search` 給的段 id。
- `limit`：預設 20，上限 100。

### `ls`

重做標示：可以重做

列出一個目錄的直接子項。照名稱找檔案用 `glob`，搜內容用 `grep`。

- `path`：要列的目錄（預設 `/`）

### `read_file`

重做標示：可以重做

讀一個檔案。預設最多 2000 行；長檔用 `offset`／`limit` 分頁。要找哪個檔或哪一行有某個東西用 `grep`。每行是行號、tab、內容：絕不要把行號或 tab 抄進 `write_file`、`edit_file` 的字串。圖片與 PDF 只傳 `file_path`。

- `file_path`：要讀的檔案的絕對路徑
- `offset`：起始行位移（從 0 起算）
- `limit`：最多回幾行，預設 2000。

### `task`

重做標示：不能重做

啟動一個一次性子代理，在隔離的上下文裡處理複雜的多步驟任務。目前的代理類型只有 general-purpose（研究複雜問題、搜尋檔案與內容、執行多步驟任務；工具跟主代理一樣）。用 `subagent_type` 指定。用法：

- 任務彼此獨立時，在同一則訊息裡多次呼叫、同時啟動。
- 每次呼叫沒有狀態：子代理只看得到你給的提示，回一份最終報告。提示要寫齊，並說明要回什麼。
- 子代理的報告使用者看不到，要自己轉述摘要。
- 告訴子代理是要產出內容、分析，還是只做研究，它看不到使用者的意圖。
- 代理描述說要主動使用時，不必等人要求。
- 只有 general-purpose 時，任何複雜、吃上下文的任務都用它。

- `description`：要交給該代理執行的任務
- `subagent_type`：代理名稱

### `write_file`

重做標示：先看現況

建立檔案，或整份覆寫。只改既有檔案的一部分用 `edit_file`。

- `file_path`：要寫入的絕對路徑，不可用相對路徑。
- `content`：要寫入的文字，必填。

## 組裝點（harness）

### `copy_file`

重做標示：先看現況

逐位元組複製檔案。內容不變時用它，不要 `read_file` 再 `write_file`。

- `source_path`：要複製的檔案。
- `destination_path`：新路徑；必須還不存在。

### `request_sandbox_escalation`

重做標示：可以重做

只在沙箱擋下一次需要更大權限的檔案變更之後用：請使用者核准，然後原樣重試那個操作一次。被拒就不要改寫到別處，問原因。

- `file_path`：被擋的檔案，寫法跟被擋的那次呼叫一樣。
- `sandbox_permissions`：夠用的最小層級。
- `justification`：給核准人的一句話，用對方的語言：為什麼需要更大權限。

## 組裝點（harness）· 背景續行子代理（serve 出廠）

### `interrupt_agent`

重做標示：可以重做

請一個子代理停下目前的工作，不等待。它自己的子代理照跑。

- `agent_id`：子代理或更深的後代。

### `list_agents`

重做標示：可以重做

列出你的子代理：id、標籤、狀態（running 或 inactive）。有子代理做完時會通知你，不要輪詢。

### `send_message`

重做標示：不能重做

送訊息給一個代理：它在下一步收到；閒著的話會開一輪。只回報投遞結果。

- `agent_id`：你的背景子代理；你是可續行子代理時也可以是父代理。
- `message`：（沒有參數說明）

### `subagent`

重做標示：不能重做

把多步驟任務交給有自己上下文的子代理。它只看得到你的提示：寫齊細節，說明要回什麼。結果由你自己轉述。代理類型：general-purpose（研究與多步驟工作，用你的工具）。子代理預設在背景跑，除非 `run_in_background` 是 false。

- `description`：（沒有參數說明）
- `subagent_type`：上面列的代理類型。
- `run_in_background`：預設 true，立刻回 id。false 則等結果。

#### 選配打開之後的版本（出廠關著）

同上，另多一句：`model` 與 `reasoning_effort` 可省略，且需要 `run_in_background` 為 true；見 `list_subagent_models`。

- `model`：`list_subagent_models` 給的模型 id；省略就沿用你的。
- `reasoning_effort`：該模型的推理強度；省略用它的預設。

## 組裝點（harness）· 選配（出廠關著）

### `list_subagent_models`

重做標示：可以重做

列出子代理可以用的模型，不改變你自己的。不帶參數列出授權的模型；帶 `model` 看那個模型可用的推理強度。回傳的 id 填進 `subagent` 的 `model` 與 `reasoning_effort`。

- `model`：要查的確切模型 id；省略則列出授權的模型。

## ask-user

### `ask_user_question`

重做標示：可以重做

需要使用者做決定、在選項間挑，或要一項你自己拿不到的資訊時問使用者。不要猜。

- `questions`：（沒有參數說明）
- `questions[].id`：（沒有參數說明）
- `questions[].question`：（沒有參數說明）
- `questions[].header`：（沒有參數說明）
- `questions[].options`：選項。建議的放第一個，標籤尾端加「（推薦）」。
- `questions[].options[].label`：（沒有參數說明）
- `questions[].options[].description`：（沒有參數說明）
- `questions[].multi_select`：可否多選。

## diagram

### `diagram`

重做標示：可以重做

畫一張圖，顯示在你的回覆裡。

- `type`：圖的類型：`flow`、`tree`、`bar`、`line`、`pie`、`timeline`、`sequence`、`gantt`。
- `title`：圖的標題。
- `data`：該類型的資料；形狀不對時，工具結果會指出要什麼。版面由程式決定，不要自己寫 SVG。

## echo

### `echo`

重做標示：可以重做

原樣回傳一段訊息，用來確認工具接得上。

- `message`：訊息。

## goal

### `create_goal`

重做標示：可以重做

使用者目前的要求是一個長期目標時（任何語言），把它設成本會話唯一的目標。單輪就能完成的工作不要用。

- `objective`：完成目標。
- `max_goal_rounds`：可省略；自動續行輪數上限（正的安全整數）。

### `get_goal`

重做標示：可以重做

讀本會話的目標：id、版次、目標內容、階段、輪數上限、已用輪數與阻礙；沒有就是 `{"goal":null}`。`update_goal` 之前先呼叫。續接的會話會把進行中的目標解除待命：使用者要求繼續時用 `update_goal` 的 `resume`。

### `update_goal`

重做標示：可以重做

更新目標，`goal_id` 與 `revision` 取自 `get_goal`。只有真的達成才 `complete`。`blocked` 只用在有具體阻礙條件（寫在 `blocked_reason`）；困難、不確定、還有活要做都不算。續行輪裡要同一個條件連續 3 輪都存在。`edit`、`pause`、`resume` 要使用者直接要求。

- `goal_id`：取自 `get_goal`。
- `revision`：取自 `get_goal`。
- `action`：（沒有參數說明）
- `objective`：新的目標內容，只給 `edit`。
- `max_goal_rounds`：新的輪數上限，只給 `edit`。
- `blocked_reason`：阻礙條件，只給 `blocked`。

## plan-mode

### `exit_plan_mode`

重做標示：可以重做

只在計劃模式用：送出計劃請人審。核准就從下一步開始執行；否則結果帶著意見，修改後再送。

- `plan`：完整的 Markdown 計劃，以命名它的 `#` 標題開頭。

## present

### `present`

重做標示：可以重做

使用者需要一個獨立的檔案（例如 Office 文件）時，把既有檔案宣告為最終交付物；否則直接在回覆裡回答。

- `files`：通常 1–2 個交付物，最多 4 個。
- `files[].path`：既有檔案；相對路徑從工作目錄起算。
- `files[].description`：簡短描述，用使用者的語言。

## submit-record

### `submit_record`

重做標示：不能重做

把一筆紀錄追加成 CSV 檔的一列。缺欄位用 `ask_user_question` 問；絕不編造或留空。需要人核准；被拒就不要換路徑重試，問原因。

- `file_path`：絕對路徑，例如 `/visitors.csv`；不存在就建立。
- `record`：欄名對值（字串）；欄名要跟檔案表頭一致。

## todo

### `todo_write`

重做標示：可以重做

多步驟工作記任務清單；單步任務不用。每次呼叫**整份取代**。正在做的標 `in_progress`（只有真的並行才可同時多個）。做完立刻標 `completed`。

- `todos`：（沒有參數說明）
- `todos[].content`：（沒有參數說明）
- `todos[].status`：（沒有參數說明）
