# 宿主的 MCP 連線（HTTP 與 stdio）

Rust 宿主（`harness/native/sandbox-spawner/host/`）連 MCP server（HTTP 與 stdio）的現有行為（[#2570](https://github.com/DemianLi/nexus-agent/issues/2570) PR-D）。
寫給要改這一層、或要對照 TS 的人。管理者怎麼設一列 MCP，看 [`operations.md`](operations.md)，這裡不重寫。

**現況：`process-model: per-thread` 的對話行程連 MCP 一律走這裡**（#3000；組合模式開著時例外，見本段「thread 組裝改經組合行程」那一句）：`harness/packages/nexus-plugin-mcp` 在有宿主時用 `host-pool.ts` 的門面（長得像 SDK `Client`）向 `mcp/client` `open` 一份綁定、用 `call` 送請求，
連線在宿主，整台共用。單行程 serve 與 CLI 沒有宿主，仍由 TS 自己連。
per-thread 的前台與對話行程啟動時的試組都不連線（`mcp-trial-host-bridge.ts`）：只驗設定與組裝，所以起不來的 server 不會讓那一列在試組掉。前台開始聽之後經宿主把每一列各取用一次、報連不上的、再放掉（`per-thread-mcp-report.ts`，見 `operations.md`〈行程模型：`single` 與 `per-thread`〉；組合模式關著時用 `open`，開著時用只收前台的 `probe`，見〈起動時的試連〉）；之後每條 thread 組裝時各自 `open`。組合模式開著時，thread 組裝改經組合行程：葉子不碰連線池，經橋叫下面〈組合行程代發〉的 `mcp_open`，由宿主照 `servers` 表連（#2699）。
寫入口（`plugin enable`、`plugin config set` 等，`plugin-trial.ts`）是另一個行程，拿不到 serve 的 `--process-model` 旗標，不分行程模型，試掛時一律自己連一次、組完就收。

語意照 TS，下面標了「同 TS」的，訊息的英文也逐字相同（例外見〈跟 TS 的差距〉）。

兩層重連，各管各的：宿主自己對 MCP server 退避重連（空窗裡的呼叫回 `server is disconnected`，綁定不變）；綁定沒了之後，對話行程在宿主連線回來或下一次呼叫進來時重新 `open`（單飛、單一期限 W＝5 秒，到了回 `server is disconnected`，不送出）。**W 只保證蓋住第一次宿主重起**：監督行程對宿主重起有退避（第一次等 1 秒，每次加倍到 30 秒，宿主活過 60 秒才歸回 1 秒），每一代都活不到 60 秒就被殺時，第四次重起起，退避（8 秒）就超過 W。正式值 5 秒（暫定，只量 arm64，結果見 [`mcp-pool-baseline-2570-2026-11-10.md`（封存）](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/mcp-pool-baseline-2570-2026-11-10.md)〈後測結果〉）：30 次單次殺（每次殺之前宿主活過 60 秒、退避 1 秒），段 A 最大 1.42 秒、段 B 最大 0.15 秒，兩段相加最大 1.58 秒，公式值 3 秒，低於下限 5 秒。連續殺實測第 4 次重起的退避是 8 秒（段 A 約 8.4 秒），超過 W，與上面一致。
送出去之後宿主連線斷了的呼叫回「結果不明」，不重送。
**放棄與停用會推給對話行程**：宿主在掛著的 `open` 上送 `{"state":{"hidden":bool}}`，`HostMcpClient.hidden` 記住它，`hiddenAfterGiveUp` 那顆閘門每次模型呼叫前一起問，把那一台的工具藏起來或放回來。斷線重連中的空窗不藏。

- 程式：`host/src/mcp/`（`config.rs` 設定、`connection.rs` 一代連線、`stdio.rs` stdio 的子行程、`supervisor.rs` 退避重連、`pool.rs` 連線池、`bridge.rs` 跑它們的執行緒、
  `service.rs` 插件與服務）、`host/src/wake.rs`、`host/src/tls.rs`、`host/src/proxy.rs`。
- 測試：`host/tests/mcp.rs`、`mcp_stdio.rs`、`mcp_supervisor.rs`、`tls.rs`、`tls_env.rs`、`proxy.rs`，與 `host.rs` 的 `calls::mcp`（真的宿主行程）；
  本機的 HTTPS 假 server 在 `host/tests/common/fake_mcp.rs`，`host/examples/fake_mcp_server.rs` 把它包成獨立的執行檔。

## 插件與服務

`--plugins` 的一列 `{ "name": "mcp", "config": { "roots": <PEM 檔路徑>, "proxy"?: <代理政策>, "servers"?: <名字表>, "credentials"?: <受管憑證檔路徑>, "stdioHost"?: <起 stdio server 的主機事實> } }`。apply 時讀根憑證、建 HTTP 客戶端、
起橋；expose 服務 `mcp/client`，`open`、`call` 是串流，`control` 是單次：

| 方法 | payload | 塊 | 收尾 |
| --- | --- | --- | --- |
| `open` | `{ server: <下面〈設定〉的一列> 或 name: <servers 表裡的名字>, elicitation?: bool }`（兩個只能給一個） | 清單文件 `{"tools":[...],"instructions":"...","warning":...,"hidden":bool}` 切成的字串塊，再一塊 `{"ready":{"chunks":n,"bytes":b}}`；之後工具要藏或放回來時送 `{"state":{"hidden":bool}}`，還沒送出去的只留最新的值 | 不收尾：一直掛著當綁定，取消或斷線時放掉 |
| `call` | `{ open: <同一條連線上 open 的呼叫編號>, method, params: <JSON 文字> }` | server 回的結果切成的字串塊 | `{"chunks":n,"bytes":b}` |
| `control` | `{ server: <serverName>, action: "status" \| "reconnect" \| "disable" \| "enable" }` | 無 | 做完之後池裡叫這個名字的每一份 `[{label, status, attempt, maxAttempts}]`（見〈連線池〉） |
| `probe` | `{ name: <servers 表裡的名字>, elicitation?: bool }` | 無 | 試連：取用一次那一份、不留綁定，回 `{"warning": <原因> \| null}`；寫了 `failOnStartupError` 的列取用失敗以服務的錯收尾 |

**`control` 與 `probe` 只收前台**（`host/src/host/calls.rs` 的 `FRONT_ONLY`）：連線是整台主機共用的，誰能管由前台的角色閘決定（只給 `developer-admin`，見 [`operations.md`〈MCP 連線管理〉](operations.md#mcp-連線管理)）。對話行程、組合行程叫它們回 `denied`、回報監督行程寫稽核，帶不帶 `--mcp-composition-only` 都一樣；`--mcp-composition-only` 擋的是 `open`、`call`，前台叫得到 `control`、`probe`，叫不到 `open`。

**只收名字（`servers` 表，#2699）**：`open{ name }` 由宿主查 `servers` 表，組合行程送不進任意的 command、網址或憑證。表是 `名字 → { server: <範本>, wrap?: "sandbox" | "guard", sandbox?: { readable?, writable? } }`（`sandbox` 只跟 `wrap: "sandbox"` 一起），名字照 `serverName` 的規則。

- 範本是〈設定〉那一列的成品形狀，只差憑證：`connection.headers.<名字>` 與 `connection.env.<名字>` 的值可以寫成 `{ credential: <名字>, prefix?: <前綴> }`（`prefix` 只有 header 有）。範本不收 `credentialHeaders`／`credentialEnv`：哪幾個是憑證由這個引用決定，不由送的人說。
- 憑證在 `open` 當下才代入，值只取自 `credentials` 指的受管憑證檔（`credentials::Store`，同 serve 讀的那份格式與權限規則），**不讀環境變數**：TS 那邊憑證還能來自啟動環境與 `.env`，走名字的路徑上沒寫進受管檔的憑證，`open` 回指名那把憑證的錯，不悄悄換個來源。換憑證或改檔，下一次 `open` 就生效。代入後修頭尾空白、照 `redact::check_value` 檢查，成品交給**同一個** `Server::parse`：遮蔽器收哪些秘密、形狀檢查與池的鍵只有那一處。
- `wrap` 只給 stdio 的列，宿主在 `open` 當下包（見下面〈stdio 的包裝〉）。`wrap` 或 `sandbox` 寫錯、http 的列帶 `wrap`、範本形狀不對的列，在表裡是不能用：建表時印一行警告，插件照常起來；`open` 回 `service_error`，訊息指名那一列與原因，不連線。包不了沙箱列（沒有沙箱、`command` 不能執行、路徑不合規）同樣是 `service_error`，訊息是 `servers.<name>：<原因>`。名字不在表裡回 `bad_payload`。
- 宿主帶 `--mcp-composition-only` 時，宿主在 `mcp` 那一列的設定補上 `namesOnly: true`（清單檔裡寫的 `namesOnly: false` 會被蓋成 `true`；沒帶旗標時清單檔自己寫 `true` 也收，只會更嚴；不是物件的 `config` 照舊交給插件拒收）：整列 `server` 一律回 `bad_payload`。不帶（`composition` 關著）時兩條路都通，表是空的也行。

**這一格是 JSON 文字**：`params`、清單文件、結果都是 JSON 序列化成的字串，不是宿主框裡的巢狀值。宿主的框有巢狀層數與大小上限，
MCP 的酬載不受它們限，所以過橋時一律是文字，拼回之後由對話行程自己解。

- `method` 只收 `tools/call`、`resources/list`、`resources/templates/list`、`resources/read`。`open` 要指到同一條連線上已經送出
  `ready` 的綁定；綁定跟著連線走，別的連線指不到。
- 切塊在 UTF-8 字元的邊界上，一塊最多 32 KiB，一步最多四塊：一塊編成框最壞是 6 倍（控制字元寫成 `\u00XX`），仍小於一框；
  一步四塊仍小於宿主一步的上限。推了塊又回 `Pending` 的呼叫，宿主下一輪就再 poll（連線暫停時等它恢復）。
- 拼回時核對：塊的序號從 0 連續（宿主框的 `seq`），塊數與 UTF-8 位元組數對上 `ready`／收尾的值。缺一塊或順序錯了都拼不回。
- 一份文字最多 16 MiB，跟 server 一則回應的上限相同（〈一代連線〉）；超過的以服務的錯收尾，不送任何塊。
- 工具定義與結果裡物件的鍵照 server 送的順序過橋：`serde_json` 開了 `preserve_order`。池的鍵不受影響，`json::encode` 自己照碼位排。
- 呼叫端取消或斷線時，還在跑的 `call` 對 server 送 `notifications/cancelled`（理由 `cancelled`），不等它回；HTTP 的新協定下通知沒上線，stdio 上有，見〈跟 TS 的差距〉。
- 連線池一個插件實體一座：宿主不在執行中改插件設定，所以等於整個宿主一座。宿主結束時不卸載插件，連線不送 `DELETE`，隨行程結束。
- 橋的日誌（監督者的進度與放棄）寫 stderr，前綴 `nexus-host: mcp`。

## 組合行程代發

組合模式下（監督行程帶 `--composition`），MCP 的連線與呼叫由 Rust 組合行程經它自己在宿主上的連線（`Role::Composition`）發；葉子沒有連線也沒有呼叫權，只能經橋叫 `mcp_open`、`mcp_call`、`mcp_watch`、`mcp_release`（`host/src/composition/mcp_port.rs`）。

| method | payload | 塊 | 收尾 |
| --- | --- | --- | --- |
| `mcp_open` | `{ name, elicitation? }` | 宿主 `open` 的清單文件字串塊，原樣轉 | `{ binding, ready: {chunks, bytes} }` |
| `mcp_call` | `{ binding, method, params, callId? }`（`params` 是 JSON 文字；`callId` 是發起它的工具呼叫，不轉給宿主） | 結果的字串塊，原樣轉 | 宿主 `call` 收尾的 `{chunks, bytes}` |
| `mcp_watch` | `{ binding }` | 工具藏起來或放回來時一塊 `hidden` 或 `shown` | 綁定結束時 `null` |
| `mcp_release` | `{ binding }` | 無 | `null` |

- `name` 對應宿主 `servers` 表（見〈插件與服務〉）；payload 沒有網址、command 與憑證值的欄位，多的欄位回 `bad_payload`。宿主帶 `--mcp-composition-only` 時也只收名字，所以葉子即使能偽造宿主連線也送不進整列設定。
- 宿主的 `open` 是掛著的綁定。`mcp_open` 在宿主送完 `ready` 就收尾，帶組合行程自己編的 `binding`（只在這條橋上有效，同時最多 32 個）；宿主那一次 `open` 留著，`mcp_release` 或葉子斷線才取消。
- 塊原樣轉、不整份緩衝：宿主一塊最多 32 KiB，橋一塊最多 128 KiB。橋排著的到了暫停線，組合行程就不再讀宿主連線（`HostLink::set_read_paused`），宿主那邊的寫入被核心擋住，一路擋回 server；橋恢復（`Resumed`）再接著讀。葉子一直不讀的話，橋照 `STALL_TIMEOUT` 斷線，斷線時取消宿主那邊的呼叫。
- 錯誤碼原樣帶宿主的（`denied`、`bad_payload`、`service_error`…）。組合行程沒連上宿主：`service_error`；宿主那條連線已有 64 個呼叫在跑或排著的寫不出去：`busy`。
- 葉子取消一次呼叫：取消宿主那邊對應的呼叫。宿主斷線：所有綁定作廢，還在跑的呼叫各回一次 `service_error`（`宿主斷線，這個綁定沒了；要重新 mcp_open`），重連之後不自動重開。
- 沒帶 `--host-socket`：這四個 method 不存在。

**起動時的試連（#4259）**：前台開始聽之後要報連不上的 server，但它叫不了 `open`。所以前台試組時的門面（`compositionProbeBridge`）把每一列的 `open` 換成宿主的 `probe{name, elicitation: true}`（前台自己的宿主連線，`hostProbeAsk`），跟對話用同一份連線。回的 `warning` 是 `null` 就給空清單，是字串、或宿主回錯，照宿主的字丟給插件，排版同組合模式關著時。

- 宿主還沒連上或連線斷了（`host_lost`、`host_unavailable`）：等下一次就緒再問；serve 收尾時中止。
- 宿主回 `unknown_method` 或 `denied`（版本比 serve 舊）：只印一行試連做不了。
- 控制面的 `mcp-probe{request, name}`（監督行程交給組合行程代開，`host/src/composition/mcp_probe.rs`）還在，但前台不再送。

**葉子與表從哪來（#2699）**：

- 啟動器（`process-launcher.ts`）開了 composition 時，把宿主清單 `mcp` 那一列多寫 `servers`、`credentials` 與 `stdioHost`：`servers` 取 serve 讀的同一組疊層裡每一列沒停用的 `@nexus/plugin-mcp`（`host-mcp-servers.ts`）。設定不在 TS 驗（宿主不 import 插件的值），由宿主的 `Server::parse` 驗與補預設，驗不過的列在宿主是不能用；搬進範本時只動這幾處：拿掉 `approval`，stdio 另外把 `sandbox` 從範本拿出來放在列上（下一條的 `wrap`）、`command` 照 `PATH` 解成絕對路徑、相對的 `cwd` 照啟動器的 cwd 解、沒寫 `env` 時補 `env: {}`（宿主的範本要它是物件；zod 不補）。`credentials` 指 `<home>/.credentials.yaml`。`stdioHost` 是宿主起 stdio server 要的主機事實（`mcp-sandbox.ts` 的 `mcpStdioHost`）：清過的父環境 `parentEnv`、`spawner`（找不到就不寫）、`systemReadable`、`serveHome`、`userHomes`。沒開時三格都不寫。
- stdio 的列一律有 `wrap`（宣告了 `sandbox` 標 `sandbox`，其餘標 `guard`），由宿主照下面〈stdio 的包裝〉包。組合模式的宿主列標 `sandboxedByHost`（`compositionMcpInterface`）：葉子不向沙箱與守衛要包裝、只送名字；沒有宿主門面就不連線，不在葉子的行程裡起 server。前台起動後的試連不經這一格（它只送名字給 `probe`）：前台用自己的沙箱包裝先包一次，包不起來的在前台就掉，見 [`operations.md`](operations.md)〈行程模型：`single` 與 `per-thread`〉。
- 葉子（`conversation-process.ts`）的 MCP 插件拿到的宿主列只帶名字、憑證解析器只給佔位字串，`hostBridge` 的 `mcp/client` 換成經橋叫上面四個 method 的轉接（`composition-mcp-bridge.ts`）：葉子照舊讀清單上那一列的設定，但送出去的只有名字；憑證值不經葉子，葉子也不會退回自己直連。網址也不在葉子：葉子讀清單時（`plugin-config.ts` 的 `loadPluginConfig`，樹是 `LeafTree` 的那一次），`@nexus/plugin-mcp` 列的 `connection.url` 就換成占位值 `https://url-held-by-the-host.invalid/`（`composition-mcp-bridge.ts` 的 `withMcpUrlsHeldByHost`，#3865），之後留著的條目、插件與送進內核的列都是換過的；過不了外掛 schema 的網址換成照樣過不了的值，設定錯誤的判定不變。真網址只在啟動器寫給宿主的 `servers` 表裡。讀檔與解析的那一刻原文還在行程裡，換完就不留。開關關時不換。這幾個值跟 thread 物件無關，所以 `LeafTree` 換了 thread 物件也取得到。
- 轉接的錯誤對照：橋寫不出去、組合行程沒連上宿主、`busy` → `host_unavailable`（`call` 遇到它在等待期內重試）；橋斷、`宿主斷線…` → `host_lost`（在跑的 `call` 不重送、結果不明；綁定由插件重新 `open`）；組合行程回 `unknown_method`（它沒帶 `--host-socket`，沒有這四個 method）→ `host_absent`（不重試）；綁定的 `mcp_watch` 收尾也當 `host_lost`。

### 核准檢查

組合行程同時帶 `--session-log-root` 與 `--mcp-approval`（啟動器在 `per-thread` 加組合模式、解得出會話日誌根，而且啟動時 `session-persistence` 那一列真的掛著（啟用且設定合格）才給 `--mcp-approval`，不看 `--agent-loop`）時，`mcp_call` 轉給宿主之前先查（`composition/mcp_check.rs`）。沒開會話日誌（含那一列停用或設定不合）、macOS 原生 serve、CLI、單行程都**不查**。執行中關掉日誌而沒重啟，新起的對話不寫日誌，要問的呼叫會被拒，重啟就好；啟動時沒掛、執行中才打開的，重啟後才開始查。

- 放行、不用核准：那台 server `default: allow`、工具原名在 `exempt`、`resources/list`、`resources/templates/list`、`resources/read`。其他方法一律拒。
- 其餘的 `tools/call` 要有一顆核准：監督行程交來的回條（人按了允許的中斷 `id`），加上葉子寫進會話日誌、同一個 `id` 的 `approval/asked`，而且工具名（公開名，換算規則兩邊共用 `mcp-tool-name-vectors.json`）與 `callId` 都跟這次呼叫相同。回條與 asked 誰先到都可以。組合行程不看葉子交的閘門規則，也不看 `approval_judge` 的結果。
- 一顆核准綁住第一次用它的工具名與 `arguments` 原文；同一次呼叫的反問後續、換綁定重送照放，換了就拒。同一個 `id` 的兩行 asked 對不起來時那顆作廢。不是整台放行的 server，`tools/call` 的 `params` 不是物件、沒有字串 `name`、任何一層有重複的鍵、頂層出現 `name`、`arguments`、`inputResponses`、`requestState` 以外的鍵（大小寫不同也算），或 `arguments` 有給卻不是物件，就拒（`exempt` 的工具也一樣）。
- `approval/decided` 不是回條。它的 `outcome` 不是 `allowed-once` 時，同 `id` 還沒配上回條的 asked 失效（之後只來回條仍拒；回條來之前同樣內容再問一次才重新等回條）；已配上回條的不受影響。
- 同一個 `serverName` 寫了兩列時，組合行程照最嚴的那一列判（任一列要問就要核准；`exempt` 取交集），對話行程卻只掛第一列：第一列放行、第二列要問時，那台的呼叫會被拒。多的那列本來就掛不上（啟動警告與 serve 日誌寫「同一個 serverName 不能掛兩次」），拿掉就好。
- 回條與還沒等到回條的 asked 各留 256 顆；回條滿了依序丟：asked 說不是 MCP 工具的（前台對所有核准都送回條）、用過的、最舊的。asked 滿了先丟不是 MCP 工具的與失效的，沒有才丟最舊的，所以背景子代理被自動回絕的那些擠不掉等人回答的那顆；256 顆全是還在等的 MCP 詢問時最舊的仍會被擠掉（多擋）。葉子斷線時全部清掉。
- 拒絕回 `service_error`（葉子不重送），訊息講原因與「改過 `approval` 要重啟才生效」，不帶參數；組合行程的 stderr 記一行「拒絕 mcp_call」。
- 葉子在接回核准之前先把會話日誌 flush 出去，flush 成功時 asked 在 `mcp_call` 之前到；寫不出去只記一行警告、照樣接回。`callId` 沒送到組合行程（空字串、太長、落單代理對、不是字串）的呼叫，要問的工具即使人核准過也會被拒。

#### 仍擋不住的

被攻破的葉子仍做得到：

1. 寫假的詢問說明，或拿給人看的參數跟實際送出的不同。
2. 畫面上問工具 A，日誌的 `approval/asked` 卻寫工具 B；人按核准後送 B 會放行。
3. 兩台 server、或同一台 server 的兩支工具，公開工具名相同時（server `a` 的 `b__c` 與 server `a__b` 的 `c`；同一台的 `x.y` 與名字恰好是前者雜湊名的另一支），拿一支的核准送另一支。`approval/asked` 只有公開名，分不出來。
4. 把人核准過的同一個呼叫（工具與參數都相同）重送任意次。`langgraph` 的前景子代理會合法重跑已經做完的呼叫（[#4397](https://github.com/DemianLi/nexus-agent/issues/4397)），所以有最後結果之後不能就把核准用掉。
5. 送別的插件判成拒絕的 MCP 呼叫，條件是那次呼叫在這裡不用核准、或有對得上的核准（規則仍由葉子交，[#3623](https://github.com/DemianLi/nexus-agent/issues/3623)）。
6. 不經 MCP、自己執行工具本體。
7. 在核准過的呼叫上自己填反問的回答（`inputResponses` 不在綁定裡）。

## 橋

`bridge.rs`：連線池、監督者與每一次請求跑在自己的執行緒（tokio current_thread）。宿主那一側送命令不會卡；結果排進收件匣、
寫一個位元組到自管道（`wake.rs`，兩端 `O_CLOEXEC`、非阻塞，管道滿了不卡）叫醒宿主，宿主把這個 fd 放進 poll。

- 請求送到那一份當下活著的一代；停用中回 `<label>: server is disabled`，斷線空窗裡回 `server is disconnected`。逾時照 `toolCallTimeoutMs`，逾時不算掉線（stdio 另見下面的探活）。
- 單次請求失敗（server 回非 2xx、回應太大、連不上）只是這一次失敗，連線不斷；TS 的 HTTP 遇到非 2xx 與連不上也一樣。帶 session id 的 404 兩邊都除外（下面「session 過期算掉線」）。
- **stdio 的探活**（[#3073](https://github.com/DemianLi/nexus-agent/issues/3073)，同 TS 的 `probeLiveness`）：stdio 的請求逾時或被取消之後，橋在背景對送出那次請求的那一代送一次 `tools/list`，等 `livenessTimeoutMs`，不擋那次請求回去。
  探活等滿 `livenessTimeoutMs` 還沒回應才判卡死（transport 關了的照掉線走）：記 `<label>: server stopped responding; restarting it`（同 TS），那一代照掉線走，監督者收掉子行程（〈stdio〉的收線梯度）、照退避重連；任何回應都算活著，錯誤回應也是。
  同一代一次只探一個；判卡死時那一代已經換掉的不理。HTTP 不探：沒有子行程可收，重連救不了對端。連線整台共用，所以一條對話的逾時觸發的重起，別的對話在那一代上進行中的呼叫會收到連線關閉。
  **stdin 寫不進也照期限逾時**（[#3074](https://github.com/DemianLi/nexus-agent/issues/3074)）：server 連 stdin 都不讀、管線積滿（Linux 預設 64 KiB）時，rmcp 的逾時要先等取消通知寫進 stdin 才回，寫不進就回不來。
  兩處補上，各自有測試擋：
  - 請求等回應再套一層宿主自己的期限（`bridge::within`）：`toolCallTimeoutMs` 加 500 ms（`OUTER_GRACE`）。rmcp 正常先到；這一層只在它回不來時用上，回同一個 `ServiceError::Timeout`，呼叫端照逾時走（含起探活）。探活本身早就有同樣的外層期限。
  - 那一代要換掉時，服務迴圈卡在寫 stdin、喊停叫不動它：`Generation::close` 等 300 ms（`LOOP_STOP_GRACE`）迴圈還沒結束，就不再等它、直接收子行程（SIGTERM 梯度），管線斷了迴圈跟著結束。正常的迴圈喊停就結束，用不到。
  被取消的那條路先起探活再送通知，取消通知寫不進時由探活判卡死、收掉那一代，被卡住的 `send_notification` 才回來、取消才交回。
  對照 `single`：TS 的 SDK 寫 stdin 非阻塞（Node stream 先緩衝；這一點沒用測試核過），逾時照常回；這邊補上之後 per-thread 也在期限內回，不比 `single` 慢。
  測試：`host/tests/mcp_stdio.rs` 的 `bridge::卡死的_server_…` 兩支、`bridge::stdin_管線積滿的_server_…` 兩支與 `bridge::呼叫逾時但探活有回的_server_不重起`。
- 一則回應超過 16 MiB（JSON 的整個主體，或 SSE 的一個事件）時，那一次呼叫回 `<label>: response exceeded the size limit of 16 MiB — this call failed; the connection stays up`，不判掉線（續傳串流例外，見下一條）。`tools/list` 的回應超過時那台連不上，原因寫 `response exceeded the size limit`／`exceeded the maximum size`；分頁時只看失敗的那一頁自己有沒有超過，它是斷線、JSON-RPC 錯誤或 HTTP 錯誤的，照那個錯的原文。HTTP 非 2xx 的主體另有 64 KiB 的上限（rmcp 固定的）：超過的不算這裡說的超限，照 rmcp 那個錯的原文，400、403 這類是 `HTTP response body exceeded the maximum size of 65536 bytes`，裡面沒有狀態碼。
- SSE 串流在最後的回應之前中途斷掉，回 `<label>: response stream closed before its final response`，也只讓這一則失敗。
  SSE 超限與斷線 rmcp 都回 `TransportClosed`，transport 本身還開著（`Peer::is_transport_closed` 是假），所以不判掉線。SSE 超限的原因只在串流吐出的錯裡，所以 `connection.rs` 包一層 client：委派給 `reqwest::Client`，超限時按請求編號記進這一代的 `Caller::oversized`。呼叫（`bridge.rs`）與列工具的每一頁（`connection.rs` 的 `list_page`）拿到 `TransportClosed` 時用自己的請求編號查（`Caller::closed_for_size`），查到才講超限。rmcp 交出回應之後還會讀同一條串流約 50 ms，那時才超限也會記下編號；那次請求已經有結果、不會再查，編號留到這一代結束。JSON 超限不走這條：rmcp 直接回錯，`bridge.rs` 認錯誤裡的字樣。兩條認的都是固定字樣（`TOO_LARGE`），JSON 那條連上限的位元組數一起認；rmcp 改字時由測試抓出來。
  已知認不出的三處。一是握手（`server/discover`、`initialize`）的回應超過：那台連不上，原因跟中途斷線是同一句，新協定的 SSE 是 `connection closed: discover response`，舊協定（JSON 與 SSE）是 `discover and legacy initialize both failed`；新協定的 JSON 認得出來，原因帶 `exceeded the maximum size of 16777216 bytes`。另兩處在 GET 串流：server 給過 SSE event id、串流中斷後 rmcp 用 GET 續傳，續傳串流上超限回的是 `response stream closed before its final response`；沒有對應請求的串流（server 主動推的）超限沒有任何可見紀錄（宿主沒接 rmcp 的日誌）。
- **session 過期算掉線**（[#2690](https://github.com/DemianLi/nexus-agent/issues/2690)）：rmcp 3.9.0 的 HTTP transport 握手之後，server 怎麼回都不會關，
  所以舊協定的 server 重啟、忘掉 session 之後，每次呼叫都會回 404。請求帶著 session id、server 回 404 時 rmcp 回 `StreamableHttpError::SessionExpired`
  （`Session expired (HTTP 404)`），包在 `ServiceError::TransportSend` 裡；橋對它下轉型認出來（`bridge::session_expired`，認型別、不認字），讓**這次呼叫送出時那一代**判掉線：
  - 這一次呼叫明確失敗，回 `<label>: session expired (HTTP 404) — this call failed; the connection is being re-established, retry the call`，不帶 session id 與請求內容；
    之後的呼叫在空窗裡回 `server is disconnected`，新一代連上後就成功。
  - 重連走監督者的退避與放棄（一個 server 一直 404，新一代的握手後續步驟也 404，就一次次失敗到 `maxAttempts` 放棄）。rmcp 自己的重新初始化（`reinit_on_expired_session`）維持關著：它在 worker 裡重新握手並重試一次，繞過退避、放棄與日誌。
  - 同一代撞到幾次都只換一次代：通知打的是那一代自己的訊號，不累積；換代之後才回來的舊錯誤打的是舊一代，打不到新一代。
  - 沒帶 session id 的 404（握手、網址錯、server 不發 session id）rmcp 不回 `SessionExpired`，照一般的失敗走，連線不動。新協定沒有 session，不會遇到。
  - 升 rmcp 時重看這條下轉型：`host/tests/mcp.rs` 的 `bridge::忘掉_session_這次失敗_下一次在新一代成功` 會紅。
- 送回對話行程的文字先遮掉這一列的秘密，三條出口：結果與 resources（含 `isError`）走 `outgoing`、工具清單走 `outgoing_tools`，遮 JSON 值裡的字串再序列化；instructions 走 `Shared::redact_text`；錯誤走 `Shared::scrub`（連線診斷在 `connection::connect` 回錯前就 `scrub` 過）。物件的鍵、工具的 `name`、值是字串的 `uri`／`uriTemplate` 不遮。規則見 [`credentials-file.md`](internals/credentials-file.md)〈MCP 憑證值的遮蔽〉。

## 設定

一台 server 一個物件，是 TS `mcpConfigSchema` 的 HTTP 與 stdio 兩支。不認得的欄位整列拒絕；錯誤訊息只講欄位名，不帶值。

| 欄位 | 內容 |
| --- | --- |
| `serverName` | 必填，1 到 32 個 `[A-Za-z0-9_-]`。 |
| `connection` | 必填。HTTP：`{ transport: "http", url, headers?, credentialHeaders? }`，`url` 只收 `http:`／`https:`，帶帳號或密碼的拒絕（訊息不印網址）；`headers` 的值只收 TS 代入之後的字串，憑證引用物件整列拒絕。`credentialHeaders` 是 header 名（不分大小寫）→ prefix（沒有就 `""`），標出 `headers` 裡哪幾個值來自憑證：`headers` 不是空的時候它一定要在（沒有憑證就給 `{}`，漏送會變成起不來，不是憑證靜靜沒被遮）；`headers` 裡的 `authorization`／`proxy-authorization` 一定要列；每個鍵在 `headers` 裡剛好一個（大小寫不同的同名 header 對到兩個就拒）、值以 prefix 開頭、prefix 之後那一段要過 `check_value`（`Header`：非空、至少 8 個 code point、沒有 U+00FF 之後的字元與控制字元，tab 除外）且與它回的值完全相同（頭尾有空白就拒，同 stdio 的 `credentialEnv`）。池的鍵含它，空的與沒給是同一把。stdio：`{ transport: "stdio", command, args?, cwd?, env, credentialEnv }`，見下面〈stdio〉。 |
| `toolCallTimeoutMs` | 正整數（不大於 2^53−1，`60000.0` 也收，同 zod 的 `int`），預設 60000。 |
| `livenessTimeoutMs` | 正整數（同 `toolCallTimeoutMs`，但不大於 2^31−1），預設 15000。stdio 的探活等多久（見〈橋〉）；HTTP 照收、不用。兩種都進池的鍵。 |
| `failOnStartupError` | 預設 `false`。 |
| `maxInstructionBytes` | 正整數（同 `toolCallTimeoutMs`），預設 32768。 |
| `reconnect` | `{ enabled?, initialDelayMs?, maxDelayMs?, maxAttempts? }`，預設 `true`／500／30000／10；`initialDelayMs` 不能大於 `maxDelayMs`。 |
| `elicitation` | 預設 `true`。 |

`approval` 不經宿主，寫了拒絕。

**秘密**（`Server::secrets`）：
- `credentialHeaders` 標的那幾個 header：整個值，與 prefix 之後的憑證本身（server 可能只回顯憑證）。非 ASCII 的值照位元組收，不丟，兩段各收 UTF-8 與逐位元組當 Latin-1 的兩種形式。`Authorization`、`Proxy-Authorization` 另收 scheme 後面那一段（沒寫 prefix 時 scheme 在憑證值裡）。沒標的 header 是字面值，不收。
- 網址的 query（整串、每個值的原樣與解碼後）。

這些出現在送回對話行程的文字裡，一律換成 `[redacted]`。收集的入口只有一個：`Redactor::new`（`host/src/mcp/redact.rs`），`Pool` 把池的秘密（代理帳密）與這一列的合起來交進去；憑證值（stdio 的 `credentialEnv`、HTTP 的 `credentialHeaders`）都走同一個入口。
每個值連同百分號、form 與 JSON 跳脫形式在原文上一次替換。夠長（至少 8 個 code point）的值遮所有輸出；更短的只可能是設定裡的字面值，只遮錯誤與診斷，不遮成功結果。`Server` 與 `Redactor` 的 `Debug` 不印這些。

**query 一律收：** 設定格式裡網址沒有憑證引用，宿主分不出 query 的哪些值是憑證，所以全部的 query 值當秘密收，代價是字面值也會在成功結果裡被遮，不會漏。header 沒有這個近似：TS 要送 `credentialHeaders`，宿主只收它標的。送的人是 harness 的 `hostHttpConnection`（`harness/apps/harness/src/mcp-host-http-row.ts`）：憑證引用列為憑證，直接寫成字串的 `Authorization`／`Proxy-Authorization`（D359）自動列為憑證（prefix `""`，整個值），其他字串 header 是字面值。判斷只在 `@nexus/plugin-mcp` 的 `hostHeaders` 一處，TS 外掛自己連線的 `redactorFor` 也用它；宿主對這兩個名字另有一道防線（在 `headers` 而沒列就整列拒絕）。送宿主之前 harness 先把每個字面值 header 修掉頭尾空白（整個值），憑證引用只修憑證、prefix 原樣。對話行程那一側由 `mcp-host-row-service.ts` 呼叫它（#3000）。

## 一代連線

`connection.rs` 照 TS `connection.ts`，三步都過才算連上一代：握手、`tools/list` 分頁走完、查指引上限。

- HTTP 的 transport 是 rmcp 的 Streamable HTTP，客戶端由呼叫方傳入，要用 `tls::http_client` 建，TLS 與代理才會照下面〈TLS 與代理〉。設定的 header 每個請求都帶。
- `tls::http_client` 建的客戶端不留閒置連線：server 收掉閒置連線時，剛好送在上面的 `tools/call` 會失敗，而呼叫可能有副作用，失敗後不重送。代價是每次請求都重新建 TCP 連線，https 還要重做 TLS 握手，走代理時 CONNECT 隧道也要重建。有 session 的舊協定 server 開多台時，前面的分流要黏著（同一個 session 或來源固定到同一台）：沒設的話，帶著 session id 的請求會落到不認得它的那一台、回 404，宿主判掉線重連，工具呼叫失敗，或那條對話沒有這一台的工具。
- rmcp 的重試設定是關的（SSE 用 `NeverRetry`、session 過期不重建），掉線重連交給監督者。SSE 續傳是例外：串流出錯而 server 給過 event id，或串流收尾而 server 給過 event id 與 `retry:`，rmcp 不看那個設定，用 `GET` 帶 `Last-Event-ID` 接回去。`connection.rs` 給每條串流各自的上限：
  - 最多接 10 次（`MAX_RESUMES`）。次數不因串流撐得久或有進展而歸零，所以斷滿 10 次的長工具也不再接。
  - 中途斷線：第一次立刻接，之後固定隔 1 秒（`RESUME_INTERVAL`），不看 server 給的 `retry:`。
  - 正常收尾：先等 server 給的 `retry:`，第二次起再多等 1 秒。rmcp 用掉 `retry:` 就丟，所以 server 每一段都重給才接得滿 10 次；只在開頭給一次的（官方 TypeScript SDK 就是），第二次收尾就失敗。
  - 到上限那次呼叫回 `<label>: response stream closed before its final response`，`tools/call` 不重送。
  - 舊協定有 session 時另開的那條串流（沒有對應請求）用同一套，整代最多重開 10 次，之後這一代不再開，server 從這條串流送的訊息收不到。回應走 `POST`（合 MCP 規格）的 server，呼叫不受影響；對呼叫回 202、答案改從這條串流送的 server，之後的呼叫都會逾時。
  - TS（`maxRetries: 0`）完全不續傳，這裡接：斷線後接得回原本那次呼叫的結果，不用把那次呼叫當失敗。
- 協定版本自動協商：先試新協定（`server/discover`），對方是舊協定就退回 `initialize`。握手報的身分同 TS（`@nexus/plugin-mcp`），
  不宣告任何 client 能力；新協定、而且開了 `elicitation` 時，`tools/call` 要在 `_meta` 帶反問能力，值由 `call_meta` 給（同 TS `tool-call.ts` 的 `inBand`）。
- `tools/list` 同一個 cursor 再出現就停，沒有名字的工具略過。指引去掉結尾空白、全空白當沒有，加上 `### MCP server: <name>` 標頭之後超過 `maxInstructionBytes` 就連不上。
- server 一則回應最多 16 MiB（`MAX_RESPONSE_BYTES`），JSON 回應與 SSE 的一個事件一樣；巢狀層數照 serde_json 的預設上限 128。
- 錯誤訊息的英文同 TS（`Failed to connect to streamable HTTP server …`、`Failed to load tools from server …`），網址不帶 query，這一列的秘密換成 `[redacted]`。
- 掉線：transport 關了，或呼叫端判斷線（`Live::lost`）。收一代時 rmcp 對有 session 的 server 送 `DELETE` 刪掉 session。
- stdio：握手、列工具、指引檢查的訊息同 HTTP，只是開頭是 `Failed to connect to stdio server …`；起行程到列完工具最久 30 秒（`STDIO_STARTUP_TIMEOUT`），逾時殺掉子行程、回連線失敗。HTTP 沒有這個上限。
- HTTP 接了連線卻不回 `initialize` 時，那一次嘗試不會自己結束：server 回話或關掉連線就照結果走；都沒有的，那一份停在「還在連」，取用各等 5 秒，之後就算 server 對新請求恢復回應也不會重送，要管理者 `reconnect`（[`operations.md`〈MCP 連線管理〉](operations.md#mcp-連線管理)）或重起宿主。
- 池經 `Http`（`pool::Connector`，名字是歷史遺留，兩種連線都管）拿一代，同一個池的每一代共用一個客戶端（HTTP 用）。

## 監督者

`supervisor.rs` 照 TS `supervisor.ts`：

- 退避：第一次等 `initialDelayMs`，每次連續失敗加倍，上限 `maxDelayMs`；同一次中斷最多 `maxAttempts` 次，超過就放棄。
  連上之後撐過 `maxDelayMs` 才掉線，失敗次數歸零。`reconnect.enabled: false` 時第一次失敗或掉線就停。
- 收連上過的一代最多等 5 秒（`GENERATION_CLOSE_TIMEOUT`，同 dsh）；等不到就停止重連，寧可停下也不讓兩代同時活著。
  stdio 的收線梯度（見〈stdio〉）預算 4.5 秒，編譯期斷言小於這 5 秒。預算只算子行程那一段，不含「等 rmcp 服務迴圈結束」；那一段卡住時，5 秒到了錯誤訊息分不出卡在哪一段。
- 關池（`Pool::close`）與停單份（`Shared::dispose`）外面再套 6 秒（`POOL_CLOSE_TIMEOUT`），各份同時收。逾時只是不再等，任務沒被取消、停止訊號已先送出。
  橋還活著時（`acquire` 的 `failOnStartupError` 路徑停單份），監督者照自己的 5 秒收完；關池時逾時放手的，接著 `serve` 回來、執行環境拆掉，被分離的任務跑不完，子行程由 `ChildGuard` 的 drop 直接 SIGKILL（見〈stdio〉）。
- 宿主結束前等橋收完：宿主主迴圈結束、`Client` 丟掉 `Bridge` 時，`Drop` 先送 `Shutdown`，再等橋的執行緒收完（旗標在 runtime 與分離的任務都收掉之後才設），最多 `CLOSE_WAIT` 5.5 秒；沒等到就在 stderr 記一行、照原結束碼結束，不改它。5.5 秒比每一份連線的收線期限 `GENERATION_CLOSE_TIMEOUT`（5 秒）與 SIGTERM→SIGKILL 梯度 `REAP_BUDGET`（4.5 秒）長（編譯期斷言），比監督行程預設的 eof grace（6 秒）短；後者只寫在註解，不斷言。`POOL_CLOSE_TIMEOUT`（6 秒）比 5.5 秒長，所以池收得慢時宿主會先逾時放行，由 `PR_SET_PDEATHSIG` 與監督行程的 session 掃描收。runtime 收掉時會等已經開始的 `spawn_blocking`（例如 HTTP 連線的主機名解析），所以連線其實都收完了，也可能白等滿 5.5 秒、記上面那一行（#2987）。等完之後把收件匣裡還沒送出去的日誌（關池時記的「有幾份沒收完」、監督者的收不乾淨）直接寫到 stderr，因為 `Client` 丟掉之後沒有人讀它。
  `Drop` 會阻塞：宿主迴圈還在跑的時候不要丟 `Bridge`。kernel 有執行期卸載服務的路，今天沒有人呼叫；日後接上，丟掉會讓宿主迴圈停最多 5.5 秒。也不能在橋自己的執行緒裡丟（會自己等自己等滿上限），今天只有 `Client` 持有，在宿主主執行緒丟。
  只有 `Pool::close` 記日誌：沒收完的份記一行錯誤，帶出是哪幾份（同一台 server 有兩份連線時 label 會重複）；`Shared::dispose` 回傳有沒有收完，呼叫端自己決定記不記。
- `failOnStartupError: true` 的那一列第一次就失敗時不在背景重試。
- 進度與放棄寫進日誌（`reconnecting in <n>ms (attempt <i>/<max>)`、`giving up after <max> consecutive failed reconnect attempts` 等，同 TS）。

## 連線池

`pool.rs` 照 TS `pool.ts`：

- **一份設定一份連線**，整個連線池共用。鍵是整份設定加實際的 elicitation 旗標，同 TS 的 `poolKey`：設定先照 zod 填好預設值，實際的旗標是 `open` 帶的 `elicitation` 而且那一列的 `elicitation` 沒關；組合模式起動時的 `probe` 一律帶 `true`，跟對話用同一份連線。
  數字一律當浮點數，物件的鍵照碼位排（`json::encode`）。省略一個欄位跟寫出它的預設值、`500` 跟 `500.0`、鍵的順序不同，都是同一份。
  `connection.headers` 寫了空物件跟沒寫是兩份，同 zod 的 `optional`。憑證值的指紋還沒做。
- 舊的一份留到池關：不數使用者、不回收。
- 建立那一份的取用最多等建池給的上限（宿主給 5 秒），寫了 `failOnStartupError` 的列也一樣；TS 的池（`single`）建池時沒給上限。寫了 `failOnStartupError`、在期限內就失敗的回錯，
  那一份從表裡拿掉並收掉，但留在關池時要收的清單裡（同 TS 的 `opened`）；到期還在連的那一份留在表裡，連線在背景繼續，
  反覆取用連不上的 server，已收掉的那幾份會一直留在清單裡到池關。其餘的取用最多等 5 秒，到期是 `still connecting after <ms>ms` 那一句，連線照樣在背景繼續。到期或第一次失敗時，
  寫了 `failOnStartupError` 就回錯，否則錯誤跟著取用的結果照樣回。
- 斷線空窗裡沒有活著的一代（`Shared::current` 是 `None`），清單照最近一代的（`Shared::listed`）。
- 放棄重連之後，下一次取用在**同一份**上重起監督者、重新起算預算；先前握著這一份的綁定跟著恢復。
- 每一份可以查狀態（`Shared::status`：`connecting`／`reconnecting` 帶第幾次、`connected`、`gave-up`、`unclosed`、`disabled`），以及 `reconnect`、`disable`、`enable`。
  `mcp/client` 的 `control` 送 `Command::Control`，橋照 `serverName` 對池裡每一份做。池裡還沒有這個名字時，`status` 回空陣列，其餘三個回錯。
  - `reconnect`：丟掉現在的監督者（連著的那一代照常收掉）起一個新的，預算重新起算；`failOnStartupError` 的列也照退避重試。停用中回錯。
  - `disable`：回來時已經沒有可呼叫的一代、工具標成藏；那一代在背景照常收掉。停用中的那一份取用照樣交出（有清單就不帶 `warning`），不啟用它。
  - `enable`：起新的監督者；連上一代之前工具仍藏著。沒停用的不動。
  - 停用只在記憶體裡：宿主重起就沒了。控制作用在當下表裡的連線，之後用新設定（例如換過憑證）建出的那一份不受影響。
- 同一份同時最多一個監督者：監督者只由那一份自己的任務起與等，上一個結束了才起下一個。stdio 的嘗試被丟下時（握手後的子行程要照收線梯度走幾秒），先等它落定、收掉，才起下一個；HTTP 的嘗試直接丟下。
- 有一代收線在 5 秒內確認不了時，那一份是 `unclosed`：工具藏起來，`reconnect`／`enable` 回錯；之後的取用另建一份（停用中的除外）。
- 關池時同時收每一份（含被取代的、還在連第一次的），不等卡住的握手。
- 一代怎麼連由建池時給的 `Connector` 決定；池把池的秘密（代理帳密等）加上這一列的秘密交給它。測試用記憶體裡的假 `Connector`。

**CPU 代價**：經這座連線池的 `per-thread`，每輪 CPU 對 `single` 的比值在 N=4、第 21–40 輪的上緣是 1.27（[#3078](https://github.com/DemianLi/nexus-agent/issues/3078) 的前測上緣 1.240，[#3971](https://github.com/DemianLi/nexus-agent/issues/3971) 放寬）。
放寬的 0.03 是對話行程各自 JIT 的結構成本：每個對話行程只收到 1/4 的呼叫，同一批熱函式升級得晚，背景編譯拖進這個窗。現在量到的中位數是 1.243 和 1.254。

- **對話行程裡同時啟用的 `AsyncLocalStorage` 不超過 12 個。** Node 22 每建一個 promise，都要把所有啟用中的 store 帶過去；啟用超過 13 個之後，每次 `await` 的代價跳一倍多（容器裡實測約 490 ns 到 1080 ns）。
  store 在 `run`／`enterWith` 過一次後就算啟用，行程結束前不會退。
- 要多帶一份跟著 async 鏈走的值時，先併進既有的 store（`model-call-scope.ts` 的 `frames`、`channels.ts` 的 `channels`），不要另開一個；能用參數帶的就用參數帶（`wire-handler.ts` 的請求身分）。
- `single` 的 serve 在 N=4 時已經啟用 15 個，在門檻之上。其中有每組 agent、每條 thread 各開一個的 store（`search-overflow.ts` 的 `handoff`、`sandbox-mode.ts` 的委派範圍），所以 thread 越多，啟用的就越多。

## TLS 與代理

- **只信設定的根**：`tls::client_config` 從設定指定的 PEM 檔讀根憑證，固定 ring；不讀系統的信任庫。測試用兩張 P-256 CA 實際連本機的 rustls 伺服器驗：
  簽發者對的連得上，另一張 CA 驗不過，經 CONNECT 隧道也一樣。
- **證明不了的退化**：設定的根之外又信了系統的信任庫。測試的 CA 在哪裡都不受信任，系統信任庫加不加都一樣驗不過；要測出來得有一張公開受信任的憑證，
  完全內網做不到。這種退化只靠原始碼掃描擋。
- **代理照政策走**：政策由呼叫端解析好交進來（`{ httpProxy?, httpsProxy?, noProxy? }`），宿主不讀環境變數；
  直連時也明確關掉 reqwest 讀環境代理，走代理時環境的 `NO_PROXY` 也不讓請求繞過它（`tls_env.rs` 設了 `HTTPS_PROXY`、`NO_PROXY` 驗）。代理只收 `http:`／`https:`，SOCKS 拒絕。
- **比對規則同 TS `policy.ts`**：迴圈位址一律直連；放行清單只比主機名與埠，開頭的 `.` 或 `*.` 視為同一件事，`*` 放行全部，不比 CIDR。
  兩邊跑同一份 `harness/native/sandbox-spawner/proxy-vectors.json`（TS 端是 `harness/packages/nexus-core/src/http-proxy/policy-vectors.test.ts`）。
- 代理帳密：網址帶了帳密時送 `Proxy-Authorization`（Basic）。代理拒絕時錯誤不帶帳密，有測試。

## stdio

這一節的表是 `open{ server }`（整列，TS 的 `hostStdioConnection` 算好的成品：沙箱／守衛已經包好、`env` 是整份）收的形狀，宿主對它不重算政策、不疊自己的環境。走名字（`open{ name }`）的列由宿主包、疊 `stdioHost.parentEnv`，見〈stdio 的包裝〉：

| 欄位 | 內容 |
| --- | --- |
| `command` | 必填，絕對路徑、不含 NUL。沙箱包過的話是包裝程式（`--exec`／`--guard`）。宿主對這一格只驗形狀。 |
| `args` | 字串陣列，預設空，不含 NUL。 |
| `cwd` | 絕對路徑；省略就繼承宿主的工作目錄。 |
| `env` | 必填，子行程的**整份**環境：TS 清過的父環境在前、設定的在後。宿主 `env_clear` 之後只放這一份。 |
| `credentialEnv` | **必填**（沒有憑證就給 `[]`），`env` 裡值來自憑證的名字，每個都要在 `env` 裡。漏送整列拒絕：不然會變成起不來，而不是憑證靜靜沒被遮；它抓不到「送了 `[]` 但其實有憑證」。**只有這些值進遮蔽器**，並照〈MCP 憑證值的遮蔽〉的檢查（修頭尾空白、不到 8 個字元拒收）；`PATH`、`HOME` 這類字面值不進，成功結果才不會被遮壞。 |

- 起行程：`std::process::Command`，stdin、stdout 轉成 tokio 的非阻塞管線（`tokio::net::unix::pipe`，底下是 `AsyncFd`）交給 rmcp 的 `AsyncRwTransport`；沒有新相依、沒有新 feature。
- **stderr 只留遮過的尾段**（#3802，`mcp/stderr_tail.rs`）：接成管線持續讀走（server 一直寫也不會積滿、卡住），只留最後 20 行、最多 4 KiB（取先到的）。
  `env` 的每個值與 `args` 的每個參數，長度至少 8 個 code point 的，換成 `***`；先遮後截，值被切在兩次讀取之間或被上限切開都不留半截。
  只寫進伺服器日誌（錯誤級，前綴 `nexus-host: mcp 錯誤`）：連不上時另記一筆，連線錯誤的原文後面接 `；stderr 尾段（遮過）：…`；連上之後 server 自己斷掉（不是這邊收的）記一筆「`stdio server "<名字>" 的連線斷了`」帶尾段。stderr 沒有輸出就不另記。
  回給對話行程的錯誤（`open` 的 `warning`）不帶尾段，所以不上 wire、模型看不到。只保證 `env` 與 `args` 這兩處：server 自己從設定檔或別處讀進來的秘密遮不到（[`operations.md`](operations.md)〈MCP 伺服器的 stderr〉）。
  TS 自己連的路（`single`、CLI）照同一套規則（`@nexus/mcp-pool` 的 `stderr-tail.ts`），兩邊跑 `credentials-vectors.json` 的 `stderrTail[]`。
- 收線：transport 關了（stdin 跟著關）之後等子行程自己結束 2 秒，沒結束就對整組 SIGTERM，再等領頭最多 2 秒，之後對整組 SIGKILL（領頭已結束也送，收掉剩下的子孫），SIGKILL 之後等 `wait` 最多 0.5 秒（`KILL_WAIT`），合計 4.5 秒（`REAP_BUDGET`）。`Generation::close` 回來時領頭已經收掉、不留殭屍，子孫只收到訊號、不等它們結束；唯一例外是 SIGKILL 之後 0.5 秒內還沒結束（行程卡在不可中斷的睡眠），那時記一行錯誤、不再等，`wait` 由阻塞執行緒自己做完。輪詢間隔 20 ms，最壞約 4.5 秒再加兩個輪詢間隔。
- 被丟下的連線：握手完成前，子行程由連線的 future 裡的 `ChildGuard` 擁有，future 被丟下時 guard 的 drop 直接 SIGKILL 並在另一條執行緒 `wait`。握手完成後，擁有者換成背景 task（等服務迴圈結束、再照上面的梯度收）；這一代沒走 `close` 就被丟下時，`CancelOnDrop` 對服務迴圈喊停，背景 task 照梯度收，這是正常路徑（例如啟動上限在列工具中途到了、橋還活著）。橋關閉時，池裡還連著的那一代照常走 `close`，`Generation::close` 會等到子行程收掉（最多 5 秒）。沒被等的只有三類：監督者的 5 秒到了而被丟下的、沒走 `close` 就被丟下的（上一句的 `CancelOnDrop` 路徑）、`Pool::close` 自己逾時放手的；它們的背景 task 在 `serve` 回來、執行環境拆掉時被丟下，落到 `ChildGuard` 的 drop（SIGKILL，不走梯度），server 沒有機會清理自己的暫存。這是刻意的取捨：關橋不等例外路徑，最壞耗時有上限。三條路各有一條測試。
- 單行超過 16 MiB：rmcp 的行傳輸丟掉那一行（記一筆、連線不斷），server 等不到回應的那一次呼叫會等到逾時。
- **args 與 env 在主機上看得到**：同一台主機上的其他使用者看得到 `/proc/<pid>/cmdline`（args），同 uid 的看得到 `/proc/<pid>/environ`（整份 env，含憑證值）。憑證不要放進 `args`。宿主只遮 `credentialEnv` 的值；父環境裡本來就有的值照舊不遮。
- **多條 thread 共用一個子行程的前提是交出的 server 一模一樣**：stdio 的 env 由對話行程的 `scrubbedParentEnv()` 加設定裡的 env 組成。監督行程起對話行程時不設環境（`supervisor/process.rs` 的 `spawn_with` 沒有 `env`／`env_clear`），所有對話行程繼承同一份；對話行程執行期只有 HTTP 代理安裝會改 `process.env`，也是行程層級、各 thread 相同。所以今天沒有「每條 thread 不同、又過得了清洗」的環境變數，不同 thread 交出同一份設定就落在同一個池鍵。日後若有 per-thread 的環境變數要進 `scrubbedParentEnv()`，這個前提就破了，要在交出之前排除。
- **池不回收**：池的鍵含整份成品（env 含憑證值），每組「憑證 × server」各起一個常駐子行程，活到橋關閉；憑證輪替之後舊行程帶著舊值繼續活。這跟 TS 那條路（子行程跟著對話行程死）不同，宿主是整台主機共用的。處理列在 #2570 (b)：最後一個使用者放掉時收掉 stdio 那一份，或給上限。
- **記憶體**（Linux，監督行程起的宿主）：宿主在 exec 之前把子行程的 `oom_score_adj` 調到 800，跟對話行程同一個值（函式與常數在 `supervisor/process.rs`，兩邊共用），`--guard`、`--exec` 包的與 server 起的子行程都繼承。
  繼承的值已經是 800 以上就不往下調；寫不進去照起，宿主記一行（整個宿主行程一次）。宿主自己的值不動。帶 `--mcp-groups-file` 起的宿主（CLI `--composition`、macOS 原生 serve）不調：那條路上對話行程沒有調高。
  **沒有硬上限**：server 吃記憶體沒有任何一層在 OOM 之前擋它。單一 server 還沒長到比最大的對話大時、或很多個小行程一起吃時，先死的可能是對話行程；單一大 server 先被殺之後，正在忙的對話有時也跟著被殺（推論是 cgroup 記憶體上限觸發的 OOM 掃描裡的一個 Linux 核心錯，[#4375](https://github.com/DemianLi/nexus-agent/issues/4375)；量測與限制見 [`operations.md`](operations.md)〈行程模型：`single` 與 `per-thread`〉的「記憶體不夠時核心先挑對話行程與 stdio MCP server」）。
- **被殺之後的重連**：transport 關了才算掉線，在跑的那一次呼叫回錯、不重送，之後照〈監督者〉的退避重連與放棄（預設等 500 ms 起倍增到 30 秒、連續 10 次）；放棄之後，重新組裝（下一條 thread 或重啟 serve）或管理端的 `reconnect` 才再試。
  例外：server 的主行程死了、它的子行程還握著 stdout 但沒握著 stdin 時，**不會重連**。當時在跑的呼叫逾時，之後每次呼叫回 `Transport send error`（Broken pipe），狀態仍是 `connected`，要按管理端的 `reconnect`（[#4374](https://github.com/DemianLi/nexus-agent/issues/4374)）。子行程連 stdin 也握著時，要等某一次呼叫逾時、探活也逾時才判掉線重連（預設 60 秒加 15 秒；沒有呼叫就不會觸發）；沒有子行程時 stdout 有 EOF，直接重連。
- 子孫行程：子行程自成一個行程群組（pgid 是它的 pid），**留在宿主的 session 裡**，不自己開 session。收線的訊號與連線被丟下時的 SIGKILL 送整組，`npx` 底下的 `node` 一起收；查不到領頭狀態時只殺領頭。被 spawner 的 `--exec` 包起來的 server：spawner 是組長但不是 session 長，它的 `setsid` 回 `EPERM`，沒有控制終端時留在這個 session 裡繼續跑；呼叫端的 session 有控制終端就拒絕（結束碼 125，訊息寫明原因），因為留在裡面的 server 與它的子孫讀寫得到那個終端。判斷讀 `/proc/self/stat` 的 `tty_nr`（0 是沒有），讀不到或解不開也拒絕（另一則訊息），不開 `/dev/tty`。經監督行程起的宿主沒有控制終端；從終端機直接起宿主、再包 `--exec` 會被拒絕，要手動起請用 `setsid` 起宿主。
  - 從終端機直接跑 `cargo test` 時，`reap_收掉被_spawner_exec_包起來的整組` 會因為測試行程有控制終端而跳過（印原因）；`CI` 環境變數有設時不跳過、直接紅。要在終端機跑它：`setsid cargo test`。
  - 兩段等待都只看領頭：領頭一結束（例如讀到 EOF 就退出），組裡剩下的子孫立刻 SIGKILL，不給寬限：沒有人能再跟它們溝通，等也沒用。代價是這條路上的子孫沒有收尾的機會。
  - 宿主自己不追子孫自己再 `setsid` 的（換了 session 的收不到，也不用 cgroup：多人共用的主機不保證有權限），這種有測試釘住；只換行程群組、沒換 session 的，宿主正常收線時追不到，但宿主死掉時監督行程掃同 session 的行程會收到。
  - 領頭用 `waitid(WNOWAIT)` 判斷是否結束、不先收屍，pid 與 pgid 在自己 `wait` 之前不會被別的行程拿去用，對整組送訊號不會打到不相干的行程。前提是宿主行程裡沒有收別人子行程的呼叫（`waitpid(-1)`、`waitid(P_ALL)`、忽略 SIGCHLD）。機器守這個前提：`host/clippy.toml` 對 `nexus-host` 整個 package（含測試與 examples）禁 `libc::wait*` 與 `libc::signal`／`sigaction`，例外的呼叫點加 `#[allow]` 並寫理由（今天是 `leader_state` 的 `waitid`、組合行程的 SIGTERM handler、`tests/composition.rs` 對自己子行程的 `waitpid`，以及 `fake_conversation` 整支的 crate 層級例外，它不是宿主）。另有一支測試看測試行程自己的 SIGCHLD 沒被忽略、領頭結束後一直是殭屍。兩者都擋不到：經相依呼叫的收屍（例如 spawner 的 `supervisor::process::reap` 用 `waitid(P_ALL)`）、起宿主的行程把 SIGCHLD 設成忽略後 exec 繼承下來的處置。
  - 宿主死了（崩潰、被殺，或讀到 EOF 後橋 5.5 秒內沒收完、放行結束）時沒有人替它跑上面的收線：監督行程起宿主時讓它自成 session，宿主結束、還沒收屍時掃 `/proc` 找 session 等於宿主 pid 的行程，各送 SIGKILL（用 `pidfd`，送之前再核一次還是這個 session 的；上限 8 輪，到上限記稽核 `event:"sweep"`）。宿主死時領頭由 `PR_SET_PDEATHSIG` 與這次掃描兩邊搶：領頭可能在掃之前就已死，稽核的 `signalled` 不一定有領頭。要走到這條，子行程不能自己開 session，所以宿主起子行程只開組、不 `setsid`。監督行程被殺時沒有人掃，領頭靠 `PR_SET_PDEATHSIG` 隨之死，子孫不一定收得到；自己再 `setsid` 的子孫也收不到。
  - `PR_SET_PDEATHSIG`（SIGKILL）宿主起每個 stdio server 時都設，包不包 spawner 一樣（spawner 的 `--exec`、`--guard` 設的也是 SIGKILL，同一個行程只有一個設定，互不衝突）。設在 exec 之前，設好再核一次父行程還是宿主；包了 spawner 的 server 因此在宿主 exec 到 spawner 自己設之間也沒有空窗。
  - 它綁的是**起行程的那條執行緒**，不是宿主行程：產品碼只有橋的執行緒（`nexus-host-mcp`）起 stdio server，這條執行緒在 `Pool::close` 收完線、送出 `Closed` 之後才結束，所以橋自己收線時不會被它搶先殺；宿主讀到 EOF 正常結束時，`Bridge` 的 drop 會等橋收完（最多 5.5 秒）再讓宿主結束，所以這條路上收線梯度跑得完；等不到（池收得慢、`POOL_CLOSE_TIMEOUT` 6 秒比它長）才由宿主結束後的 `PR_SET_PDEATHSIG` 殺領頭、掃描收子孫。
  - 界線：只殺領頭，子孫靠監督行程掃 session，沒有監督行程（直接起宿主、測試）就留著；領頭是 set-user-ID、set-group-ID 或帶 capability 的執行檔時，exec 會清掉這個設定；自己 daemonize（fork 之後原行程退出）的，留下來的不是宿主的直接子行程，不受保護。
  - `panic = "abort"` 只在 release：出貨的宿主在橋的執行緒上 panic 是整個宿主結束；dev 與測試建置是 unwind，只有那條執行緒結束，領頭同樣被殺。
  - 子行程不在宿主那一組裡：終端機的 Ctrl-C、監督行程對宿主那一組送的訊號都打不到它；橋在宿主結束前跑完 `close`、連線的 guard 被 drop，起它的橋執行緒結束時（`PR_SET_PDEATHSIG` 殺領頭），或宿主結束時監督行程掃同 session 的行程時才會收。
- 池的鍵：整份成品（含 `env` 的值）；換了憑證是另一份，`credentialEnv` 的順序與重複不影響。
- 「哪幾個名字是憑證」由 `mcp-host-row-service.ts` 判斷：`env` 裡寫成 `{ credential }` 的名字進 `credentialEnv`，值是修過頭尾的憑證。

### stdio 的包裝

走名字的列（組合模式）由宿主在 `open` 當下、`Server::parse` 之前包（`host/src/mcp/wrap.rs`），所以池的鍵含包過的 `command`／`args`。語意照 `mcp-sandbox.ts` 的兩個包裝（組合模式關著時、前台起動後的試連、`single` 與不帶 `--composition` 的 CLI 仍用那一份）：

- `env`：`stdioHost.parentEnv` 在底、範本的 `env` 疊上去。清單沒有 `stdioHost` 時不疊。`parentEnv` 由啟動器算，CLI 的組合模式由 CLI 自己算（都是 `mcp-sandbox.ts` 的 `mcpStdioHost`）：帶 `--live` 時含兩層 `.env` 的值，清洗後照代理政策疊 `proxyOverlayForChild`，跟對話行程 `hostStdioConnection` 給 stdio server 的父環境一樣（啟動器的 `TMPDIR` 只認行程環境的，不認 `.env` 的）。
- `wrap: "sandbox"`：換成 spawner 的 `--exec`。讀根是 `systemReadable`、`command`、`cwd`、`readable`，寫根是 `writable`；`command` 不能執行的拒絕；宣告的路徑、`command`、`cwd` 先 realpath，包住使用者 home 或 serve 的 home、落在 serve 的 home 底下、不存在的都拒絕（`systemReadable` 裡包住 home 的那一項只是不給）。不是 Linux、沒有 spawner、清單沒有 `stdioHost` 就拒絕，不退回直接起。
- `wrap: "guard"`：換成 spawner 的 `--guard`。不是 Linux、沒有 spawner、清單沒有 `stdioHost`、`command` 不能執行或檔頭不是 `#!`／ELF 時直接起。起動時的提示是前台的 `mcpGuardNotice`。
- 相對的 `readable`／`writable` 照範本的 `cwd` 解，沒寫 `cwd` 照宿主的工作目錄：啟動器 `execve` 成監督行程、監督行程起宿主都不換目錄，所以是啟動 serve 的那個目錄。
- 跟 TS 不同的地方：
  - `--guard` 之後的 `command` 是啟動器解好的絕對路徑，不是設定裡的原字串。
  - 主機事實是啟動時算一次寫進清單的；TS 的包裝每次包都重讀。

## 跟 TS 的差距

- **放棄與恢復**（[#3607](https://github.com/DemianLi/nexus-agent/issues/3607)，[ADR 0009](adr/0009-mcp-open-conversations-recover.md)）：TS 的連線池（單行程 serve）放棄後開著的對話停在舊監督者上，新對話才拿到重開的那一個；沒有手動重連、停用、啟用。宿主在同一份上重起，開著的對話跟著恢復。監督者與錯誤訊息裡 `until the plugin is assembled again`、`assemble the plugin again to reconnect` 兩句仍逐字同 TS；在宿主路徑上，開一條新對話或手動重連都會讓開著的對話恢復。
- stdio 的探活在宿主做（〈橋〉），TS 那一側的 `probeLiveness` 在宿主路徑上沒有作用：它探的是門面的 `listTools`，回 open 當下的清單，不送到 server。
- **session 過期**：兩邊都把帶 session id 的 404 當掉線（TS 是 [#3606](https://github.com/DemianLi/nexus-agent/issues/3606)，`@nexus/mcp-pool` 的 `isSessionExpired`），宿主見〈橋〉。差在認法與訊息：
  TS 的 SDK（`@modelcontextprotocol/client` 2.3.1）不為它關 transport、不叫 `onclose`，所以在呼叫失敗那一側認 `SdkHttpError` 的 `status` 404 加上這一代 transport 有 `sessionId`；這一次呼叫的錯誤是 SDK 的錯誤、帶伺服器回的內容（工具呼叫外面再包一層 `Error calling tool …`），宿主回自己那一句 `session expired (HTTP 404)`。
  dsh 的 mcp-client 只看 `onclose`（`packages/mcp/mcp-client/src/connection.ts:292-294`、`generation.ts:45-48`，`8bd0733`），沒有任何地方認 404 或 session 過期。
- 對話行程那一側的列由 harness 的 `mcp-host-row-service.ts` 產生（`MCP_HOST_ROW_SERVICE`，包 `hostHttpConnection`／`hostStdioConnection`，沒有斜線的 `command` 照 `PATH` 解成絕對路徑）：沒送 `credentialHeaders` 的 HTTP 列，帶任何 header 時在宿主這裡整列拒絕（見〈設定〉）。
- 設定：`approval` 整列拒絕（TS 收下、不放進池的鍵）；`url` 只收 `http:`／`https:`（TS 只要求非空字串）。
- 帶帳號或密碼的網址：宿主解設定時就拒；TS 收下設定，連線時才失敗（Node 的 `fetch` 不收帶帳密的網址）。
- 連線之後的錯誤：TS 的工具呼叫錯誤、`tools/list` 錯誤與重連日誌也遮網址的 query（`withUrlScrubbing`）：query 的整串與每個值（原樣、解碼後）進遮蔽器，同宿主 `secrets()`，只差不到 8 個 code point 的值不收（整串、原樣、解碼後各自算，細節與後果見 `docs/internals/credentials-file.md`〈收集〉）。宿主收 query 值讀碼可見（`config.rs` 的 `secrets()`）；沒量的是宿主每一條錯誤出口是否都過 `scrub`。TS 這邊 resources 的錯誤（`read_mcp_resource`、`list_mcp_resources`）還沒遮。
- `tools/list` 拿不到工具的 `execution.taskSupport`：rmcp 的工具型別沒有這一欄，解析時丟掉。所以 TS 對 `taskSupport: 'required'` 的工具在呼叫前先擋，宿主做不到；
  新協定本來就沒有 `execution`，影響只在舊協定。
- rmcp 把回應解成自己的型別再序列化，認得的形狀會丟掉規格外的欄位：`tools/call` 的結果丟掉內容區塊多出的欄位與不認得的頂層欄位。
  結果裡有不認得的內容區塊型別時，整個結果認不得、原樣交回（`host/tests/mcp.rs` 的 `bridge::規格外的欄位_認得的形狀丟掉_認不得的原樣`）。
  TS 的 SDK 原樣留著。這是 #1827 的 D290 接受的失真。
- 取消：橋不分協定都呼叫 `send_notification` 送 `notifications/cancelled`。HTTP 實測（`host/tests/mcp_conformance.rs`，對官方 server 2.3.1）：舊協定下 server
  收到通知、那則 POST 也被中止；新協定下 server 只看到那則 POST 被中止、沒收到通知。
  TS 的 SDK 在新協定上只中止那一則的 POST 串流、不送通知（`@modelcontextprotocol/client` 2.3.1
  `dist/index.mjs:5363-5366`），舊協定才送。
  stdio 實測（同檔 `stdio_` 開頭的幾支，對官方 server 2.3.1 與單包 SDK 1.32）：新舊協定的 server 都收到通知，`requestId` 是那一次呼叫，
  `reason` 在取消時是 `cancelled`、呼叫逾時是 `request timeout`，工具的中止訊號都觸發。新協定下這則通知的 `params` 沒有 `_meta` 協定封套，官方 server
  照樣收下。TS 的 SDK 在 stdio 上也送通知（transport 沒有 `hasPerRequestStream`，`dist/src-WCy6ifGf.mjs:6169`、`:6193`），但經 `_envelopeOutbound`
  帶上新協定的封套（靜態核過，執行期未驗）。
- 一則回應的上限 16 MiB：TS 的 HTTP 兩條路都不設上限。
- 超過上限只讓那一次呼叫失敗（見〈橋〉），這一點跟 dsh 相同：dsh 的 `lost` 只在 SDK 的 `onclose`
  與工具同步失敗時呼叫（`packages/mcp/mcp-client/src/connection.ts:292-294`、`:304`，`8bd0733`），請求失敗只往外丟（`:380-383`）。
- `server/discover` 沒回的時候（[#3747](https://github.com/DemianLi/nexus-agent/issues/3747)）：
  - 宿主：`connection.rs` 的 `lifecycle()` 是 rmcp 的 `ClientLifecycleMode::Auto`，discover 10 秒沒回就改走 `initialize`，HTTP 與 stdio 一樣。
    10 秒是 rmcp 3.9.0 的私有常數 `DEFAULT_AUTO_DISCOVER_TIMEOUT`（`src/service/client.rs:722`），關不掉。外層上限只有 stdio 有：從起行程到列完工具
    30 秒（`config.rs` 的 `STDIO_STARTUP_TIMEOUT`），HTTP 沒有。
  - TS：`@nexus/mcp-pool` 的 `connection.ts` 用 `versionNegotiation: { mode: 'auto' }`，`connect` 不帶 `timeout`，等 SDK 預設的 60 秒。
    逾時在 HTTP 報錯 `Version negotiation probe timed out`、不退回；在 stdio 退回舊協定（`@modelcontextprotocol/client` 2.3.1 `dist/index.mjs:2430-2435`）。沒有另設外層上限。
  - 所以 discover 要 10 到 60 秒才回的新協定 server，宿主在 10 秒時改走 `initialize`，TS 等到它回、走新協定；那台 server 不收 `initialize` 的話，宿主連不上。
- 監督者的訊息有兩處不逐字：小於 1e-6 或不小於 1e21 的毫秒數，宿主不寫成指數；超過 2^31−1 ms 的延遲，TS 的 `setTimeout` 改成 1 ms，宿主照設定的時間等。
