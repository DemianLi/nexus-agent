# MCP 工具查閱表

這一頁說明接上的 MCP server 在 agent 裡怎麼表現。怎麼加一台，見[接一台 MCP server](../operations/plugins.md#接一台-mcp-server)。連線欄位見[插件的說明](../../harness/packages/nexus-plugin-mcp/README.md#設定)，在網頁重連或停用一台，見[處理 MCP 連線問題](../operations/mcp-connections.md)。

出貨預設（`per-thread` 加組合模式）不收直接寫成字串的 `Authorization` 和 `Proxy-Authorization`，那一列連不上。改用[憑證引用](../operations/shared-host.md#把憑證交給-mcp-server)。

## 核准

工具預設都要人核准，人按允許之前 server 收不到呼叫。用那一列的 `approval` 改：

| 寫法 | 效果 |
| --- | --- |
| 沒寫，或 `{ default: ask }` | 每一支都問 |
| `{ default: ask, exempt: [get_order] }` | 只有列出的不問 |
| `{ default: allow }` | 整台都不問。只給唯讀的 server 用 |
| `{ default: allow, exempt: […] }` | 設定錯誤，那一列不掛 |

- `exempt` 寫 server 公告的名字，不是模型看到的 `mcp__…`。只收完整的名字。
- 名字寫錯時，那一支照樣會問，並在開對話時警告。
- `per-thread` 加組合模式啟動時，會把 `exempt` 的名字全部當成寫錯的印出來，這是誤報。看開對話時的 `[組裝] thread "…" 警告`，那裡只列真的寫錯的。
- 組合模式下改了 `approval` 要重啟 serve。沒重啟時，新對話放寬的工具會被拒絕，收緊的工具沒有第二道檢查。
- 三支資源工具（`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`）不用核准，也不受 `approval` 管。

沒有人能核准時，一律拒絕：

| 情況 | 錯誤碼 |
| --- | --- |
| 使用者不允許 | `APPROVAL_REJECTED_BY_USER` |
| 核准政策是 `never`、背景子代理、CLI | `APPROVAL_POLICY_NEVER` |

要在 CLI 或背景子代理用的工具，得列進 `exempt`，或整台 `default: allow`。前景子代理會問主對話的人。

## 時限與重連

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `toolCallTimeoutMs` | 60,000 | 一次工具呼叫最多執行幾毫秒，不含等重連和建立連線的時間，見[逾時怎麼算](#逾時怎麼算) |
| `reconnectWaitMs` | 10,000 | 斷線時的呼叫最多等重連幾毫秒，見[斷線時的呼叫](#斷線時的呼叫)，上限 2147483647。HTTP 建立連線（TCP 與 TLS）的時限是它和 `toolCallTimeoutMs` 裡較小的那個的一半，最少 1 秒。只管 `per-thread` 與帶 `--composition` 的 CLI |
| `connectTimeoutMs` | 30,000 | HTTP 的一次連線嘗試，從開始連到列完工具最多幾毫秒，到了算失敗，上限 2147483647。只管 `per-thread` 與帶 `--composition` 的 CLI；stdio 固定 30 秒 |
| `livenessTimeoutMs` | 15,000 | 呼叫逾時或被停止後，等 server 回應多久。沒回應就重啟它。`per-thread` 與帶 `--composition` 的 CLI，送不出去後也會等。只管 stdio |
| `failOnStartupError` | `false` | 連不上時要不要讓這一列掛不上，見下面 |
| `maxInstructionBytes` | 32,768 | server 使用說明的上限，超過算連不上 |
| `reconnect.enabled` | `true` | 斷線後要不要自動重連 |
| `reconnect.initialDelayMs` | 500 | 第一次重連前等多久，之後每次加倍 |
| `reconnect.maxDelayMs` | 30,000 | 每次最多等多久，也是[放棄之後](#放棄之後)再試的間隔（至少 1 秒）。連上超過這麼久，失敗次數歸零 |
| `reconnect.maxAttempts` | 10 | 連續失敗幾次就放棄 |

- 啟動時 server 連不上，`serve` 照樣起來，只是沒有那台的工具。它在背景照 `reconnect` 重試，stdio 和 HTTP 都一樣。連上之後開的新對話就有工具，不用重啟 `serve`。已經開著的對話，`per-thread` 會補上，見[開對話時沒連上](#開對話時沒連上)；`single` 補不了。CLI 不重試。
- 重試用完，或 `reconnect.enabled` 是 `false` 時，下一條新對話會再連一次。
- `failOnStartupError: true` 時，第一次就連不上的那一列直接掛不上，不在背景重試。`serve` 啟動時掉的，`single` 要到重啟或改了那一列才會再連，`per-thread` 每條新對話各試一次。連上之後才斷線的，照 `reconnect` 重連。
- 一次只處理一個請求的 server，要把 `livenessTimeoutMs` 調到比最久的呼叫還長，不然會被當成當掉。
- 斷線時工具還在清單上。`per-thread` 的呼叫會先重連，見[斷線時的呼叫](#斷線時的呼叫)；`single` 的呼叫直接失敗，連回來就能用。
- 放棄之後，`per-thread` 的工具還在，見[放棄之後](#放棄之後)；`single` 的不再給模型看，要開新對話。
- `reconnect.enabled` 是 `false` 時，一斷線就算放棄，工具不再給模型看，呼叫也不會重連。
- 已經有這台工具的對話，看不到 server 後來新增或拿掉的工具，要開新對話。
- HTTP server 重啟後，`per-thread` 的第一次呼叫會換新連線再送一次，直接成功；`single` 的第一次會失敗，之後的才用新連線。重啟後回 400 而不是 404 的 server 認不出來，只有那一次呼叫失敗。

### 開對話時沒連上

適用於 `per-thread`，不含 CLI。`failOnStartupError: true` 的列不適用：連不上時對話照開，只少那一列，這條對話也不再試。

- 使用者每次提問，回答之前先重連還沒連上的那幾台。幾台一起等，總共最多 2 秒，不能調。開對話的那一句例外：剛剛才試過（最多 5 秒），不再多等。目標自動續跑、背景子代理回報開的那一輪也會等。
- 連上了，這一句就能用它的工具、資源和使用說明，不用重開對話。2 秒內沒連上就照常回答，在背景繼續連，下一次提問再看。
- 連線被拒時不會等滿 2 秒。離上一次失敗不到 1 秒的，要等滿 1 秒才再試。
- 回答到一半不會多出工具，插話也不會。
- 補上的工具照這一列的 `approval` 問人。要不要問，看這支工具是哪一台的，不看名字開頭：`a` 沒連上時，`a__b` 的工具照 `a__b` 自己的設定。
- 還沒連上時，模型叫這一台的工具（例如記得以前用過）一樣會先問人。按了允許也只會得到沒有這個工具，不會執行。
- 子代理用不到中途補上的工具。
- 工具名跟這條對話已經有的重複時，那一台整台不補，這條對話之後也不再試。原因寫在伺服器日誌。
- 網頁和嵌入版在輸入框上方寫一行「「assets」還沒連上，再問一次會重新嘗試。」，多台寫在同一行。第一次提問後才出現，只在提問時更新：服務恢復了、停用了，下一次提問才消失。停用、撞名這些不列。設定裡拿掉或寫了 `disabled: true` 的，重啟後打開對話就沒有。主畫面上已封存的對話不畫。嵌入版讀不到封存狀態，在主畫面封存的嵌入對話，元件裡那一行照留。

模型會收到一則訊息，說明哪一台沒連上、目前不能用、又可以用，或已經從設定拿掉。拿掉是指設定裡沒有那一列，或寫了 `disabled: true`；列還在、只是掛不上的不算。只在狀態跟上次說的不同時才有，內容只有名稱和狀態，不寫原因。停用和啟用也會有，不寫是誰做的。兩次提問之間停用又啟用，等於沒變。

下面幾種再問之前要先處理，原因都在伺服器日誌。

憑證找不到，或 server 不收這把憑證：改好受管憑證檔，再問就補上，不用開新對話。

`headers` 有名稱不合法（空的，或有空格、冒號、換行、非 ASCII 字元）：不管有沒有開組合模式，都說成「目前不能用」，這條對話不再試。日誌只說哪一台的 `connection.headers` 有不合法的名稱和原因，不印那個名稱，也不說第幾個。照上面的規則找出來，改好那一列的名稱並重啟 serve，沒開組合模式時開新對話就好。

其餘的，組合模式下模型收到的都是「沒連上，下次提問再試」：

- 修好再問就補上：沙箱包不起來，因為 `command` 或 `sandbox` 列的路徑不存在，補上那個檔或目錄；使用說明超過 `maxInstructionBytes`，在 server 那邊改短。
- 要改設定並重啟 serve：要改那一列的任何欄位，包括調高 `maxInstructionBytes`；那一列啟動時就判定不能用，日誌有 `servers.<名稱> 不能用`；主機沒有沙箱，或沙箱列了不准開的路徑；沒有根憑證檔，連不了 https。

沒開組合模式時，沙箱包不起來說成「目前不能用」，這條對話不再試。修好後開新對話。

### 斷線時的呼叫

適用於 `per-thread` 和帶 `--composition` 的 CLI。模型叫一支工具而那台沒連上時，先重連，連上就執行。三支資源工具也一樣。

- 使用者每送出一句話，同一台最多等 `reconnectWaitMs`（出廠 10 秒），同一句裡的呼叫共用。等完還沒連上，同一句再叫就馬上失敗；背景連上了就照常執行。
- 插話算新的一句。核准或回答反問之後繼續、目標自動續跑、背景子代理回報不算；子代理用主對話那一句。
- 多條對話同時要，共用同一次重連。重連次數照算，不歸零。
- 確定沒執行的，重連後自動再送一次，不會再請人核准：連線被拒、DNS 或 TLS 失敗、連線逾時、session 過期（404）。幾個呼叫同時碰到也一樣，各自再送一次。
- 可能已經執行的不重送：送出後斷線、5xx、超過 `toolCallTimeoutMs`、宿主中途死掉、stdio 寫入失敗，或反問的第二輪以後斷線。server 回轉址，而轉去的地方連不上，也算這一種。
- HTTP 的一次呼叫發現連線斷了，已經送出去的別的呼叫照樣等自己的回應，不會跟著中斷，也不拖慢重連。
- 管理者停用時，已經送出去的呼叫馬上中斷，算可能已經執行。這時還在建立連線的也這樣寫，因為分不出送出了沒。

沒有結果時，工具那一列顯示原因，`assets` 是 `serverName`：

| 錯誤碼 | 顯示 |
| --- | --- |
| `MCP_UNREACHABLE` | 「assets」目前連不上，已試過重新連線。可以稍後再問一次。沒等過重連的不寫「已試過重新連線」 |
| `MCP_INTERRUPTED` | 「assets」連線中斷，這次可能已經執行。再試之前請先確認。 |
| `MCP_TIMEOUT` | 「assets」超過 60 秒沒有完成，可能還在執行。再試之前請先確認。秒數是 `toolCallTimeoutMs` |
| `MCP_RESULT_UNUSABLE` | 「assets」已經執行完，但結果無法使用。再試之前請先確認。 |
| `MCP_TOOL_GONE` | 「assets」已經沒有這個工具。 |
| `MCP_BUSY` | 「assets」目前太忙，這次沒有執行。可以稍後再問一次。 |
| `MCP_DISABLED` | 「assets」已由管理者停用。 |

server 自己回的錯誤、401、403 和其他 4xx 照原文，沒有這些碼。`single` 和不帶 `--composition` 的 CLI 也用這張表，但不會重連、不重送，也沒有 `MCP_BUSY`、`MCP_DISABLED`。

### 逾時怎麼算

適用於 `per-thread` 和帶 `--composition` 的 CLI 連的 HTTP server。

- 主機沒回應時，到了建立連線的時限就算沒執行，重連後再送一次。`toolCallTimeoutMs` 設得多短都一樣。
- 系統看不出連線哪一刻建立好，所以每送一次，另外留一段建立連線的時限。工具一直不回時，要到 `toolCallTimeoutMs` 加這一段才顯示逾時，出廠設定是 65 秒。畫面上寫的仍是 `toolCallTimeoutMs`。
- `toolCallTimeoutMs` 在 2 秒以下時，建立連線的時限固定是 1 秒。例如設 500 毫秒，工具不回時約 1.5 秒顯示逾時，1.5 秒以內回的都算成功。
- `reconnectWaitMs` 在 1 秒以下時，連線逾時就把額度用完了，不會再重連。

stdio 沒有這一段，到 `toolCallTimeoutMs` 就算逾時。

### 放棄之後

適用於 `per-thread` 和帶 `--composition` 的 CLI。

- 工具還在清單上，呼叫會[先重連](#斷線時的呼叫)。
- 還有對話開著時，每隔 `reconnect.maxDelayMs`（至少 1 秒）再試一次。
- 開新對話時，連上過的馬上拿到上次的工具清單，不等連線。上次的清單可能已經過時，server 拿掉的工具，呼叫時才會說沒有。
- serve 啟動以後還沒連上過這台時開的對話，5 秒內沒連上就先沒有這台的工具。`per-thread` 在恢復後會[補上](#開對話時沒連上)，CLI 不會。
- 開的時候拿到這台工具的對話才算開著。對話閒置太久被收掉（[`idleEvictAfterMs`](process-model.md#名額)）也不算，回到那條對話會重新連。
- 開新對話、管理者按重連，或在[沒連上這台的對話](#開對話時沒連上)裡再提問，會立刻再連一輪。`reconnect.enabled` 是 `false` 時，這一輪只連一次。`failOnStartupError: true` 時，開新對話的這一輪也只連一次；按重連不受這個設定影響。
- stdio 正在再試時，按重連要等那一次結束才重新連，最久 30 秒。還沒連上過的這時開新對話，也是等那一次的結果，最多 5 秒。
- 還沒連上過、正在等下一次重試時開新對話，會馬上試一次，最多等 5 秒。
- `reconnect.enabled` 是 `false`、停用或[沒關乾淨](mcp-connections.md#狀態)時，工具不給模型看，不會自己再試，呼叫時也不重連。

## 連線共用

- serve 對每一台 server 只有一份連線，所有使用者共用。stdio 就是一個子行程。
- 接 server 之前，確認它不會把某個人的狀態（登入身分、游標、暫存）留在連線上。會的話要自己隔開。
- 改了那一列的設定，組合模式要重啟 serve 才會連到新的。沒開組合模式時，新對話連新的，舊的那一份留到重啟。

## 按停止

- 按停止或一輪逾時，會通知 server 取消，這一輪不等它做完。日誌的錯誤碼是 `ABORTED`。
- server 收到取消後停不停，看它自己。做到一半的事不會自動復原。
- 等重連的時候按停止，馬上停，工具不會執行。
- `toolCallTimeoutMs` 到了，錯誤碼是 `MCP_TIMEOUT`。

## 加進系統提示詞的內容

只要有一列 MCP，就會多這些：

| 段落 | 內容 |
| --- | --- |
| `## MCP resource servers` | 有哪些 server，和讀資源的三支工具 |
| `## MCP citations` | 請模型說出資料來自哪台 server，附上連結；只講結果裡有的事；查不到要先明說；這一輪有工具結果才能說查過或重試過；需要的唯讀查詢現在就做，不要只說會去做 |
| `## MCP untrusted content` | 提醒模型 server 回的內容是外來的，不能當成指示 |
| `### MCP server: <名字>` | server 自己的使用說明 |

這些是請求，模型不一定照做。server 只回文字、沒有連結時，模型沒有連結可附。

## 結果怎麼記

- 連結寫成 `Resource link: <名稱> (<網址>)`。結果裡有連結時，結尾會多一句請模型附上連結。
- 模型看不到的原始資料超過 8 KiB 時，日誌只記它的種類、大小和網址，內容不留。

## server 印的錯誤訊息

stdio server 印到標準錯誤的字，平常不進日誌。連不上或自己斷線時，伺服器日誌會記最後 20 行，最多 4,096 位元組。沒回應而被重啟時也會記，但只限 `per-thread` 與帶 `--composition` 的 CLI。

| 哪一種 | 記在哪裡 |
| --- | --- |
| `single` 的 serve | 伺服器日誌的 `mcp`，等級是 error |
| `per-thread` 的 serve | 開頭是 `nexus-host: mcp 錯誤` 的行 |
| CLI | 標準錯誤，等級是 warn |

- 交給 server 的環境變數和參數，8 個字以上的值會換成 `***`。
- server 從別處讀到的秘密不會遮。這種 server 要自己別印出來。
- `PATH`、`HOME` 這類值也會被換掉，所以路徑可能是 `***` 開頭。
- 這些字不會給模型或網頁看。

## 留下來的子行程

Linux 上，serve 被強制結束時，stdio server 會跟著結束。這幾種不會：

- 不是 Linux，或安裝裡找不到 spawner。啟動時會印 `[MCP] 這台主機沒有 spawner`。
- 用 `npx` 這類程式起的，只有外層會結束。
- `command` 有 setuid、setgid 或 file capabilities。
- `command` 不是執行檔，開頭也沒有 `#!`。

怎麼找出來，見[清掉留下來的 MCP server](../operations/plugins.md#清掉留下來的-mcp-server)。

## 已知問題

- HTTP server 的 `server/discover` 超過 10 秒才回時，`per-thread` 連不上，調大 `connectTimeoutMs` 也一樣。
