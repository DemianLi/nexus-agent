# 宿主怎麼連 MCP server

這一頁給改 Rust 宿主 MCP 連線的人。程式在 `harness/native/sandbox-spawner/host/src/`，下面的 Rust 路徑都從那裡算，TypeScript 的路徑從 repo 根目錄算。

管理者怎麼設一列 MCP，見[接一台 MCP server](../operations/plugins.md#接一台-mcp-server)。查狀態、重連、停用的步驟見[處理 MCP 連線問題](../operations/mcp-connections.md)。

## 誰連、什麼時候連

| 誰                                              | 怎麼連                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------- |
| `per-thread` 的對話行程，組合模式關著           | 向宿主的 `mcp/client` `open`，連線在宿主，整台共用                           |
| `per-thread` 的對話行程，組合模式開著           | 只送名字給組合行程，由組合行程向宿主 `open`，見[組合行程代發](#組合行程代發) |
| `per-thread` 的前台，開始聽之後                 | 每一列試連一次，報連不上的，見[起動時的試連](#起動時的試連)                  |
| `single` 的 serve、不帶 `--composition` 的 CLI  | 沒有宿主，TypeScript 自己連                                                  |
| `plugin enable`、`plugin config set` 這類寫入口 | 是另一個行程，不分行程模型都自己連一次，試完就收                             |

`per-thread` 的前台和對話行程啟動時會試組一次。試組只驗設定和組裝，不連線（`mcp-trial-host-bridge.ts`），所以起不來的 server 不會讓那一列掉。

對話行程那一側是 `harness/packages/nexus-plugin-mcp/src/host-pool.ts`。它長得像 SDK 的 `Client`，下游不知道連線在宿主。

### 兩層重連

| 哪一層   | 斷了什麼                 | 怎麼恢復                                                                                          |
| -------- | ------------------------ | ------------------------------------------------------------------------------------------------- |
| 宿主     | 宿主到 MCP server 的連線 | 監督者退避重連。綁定不變，空窗裡的呼叫[先重連](#呼叫時先重連)                                     |
| 對話行程 | 對話行程到宿主的綁定     | 宿主連線回來或下一次呼叫時重新 `open`，同時只有一個。等到這一句話的額度用完，到了算連不上，不送出 |

兩層共用同一份額度（`reconnectWaitMs`，預設 10 秒）。監督行程重起宿主前第一次等 1 秒，每次加倍到 30 秒，宿主活過 60 秒才從 1 秒重算。連續活不到 60 秒時，第五次的等待（16 秒）就超過預設的額度。

已經送出去的呼叫，宿主連線斷了就算 `interrupted`，不重送，因為工具可能已經做了事。

### 藏起工具

只有三種情形藏：停用；`unclosed`；`reconnect.enabled: false` 而監督者停了。斷線和放棄重連不藏，呼叫時會重連。

要藏時，宿主在掛著的 `open` 上推 `{"state":{"hidden":true}}`。對話行程記在 `HostMcpClient.hidden`，主對話每一輪開頭讀一次，那一輪都照它藏，回答到一半不變（[每輪開頭](#每輪開頭)）。啟用時手上有清單就馬上推 `false`，不等連上；`reconnect.enabled: false` 的要等連上。

### 每輪開頭

只有對話行程有：它的宿主門面標了 `lateMount`，CLI 的沒標。一條對話一位負責的（`nexus-plugin-mcp` 的 `rounds.ts`），經 `ToolThread.round` 掛，主對話每一輪開頭叫一次。

1. 還沒連上的每一台各 `open` 一次，一起等，最多 2 秒（`ROUND_WAIT_MS`）。到了不取消，那一次跨輪沿用，每台同時只有一個。晚到的成功下一輪才生效。掛載後 2 秒內開始的第一輪跳過這一步，因為掛載時才剛試過。
2. 開到的先驗工具名，撞名就整台不補、放掉綁定。
3. 定下這一輪每一台的狀態、工具、資源和使用說明。工具清單、執行、提示詞、資源工具和訊息都讀這一份。
4. 狀態跟日誌裡最後講過的不同，就附一則訊息。沒講過的當作可用。

核准規則在掛載失敗時就登記，用名字前綴比，因為之後登記不進去。對話關掉時中止進行中的 `open`，收掉開到的。

訊息是 `user/message`，來源是 `{ "kind": "plugin", "plugin": "mcp-server-state" }`，`additional_kwargs` 帶記號：

```json
{ "nexus_mcp_server_state": { "server": "crm", "state": "available" } }
```

- 一則講一台，同一台以最後一則為準。畫面只讀記號，不讀文字。
- `state` 有四種：`not-connected`（每次提問會再試）、`unavailable`（停用、撞名、本地設定問題）、`available`、`removed`（設定裡沒有這台了）。
- 設定裡一台 MCP 都不剩時，`removed` 由 `harness/apps/harness/src/mcp-removed-notice.ts` 發。
- 失敗原因不進訊息、提示詞和記號，只在伺服器日誌。

## 哪個檔負責什麼

| 檔案                                                  | 負責                                       |
| ----------------------------------------------------- | ------------------------------------------ |
| `mcp/config.rs`                                       | 一台 server 的設定、池的鍵、要遮的秘密     |
| `mcp/connection.rs`                                   | 一代連線：握手、列工具、續傳上限           |
| `mcp/stdio.rs`、`mcp/stderr_tail.rs`                  | stdio 的子行程、stderr 尾段                |
| `mcp/supervisor.rs`                                   | 退避重連                                   |
| `mcp/pool.rs`                                         | 連線池                                     |
| `mcp/bridge.rs`                                       | 跑上面這些的執行緒、每一次請求、重連與重送 |
| `mcp/wait.rs`                                         | 一句話還能等多久重連                       |
| `mcp/service.rs`、`mcp/named.rs`、`mcp/wrap.rs`       | 插件、服務、名字表、包 stdio server        |
| `composition/mcp_port.rs`、`composition/mcp_check.rs` | 組合行程代發、核准檢查                     |
| `wake.rs`、`tls.rs`、`proxy.rs`                       | 叫醒宿主、TLS、代理                        |

測試在 `host/tests/` 的 `mcp*.rs`、`tls*.rs`、`proxy.rs` 和 `host.rs` 的 `calls::mcp`。假 server 在 `host/tests/common/fake_mcp.rs`，`host/examples/fake_mcp_server.rs` 把它包成執行檔。

## 插件與服務

`--plugins` 的一列是 `{ "name": "mcp", "config": {…} }`：

| `config` 的欄位 | 內容                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------ |
| `roots`         | 根憑證的 PEM 檔。沒給、讀不了或空的，插件照樣起來，但要驗 https 憑證的連線在 `open` 時被拒 |
| `proxy`         | 代理政策，見[TLS 與代理](#tls-與代理)                                                      |
| `servers`       | 名字表，`open` 送名字時查它                                                                |
| `credentials`   | 受管憑證檔的路徑                                                                           |
| `stdioHost`     | 包 stdio server 要的主機事實，見[stdio 的包裝](#stdio-的包裝)                              |
| `namesOnly`     | `true` 時只收名字。宿主帶 `--mcp-composition-only` 時一律補成 `true`                       |

插件提供服務 `mcp/client`：

| 方法      | payload                                                                                                           | 塊                                                                                                                    | 收尾                                                |
| --------- | ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| `open`    | `{ server, elicitation?, mustConnect? }` 或 `{ name, elicitation?, mustConnect? }`，`server` 和 `name` 只能給一個 | 清單文件切成的字串塊，再一塊 `{"ready":{"chunks":n,"bytes":b}}`，之後工具要藏或放回來時送 `{"state":{"hidden":bool}}` | 不收尾，一直掛著當綁定，取消或斷線時放掉            |
| `call`    | `{ open, method, params, wait? }`                                                                                 | 結果切成的字串塊                                                                                                      | `{"chunks":n,"bytes":b,"wait"?:{…},"failure"?:{…}}` |
| `control` | `{ server, action }`，`action` 是 `status`、`reconnect`、`disable`、`enable`                                      | 無                                                                                                                    | `[{label, status, attempt, maxAttempts}]`           |
| `probe`   | `{ name, elicitation? }`                                                                                          | 無                                                                                                                    | `{"warning": <原因> 或 null}`，不留綁定             |

- 清單文件是 `{"tools":[…],"instructions":"…","warning":…,"hidden":bool}`。
- `warning` 有值又是 `hidden: true`，就是停用中。沒有清單的其他情形 `hidden` 一律是 `false`，再 `open` 一次就會再連。
- `mustConnect: true` 時要真的連上，連不上就在 `warning` 寫原因。沒給時手上有清單就馬上回。組合行程的試連用它。
- `call` 的 `wait` 是 `{ turn, ms }`：使用者的第幾句、這一句還能等多久重連。收尾的 `wait` 是 `{ leftMs, waitedMs }`。沒給就不等。
- `call` 的 `failure` 是 `{ code, message }`，見[失敗是哪一種](#失敗是哪一種)。有它時沒有塊。server 自己回的錯誤以 `service_error` 收尾，所以 server 寫什麼都變不成這些碼。
- `hidden` 還沒送出去的只留最新的值。
- `call` 的 `open` 是同一條連線上已經送出 `ready` 的綁定，別的連線指不到。
- `call` 的 `method` 只收 `tools/call`、`resources/list`、`resources/templates/list`、`resources/read`。
- 寫了 `failOnStartupError` 的列取用失敗時，`open` 和 `probe` 以服務的錯收尾。
- `control` 和 `probe` 只收前台（`host/calls.rs` 的 `FRONT_ONLY`），帶不帶 `--mcp-composition-only` 都一樣。連線是整台共用的，誰能管由前台的角色決定。對話行程和組合行程叫它們會得到 `denied`，並記進監督行程的稽核。
- `--mcp-composition-only` 擋的是 `open` 和 `call`，前台也叫不到。

### 名字表

`servers` 的一列是 `{ server: <範本>, wrap?: "sandbox" 或 "guard", sandbox?: { readable?, writable? } }`，名字照 `serverName` 的規則。送的人只給名字，就送不進任意的指令、網址或憑證。

- 範本是[設定](#設定)那一列的成品，只差憑證。`connection.headers` 和 `connection.env` 的值可以寫成 `{ credential: <名字>, prefix?: <前綴> }`，`prefix` 只有 header 有。
- 範本不收 `credentialHeaders` 和 `credentialEnv`，哪幾個是憑證由引用決定。
- 憑證在 `open` 當下才代入，只讀受管憑證檔，不讀環境變數。沒寫進檔的憑證，`open` 回的錯會指名它。換了憑證或改了檔，下一次 `open` 就生效。
- 代入後交給同一個 `Server::parse`，所以形狀檢查、遮蔽和池的鍵只有一處。

| 情況                                                                                                   | 結果                                                       |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| `servers` 不是物件，或有名字不合規則                                                                   | 整份設定被拒                                               |
| 一列的範本、`wrap` 或 `sandbox` 寫錯（`sandbox` 只能跟 `wrap: "sandbox"` 一起），或 http 的列帶 `wrap` | 建表時印警告，其他列照常。`open` 這一列回 `service_error`  |
| 包不了沙箱列                                                                                           | `open` 回 `service_error`，訊息是 `servers.<name>：<原因>` |
| 名字不在表裡                                                                                           | `bad_payload`                                              |
| `namesOnly` 時送整列 `server`                                                                          | `bad_payload`                                              |

### 酬載是 JSON 文字

`params`、清單文件和結果都是序列化成的字串，不是框裡的巢狀值。宿主的框有巢狀和大小上限，MCP 的酬載不該受它們限。

- 切塊在 UTF-8 字元的邊界，一塊最多 32 KiB，一步最多四塊。控制字元編成 `\u00XX` 會變 6 倍，這個大小仍放得進一框。
- 拼回時核對塊的序號、塊數和位元組數，對不上就拼不回。
- 一份文字最多 16 MiB，超過就以服務的錯收尾，不送任何塊。
- 物件的鍵照 server 送的順序過橋，因為 `serde_json` 開了 `preserve_order`。

一個插件實體有一座連線池，宿主執行中不改插件設定，所以等於整個宿主一座。橋的日誌寫到 stderr，前綴是 `nexus-host: mcp`。

## 組合行程代發

組合模式下，連線和呼叫由 Rust 組合行程用自己在宿主上的連線發。對話行程（下面叫葉子）沒有連線也沒有呼叫權，只能經橋叫這四個 method：

| method        | payload                                       | 塊                                           | 收尾                                  |
| ------------- | --------------------------------------------- | -------------------------------------------- | ------------------------------------- |
| `mcp_open`    | `{ name, elicitation? }`                      | 清單文件，原樣轉                             | `{ binding, ready: {chunks, bytes} }` |
| `mcp_call`    | `{ binding, method, params, callId?, wait? }` | 結果，原樣轉                                 | 宿主的收尾值，原樣轉                  |
| `mcp_watch`   | `{ binding }`                                 | 工具藏起來或放回來時一塊 `hidden` 或 `shown` | 綁定結束時 `null`                     |
| `mcp_release` | `{ binding }`                                 | 無                                           | `null`                                |

- 多的欄位回 `bad_payload`。`callId` 是發起它的工具呼叫，不轉給宿主，只給核准檢查用。
- `binding` 由組合行程編，只在這條橋上有效，同時最多 32 個。
- `mcp_open` 在宿主送完 `ready` 就收尾。宿主那一次 `open` 留著，`mcp_release` 或葉子斷線才取消。
- 葉子取消一次 `mcp_call` 或 `mcp_open`，宿主那邊對應的呼叫也取消。取消 `mcp_watch` 不會放掉綁定。
- 宿主一塊最多 32 KiB，橋一塊最多 128 KiB。塊不整份緩衝。橋排太多時，組合行程就不再讀宿主，一路擋回 server。葉子 30 秒（`STALL_TIMEOUT`）都不讀時，橋斷線並取消宿主那邊的呼叫。
- 錯誤碼原樣帶宿主的。組合行程沒連上宿主回 `service_error`，宿主那條連線忙回 `busy`，也就是已經有 64 個呼叫在跑，或排著的寫不出去。
- 宿主斷線時所有綁定作廢，還在跑的呼叫各回一次 `service_error`。重連之後不會自動重開綁定。
- 組合行程沒帶 `--host-socket` 時，沒有這四個 method。

葉子那一側的轉接（`harness/apps/harness/src/composition-mcp-bridge.ts`）把錯誤換成插件認得的：

| 發生什麼                           | 換成               | 插件怎麼辦                        |
| ---------------------------------- | ------------------ | --------------------------------- |
| 橋寫不出去、沒連上宿主             | `host_unavailable` | 在這一句話的額度內重試            |
| `busy`、橋暫停收新的               | `busy`             | 5 秒內重試，不扣額度，到了算太忙  |
| 橋斷了、宿主斷線、`mcp_watch` 收尾 | `host_lost`        | 在跑的呼叫不重送，綁定重新 `open` |
| `unknown_method`                   | `host_absent`      | 不重試                            |

### 葉子與名字表從哪裡來

啟動器（`process-launcher.ts`）開了組合模式時，把宿主 `mcp` 那一列多寫三格。沒開時都不寫。

| 欄位          | 內容                                                                      |
| ------------- | ------------------------------------------------------------------------- |
| `servers`     | serve 的清單裡每一列沒停用的 `@nexus/plugin-mcp`（`host-mcp-servers.ts`） |
| `credentials` | `$NEXUS_AGENT_HOME/.credentials.yaml`                                     |
| `stdioHost`   | `mcp-sandbox.ts` 的 `mcpStdioHost` 算的主機事實                           |

- 設定由宿主驗，不在 TypeScript 驗。搬進範本時只動四處：拿掉 `approval`；stdio 的 `sandbox` 移到列上；`command` 照 `PATH`、相對的 `cwd` 照啟動目錄解成絕對路徑；沒寫 `env` 時補 `{}`。
- 同名的列只取第一列。
- stdio 的列一定有 `wrap`。宣告了 `sandbox` 是 `sandbox`，其他是 `guard`。
- 葉子不向沙箱要包裝，沒有宿主就不連線，不會在自己的行程裡起 server。
- 葉子拿不到憑證值和真的網址。讀清單時，`connection.url` 就換成 `https://url-held-by-the-host.invalid/`（`withMcpUrlsHeldByHost`）。不合格的網址換成照樣不合格的值，所以設定錯誤的判斷不變。讀檔和解析的那一刻，原文還在行程裡。

### 起動時的試連

前台開始聽之後，要報出連不上的 server。組合模式關著時，前台用自己的連線 `open` 一次再放掉。組合模式開著時，前台叫不了 `open`，改叫只收前台的 `probe{name, elicitation: true}`，跟對話用同一份連線（`per-thread-mcp-report.ts`）。

- `warning` 是字串，或宿主回錯時，照宿主的文字印。
- 宿主還沒連上或斷了，等下一次就緒再問。serve 停止時中止。
- 宿主回 `unknown_method` 或 `denied`，代表它的版本比 serve 舊，只印一行說試連做不了。
- 前台會先用自己的沙箱包裝包一次，包不起來的在前台就報掉。

控制面還有 `mcp-probe`（`composition/mcp_probe.rs`），前台不送它。

### 核准檢查

組合行程同時帶 `--session-log-root` 和 `--mcp-approval` 時，轉 `mcp_call` 之前先查有沒有人核准（`composition/mcp_check.rs`）。啟動器在這三件事都成立時才給 `--mcp-approval`：`per-thread` 加組合模式、解得出會話日誌的位置、啟動時 `session-persistence` 那一列有掛上。跟 `--agent-loop` 選哪一種無關。

不查的情況：沒開會話日誌、macOS 原生 serve、CLI、`single`。

啟動之後才改日誌設定時：

- 關掉日誌：新對話不寫日誌，要核准的呼叫會被拒。重啟就好。
- 打開日誌：重啟之後才開始查。

**不用核准就放行的**：server 設了 `default: allow`、工具原名在 `exempt`，以及三個 `resources/` 方法。`tools/call` 以外的其他方法一律拒。

**其他 `tools/call` 要有一顆核准**，由兩樣東西合起來：

1. 監督行程交來的回條，代表人按了允許，帶中斷的 `id`。
2. 葉子寫進會話日誌、同一個 `id` 的 `approval/asked`，工具名和 `callId` 要跟這次呼叫相同。

兩樣誰先到都可以。組合行程不看葉子交的閘門規則，也不看 `approval_judge` 的結果。工具名的換算兩邊共用 `mcp-tool-name-vectors.json`。

細則：

- 一顆核准綁住第一次用它的工具名和 `arguments` 原文。同一次呼叫的反問後續、換綁定重送照放，內容換了就拒。
- 同一個 `id` 的兩行 `approval/asked` 內容不同時，那顆作廢。
- 不是整台放行的 server，`params` 有下面任何一種就拒，`exempt` 的工具也一樣：不是物件、沒有字串 `name`、任何一層有重複的鍵、頂層有 `name`、`arguments`、`inputResponses`、`requestState` 以外的鍵（大小寫不同也算）、有 `arguments` 卻不是物件。沒給 `arguments` 照收。
- `approval/decided` 不是回條。它的 `outcome` 不是 `allowed-once` 時，同 `id` 還沒配上回條的 `asked` 失效。之後只來回條仍然拒，回條來之前同樣的內容再問一次才重新算。已經配上回條的不受影響。
- 同一個 `serverName` 寫了兩列時，組合行程照最嚴的判，對話行程只掛第一列。第一列放行、第二列要問時，那台的呼叫會被拒。兩列都要問時，`exempt` 只留兩邊都有的工具。啟動時會警告「同一個 serverName 不能掛兩次」。拿掉多的那列就好。
- 核准設定照 serve 啟動時的 `approval`，改了要重啟。寫法認不得時當成全部都要問。
- 回條和還沒等到回條的 `asked` 各留 256 顆，葉子斷線時全部清掉。

  | 滿了之後 | 依序丟                          |
  | -------- | ------------------------------- |
  | 回條     | 不是 MCP 工具的、用過的、最舊的 |
  | `asked`  | 不是 MCP 工具的或失效的、最舊的 |

  所以背景子代理被自動回絕的詢問，擠不掉還在等人回答的那顆。256 顆 `asked` 全是還在等人的 MCP 詢問時，最舊的會被擠掉，那一次就算人核准也會被拒。

- 拒絕回 `service_error`，葉子不重送。訊息講原因，不帶參數。stderr 記一行「拒絕 mcp_call」。
- 葉子接回核准之前先把會話日誌寫出去，所以 `asked` 會在 `mcp_call` 之前到。寫不出去只記警告，照樣接回。
- `callId` 沒送到時，要問的工具即使人核准過也會被拒。空字串、太長、有落單代理對、不是字串都算。

#### 仍擋不住的

被攻破的葉子仍然做得到：

1. 寫假的詢問說明，或給人看的參數跟實際送出的不同。
2. 畫面上問工具 A，日誌的 `approval/asked` 寫工具 B，人按核准後送 B。
3. 公開工具名相同時，拿一支的核准送另一支。例如 server `a` 的 `b__c` 和 server `a__b` 的 `c`。同一台 server 也會撞：`x.y` 的公開名帶雜湊，另一支工具的名字可能剛好就是它。`approval/asked` 只有公開名，分不出來。
4. 把核准過的同一個呼叫重送任意次。`langgraph` 的前景子代理會合法重跑做完的呼叫，所以不能一有結果就把核准用掉。
5. 送別的插件判成拒絕的呼叫，條件是那次呼叫不用核准，或有對得上的核准。
6. 不經 MCP，自己執行工具本體。
7. 在核准過的呼叫上自己填反問的回答。`inputResponses` 不在綁定裡。

## 橋

連線池、監督者和每一次請求跑在自己的執行緒 `nexus-host-mcp`（tokio current_thread）。宿主送命令不會卡。結果放進收件匣，再寫一個位元組到管道叫醒宿主（`wake.rs`）。管道是非阻塞的，滿了也不卡。

請求送到當下活著的那一代。執行的期限是 `toolCallTimeoutMs`，重送時兩次共用同一個期限，等重連的時間不算在內。HTTP 每送一次另加一段[建立連線的期限](#呼叫時先重連)（`Server::reply_timeout`）：reqwest 不說連線哪一刻建立好，整段加上去，連不上的才一定先以連不上結束，建立連線花掉的時間也不會吃掉執行的。逾時只由宿主判：對話行程那一側的計時多留兩份等重連的額度（一份等重連，一份給兩次建立連線）和 10 秒，只防宿主卡死。

### 呼叫時先重連

沒有活著的一代時（斷線、放棄、判了斷線還沒收掉），請求先要一條連線（`Shared::reconnected`），連上才送。

- 監督者跳過退避和[定時再試](#放棄之後再試)的等待，馬上試。離上一次嘗試結束至少隔 1 秒。
- 已經有一次嘗試在跑就等它，不中止。重試次數照算。全部的呼叫等同一次。
- 停用、`unclosed`、`reconnect.enabled: false` 或池在關時，馬上回，不等。
- 等待中取消，請求不送出。等不到就回，背景照規則繼續連。

使用者的一句話在一份綁定上共用一份額度（`mcp/wait.rs`）。同時在等的只算一次，用光之後同一句不再等，已經連上的照樣執行。哪一句由對話行程數（`sentence.ts`）：只數人送出的話和插話。對話行程與宿主各記一份，以剩得少的為準，所以宿主重起過也不會多給。

送出前先對照這一代的清單，工具不在就不送。

HTTP 建立連線（解名字、TCP、代理的隧道、TLS）的期限是 `reconnectWaitMs` 與 `toolCallTimeoutMs` 裡較小的那個的一半，最少 1 秒（`Server::dial_timeout`）。額度取一半，是為了連得到主機卻沒人回應時，還有額度重連一次。工具時限取一半，是為了不讓逾時晚報太多。

### 重送

只有確定沒執行的才重送，換到另一代，只送一次。重送在宿主裡做，不會再請人核准。

| 發生什麼                                          | 重送                 |
| ------------------------------------------------- | -------------------- |
| 建立連線就失敗：被拒、解不了名字、TLS、連線逾時   | 是，先把那一代判掉線 |
| 帶 session id 的請求收到 404                      | 是，先把那一代判掉線 |
| 跟著轉址走，轉去的地方連不上                      | 否                   |
| 301、302、303 之後的 404                          | 否                   |
| 送出後斷線、5xx、逾時、stdio 寫不進去、分不出來的 | 否                   |
| server 回了，但結果太大或解不開                   | 否                   |
| server 回的錯誤：`isError`、JSON-RPC 錯誤、4xx    | 否，照原文           |

照樣跟轉址，`/mcp` 轉到 `/mcp/` 的 server 才連得上。轉走的那一站已經收下請求，所以之後連不上一律不重送。307、308 是原樣重送到新位置，那裡回的 404 仍算 session 過期；301、302、303 會把 `POST` 改成 `GET`，前一站可能已經做完，之後的 404 不算。走過哪些轉址由 `tls.rs` 的 `watch_redirects` 逐次請求記。

每個呼叫只看自己的回應。判了掉線的那一代馬上不收新的請求，重連也馬上開始。HTTP 的那一代在背景留著（`pool.rs` 的 `linger`），等已經送出去的呼叫都有結論才收：

- 撞到 404 的各自重送，真的在執行的等自己的結果。
- 最多等 `toolCallTimeoutMs` 加建立連線的期限再加 1 秒，所以每個呼叫不是有回應，就是自己逾時。
- 停用或關池時馬上收，還沒有結論的算 `interrupted`。還在建立連線的也算，因為分不出送出了沒。
- 這段時間同一台有新舊兩代。HTTP 沒有子行程，不要緊；stdio 不留，先收再起。
- 這樣留著的一代 5 秒內收不掉時只記一行錯誤，不判 `unclosed`。

反問第二輪以後的請求（`params` 帶 `inputResponses` 或 `requestState`）不重連也不重送，斷線算 `interrupted`，因為前一輪可能已經做了事。

### 失敗是哪一種

| `failure.code` | 意思                               | 工具結果的錯誤碼      |
| -------------- | ---------------------------------- | --------------------- |
| `unreachable`  | 沒有連線，確定沒執行               | `MCP_UNREACHABLE`     |
| `interrupted`  | 送出後斷線或分不出來，可能已經執行 | `MCP_INTERRUPTED`     |
| `timeout`      | 超過期限，可能還在執行             | `MCP_TIMEOUT`         |
| `unusable`     | 已經執行，結果不能用               | `MCP_RESULT_UNUSABLE` |
| `tool_gone`    | 這一代沒有這個工具，沒送出         | `MCP_TOOL_GONE`       |
| `disabled`     | 停用中，沒送出                     | `MCP_DISABLED`        |

對話行程另外自己判三種：等不到宿主是 `unreachable`，送出後宿主連線斷了是 `interrupted`，太忙是 `busy`（`MCP_BUSY`）。文字寫在 `harness/packages/nexus-mcp-pool/src/call-failure.ts`：第一行中文給使用者，後面英文給模型。網頁只在碼屬於這幾種時單獨顯示第一行（`web/src/features/tool/mcp-failure.ts`）。

### 一次失敗算不算掉線

| 發生什麼                               | 掉線                                 | 這一次的錯                                                                               |
| -------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------- |
| server 回非 2xx（下面的 404 除外）     | 否                                   | 原本的錯                                                                                 |
| 建立連線就失敗（跟著轉址走之後的除外） | 是                                   | 原本的錯，先重送一次                                                                     |
| 逾時                                   | 否，但 stdio 會[探活](#stdio-的探活) | 逾時                                                                                     |
| 一則回應超過 16 MiB                    | 否                                   | `response exceeded the size limit of 16 MiB — this call failed; the connection stays up` |
| SSE 在最後的回應之前斷掉               | 否                                   | `response stream closed before its final response`                                       |
| 帶 session id 的請求收到 404           | 是                                   | `session expired (HTTP 404)`，先重送一次                                                 |
| transport 關了                         | 是                                   | 原本的錯                                                                                 |

### stdio 的探活

stdio 的請求逾時、被取消或送不出去（`Broken pipe` 之類）之後，橋在背景對同一代送一次 `tools/list`，最多等 `livenessTimeoutMs`，不擋原本那次請求。

- 兩種情況算卡死：等滿還沒回應；或這一則也送不出去，而再等 300 ms（`EOF_GRACE`）transport 還開著。記 `<label>: server stopped responding; restarting it`，然後照掉線處理。任何回應都算活著，錯誤也算。
- 那 300 ms 留給正常的當機：`Broken pipe` 可能比 stdout 的 EOF 早一步。EOF 到了就照掉線走，日誌帶 stderr 尾段。
- 同一代同時只探一個。判卡死時那一代已經換掉，就不理。
- HTTP 不探。它沒有子行程可收，重連也救不了對端。
- TypeScript 那份（`single`）的探活只認逾時，送不出去不算。
- 連線整台共用，所以一條對話的逾時或送不出去可能重起 server，別的對話正在跑的呼叫會收到連線關閉。

server 連 stdin 都不讀、管線積滿時，rmcp 的逾時回不來，因為它要先把取消通知寫進 stdin。所以另外有兩層：

- 每次請求外面再套同一個期限加 500 ms（`OUTER_GRACE`）。
- 收一代時，服務迴圈 300 ms（`LOOP_STOP_GRACE`）內沒停，就直接收子行程，管線斷了迴圈跟著停。

取消時先起探活再送通知，也是因為通知可能寫不進去。

### 回應超過上限

SSE 超限和中途斷線，rmcp 都回 `TransportClosed`。`connection.rs` 包了一層 client，超限時記下請求編號，之後才分得出來。JSON 超限靠比對錯誤裡的固定字樣和 16 MiB 的數字。rmcp 改了字，測試會紅。

`tools/list` 有一頁超過時，那台連不上，原因寫 `response exceeded the size limit` 或 `exceeded the maximum size`。

HTTP 非 2xx 的主體另有 64 KiB 的上限，由 rmcp 固定。超過時照 rmcp 的原文回，裡面沒有狀態碼。

有三處認不出是超限：

- 握手的回應超過。SSE 的錯是 `connection closed: discover response`，舊協定是 `discover and legacy initialize both failed`。新協定的 JSON 認得出來。
- 續傳的 GET 串流上超過，回的是串流中途斷掉。
- server 主動推的串流上超過，沒有任何紀錄。

### session 過期

舊協定的 server 重啟後會忘掉 session，之後每次呼叫都是 404。rmcp 不會因此關 transport，所以橋自己認：把錯誤下轉型成 `StreamableHttpError::SessionExpired`，認型別不認字。

- 通知的是送出那次呼叫的那一代。換代之後才回來的舊錯誤打不到新一代，同一代撞幾次也只換一次。
- 重連照監督者的退避和放棄。rmcp 自己的重新初始化關著，因為它會繞過退避、放棄和日誌。
- 沒帶 session id 的 404 不算。新協定沒有 session，不會遇到。
- 升級 rmcp 時要重看這個下轉型。`host/tests/mcp.rs` 有一條測試守著。

### 送回之前先遮

| 內容                             | 走哪裡                |
| -------------------------------- | --------------------- |
| 結果和 resources，包含 `isError` | `outgoing`            |
| 工具清單                         | `outgoing_tools`      |
| instructions                     | `Shared::redact_text` |
| 錯誤                             | `Shared::scrub`       |

物件的鍵、工具的 `name`、值是字串的 `uri` 和 `uriTemplate` 不遮，遮了就叫不動。規則見[受管憑證檔](credentials-file.md)的〈MCP 憑證值的遮蔽〉。

## 設定

`open` 的 `server` 是一個物件，由 `Server::parse` 解。這是 TypeScript 代入憑證、算好環境之後的成品，跟管理者寫的那一列不完全一樣。不認得的欄位整列拒絕，錯誤只講欄位名，不帶值。

| 欄位                  | 內容                                                                                                                            |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `serverName`          | 必填，1 到 32 個 `[A-Za-z0-9_-]`                                                                                                |
| `connection`          | 必填，HTTP 或 stdio，見下面兩張表                                                                                               |
| `toolCallTimeoutMs`   | 正整數，預設 60000                                                                                                              |
| `reconnectWaitMs`     | 正整數，不大於 2^31−1，預設 10000。宿主只拿它（和 `toolCallTimeoutMs`）算 HTTP 建立連線的期限，額度由每次 `call` 的 `wait` 帶   |
| `connectTimeoutMs`    | 正整數，不大於 2^31−1，預設 30000。stdio 照收但不用                                                                             |
| `livenessTimeoutMs`   | 正整數，不大於 2^31−1，預設 15000。HTTP 照收但不用                                                                              |
| `failOnStartupError`  | 預設 `false`                                                                                                                    |
| `maxInstructionBytes` | 正整數，預設 32768                                                                                                              |
| `reconnect`           | `{ enabled?, initialDelayMs?, maxDelayMs?, maxAttempts? }`，預設 `true`、500、30000、10。`initialDelayMs` 不能大於 `maxDelayMs` |
| `elicitation`         | 預設 `true`                                                                                                                     |

沒寫上限的正整數，上限是 2^53−1。`60000.0` 也收。`approval` 不經宿主，寫了就拒絕。

HTTP 的 `connection`：

| 欄位                | 內容                                     |
| ------------------- | ---------------------------------------- |
| `transport`         | `http`                                   |
| `url`               | 只收 `http:` 和 `https:`，不能帶帳號密碼 |
| `headers`           | 名字到字串。憑證引用物件整列拒絕         |
| `credentialHeaders` | header 名到 prefix，標出哪幾個值來自憑證 |

- `headers` 不是空的時候，`credentialHeaders` 一定要在，沒有憑證就給 `{}`。漏送會連不上，而不是憑證靜靜沒被遮。
- `headers` 裡的 `authorization` 和 `proxy-authorization` 一定要列進去。
- 每個名字不分大小寫，在 `headers` 裡剛好對到一個。值要以 prefix 開頭，後面那一段要過 `check_value`：至少 8 個字、頭尾沒有空白、沒有 header 不能放的字元。

stdio 的 `connection`：

| 欄位            | 內容                                                                                   |
| --------------- | -------------------------------------------------------------------------------------- |
| `transport`     | `stdio`                                                                                |
| `command`       | 必填，絕對路徑，不能含 NUL。包過沙箱的是包裝程式                                       |
| `args`          | 字串陣列，預設空。每個都不能含 NUL                                                     |
| `cwd`           | 絕對路徑，不能含 NUL，省略就用宿主的工作目錄                                           |
| `env`           | 必填，子行程的整份環境。宿主不加自己的。名字和值都不能含 NUL，名字也不能是空的或含 `=` |
| `credentialEnv` | 必填，`env` 裡值來自憑證的名字，沒有就給 `[]`。值要過 `check_value`                    |

宿主抓不到「送了 `[]` 但其實有憑證」。

這些成品由 `harness/apps/harness/src/mcp-host-row-service.ts` 產生。它把沒有斜線的 `command` 照 `PATH` 解成絕對路徑，把 `env` 裡寫成 `{ credential }` 的名字放進 `credentialEnv`。直接寫成字串的 `Authorization` 和 `Proxy-Authorization` 也當成憑證，判斷在 `@nexus/plugin-mcp` 的 `hostHeaders`。

### 哪些值會被遮

- HTTP：`credentialHeaders` 標的 header，整個值和 prefix 後面那一段都收。授權用的 header 另收 scheme 後面那一段。
- HTTP：網址 query 的整串，和每個值的原樣與解碼後。宿主分不出 query 的哪個值是憑證，所以全部收。代價是字面值也可能在成功的結果裡被遮。
- stdio：只有 `credentialEnv` 標的值。`PATH`、`HOME` 這類不收，成功的結果才不會被遮壞。
- 代理的帳密。

出現在送回對話行程的文字裡時，換成 `[redacted]`。收集的入口只有 `Redactor::new`。每個值連同百分號、form 和 JSON 跳脫的形式一起比對。8 個字以上的在所有輸出都遮，更短的只遮錯誤和診斷。`Server` 和 `Redactor` 的 `Debug` 也不印這些值。

## 一代連線

一代是一次連上到斷掉。握手、`tools/list` 分頁走完、指引沒有超過上限，三步都過才算連上。

- **協定版本**：先試新協定 `server/discover`，對方是舊協定就退回 `initialize`。握手報的身分是 `@nexus/plugin-mcp`，不宣告 client 能力。新協定又開了 `elicitation` 時，`tools/call` 在 `_meta` 帶反問能力。
- **列工具**：同一個 cursor 再出現就停，沒有名字的工具略過。
- **指引**：去掉結尾空白，加上 `### MCP server: <name>` 標頭之後，超過 `maxInstructionBytes` 就連不上。全空白當沒有。
- **大小**：一則回應最多 16 MiB，JSON 和 SSE 的一個事件都一樣。巢狀最多 128 層。
- **錯誤**：網址不帶 query，秘密換成 `[redacted]`。
- **收線**：server 有 session 時，rmcp 送 `DELETE` 刪掉它。宿主正常結束時也會送。
- **啟動期限**：一次嘗試從開始到列完工具有上限，到了算這次失敗，照監督者退避與放棄。stdio 從起行程算起固定 30 秒，逾時殺掉子行程。HTTP 照那一列的 `connectTimeoutMs`（預設 30000），逾時放掉那條連線。

HTTP server 接了連線卻不回時（什麼都不回、回了標頭但本文不結束、`tools/list` 不回），每一次嘗試到期限就失敗。對方恢復正常後，下一次嘗試就連得上，舊的連線斷不斷都一樣。rmcp 3.9.0 在握手階段不看取消訊號，丟掉嘗試不會放掉連線，所以 `connection.rs` 自己把放棄的訊號交給 HTTP 客戶端（`Abandoned`）。

### HTTP 不留閒置連線

server 收掉閒置連線時，剛好送在上面的呼叫會失敗，又不能重送。所以客戶端不留閒置連線，代價是每次請求都重建 TCP、TLS 和代理隧道。

有 session 的舊協定 server 開多台時，前面的分流要讓同一個 session 固定到同一台。沒設的話，請求會落到不認得 session 的那一台，回 404，宿主就判掉線重連。

### SSE 續傳

rmcp 的重試關著，掉線重連交給監督者。SSE 續傳例外：server 給過 event id，rmcp 會用 `GET` 帶 `Last-Event-ID` 接回去，不看重試設定。`connection.rs` 替每條串流加上限：

- 最多接 10 次（`MAX_RESUMES`），有進展也不歸零。
- 中途斷線時第一次馬上接，之後每次隔 1 秒，不看 server 給的 `retry:`。
- server 正常收尾時，先等 `retry:`，第二次起再多等 1 秒。rmcp 用掉 `retry:` 就丟，所以 server 每一段都要重給才接得下去。只在開頭給一次的，第二次收尾就失敗。
- 到了上限，那次呼叫回 `response stream closed before its final response`，不重送。
- 舊協定有 session 時，另外那條沒有對應請求的串流也一樣，整代最多重開 10 次。之後 server 從這條送的訊息收不到。把呼叫的答案從這條送的 server，之後的呼叫都會逾時。

## 監督者

- **退避**：第一次等 `initialDelayMs`，每次加倍，上限 `maxDelayMs`。同一次中斷最多 `maxAttempts` 次，超過就放棄。連上後撐過 `maxDelayMs` 才掉線，次數歸零。
- `reconnect.enabled: false` 時，第一次失敗或掉線就停。
- `failOnStartupError: true` 的列第一次就失敗時停下，不在背景重試，監督者也不記原因；原因只回給還在等的取用。管理者按重連起的那一輪照 `reconnect` 重試，失敗照記。
- 進度和放棄寫進日誌，例如 `connection lost; reconnecting in 500ms (attempt 1/10)`。

### 收線的期限

| 名稱                       | 值     | 管什麼                 |
| -------------------------- | ------ | ---------------------- |
| `REAP_BUDGET`              | 4.5 秒 | stdio 子行程的收線梯度 |
| `GENERATION_CLOSE_TIMEOUT` | 5 秒   | 收一代                 |
| `CLOSE_WAIT`               | 5.5 秒 | 宿主結束前等橋收完     |
| `POOL_CLOSE_TIMEOUT`       | 6 秒   | 關池、停單份           |

順序由編譯期斷言守著。監督行程預設的 eof grace 也是 6 秒，要比 `CLOSE_WAIT` 長，這一條只寫在註解。

- 一代 5 秒內收不完，就停止重連，寧可停下也不讓兩代同時活著。HTTP 判了掉線、在背景[留著等回應](#重送)的那一代除外。
- 關池或停單份逾時，只是不再等。停止訊號已經送出，任務沒有被取消。
- 池收得慢時，宿主會先放行結束，剩下的由 `PR_SET_PDEATHSIG` 和監督行程的掃描收。
- 已經開始的主機名解析會讓橋晚結束，所以連線都收完了也可能等滿 5.5 秒、記一行錯誤。
- 沒收完的由 `Pool::close` 記一行，帶出是哪幾份。`Bridge` 丟掉時會把收件匣裡剩下的日誌寫到 stderr。
- 橋沒在 `CLOSE_WAIT` 內收完，只在 stderr 記一行，宿主的結束碼不變。
- 關池時同時收每一份，包含被取代的和還在連第一次的，不等卡住的握手。
- 4.5 秒的預算不含「等 rmcp 服務迴圈結束」。那一段卡住時，5 秒到了的錯誤訊息分不出卡在哪一段。

`Bridge` 的 `Drop` 會阻塞。宿主迴圈還在跑時不要丟它，也不能在橋自己的執行緒裡丟，會自己等自己。

## 連線池

**一份設定一份連線**，整個池共用。鍵是整份設定，加上實際的 elicitation 旗標（`open` 帶的，而且那一列沒關）。

- 鍵先填好預設值，數字當浮點數，物件的鍵排序。所以省略欄位跟寫出預設值、`500` 跟 `500.0` 都是同一份。`headers` 寫空物件跟沒寫是兩份。
- 鍵包含憑證的值。換了憑證就是另一份。`credentialEnv` 也算在鍵裡，順序和重複不影響。`credentialHeaders` 是空的跟沒給一樣。
- **池不回收**。不數使用者，舊的留到池關。stdio 每組「憑證和 server」各有一個常駐子行程，換了憑證之後，舊的帶著舊值繼續跑。

### 取用等多久

- 建立或重起那一份的取用，和其他取用，都最多等 5 秒。
- 到期或第一次失敗時，寫了 `failOnStartupError` 的回錯，沒寫的把錯誤放在 `warning` 照樣回。
- 到期還在連的那一份留著，在背景繼續連。
- 寫了 `failOnStartupError`、在期限內就失敗的，從表裡拿掉並收掉，但留在關池的清單裡。反覆取用連不上的 server，這個清單會一直變長。
- 手上有最近一代的清單時，`open` 馬上回那一份，不等連線、不帶 `warning`，連線在背景繼續；寫了 `failOnStartupError` 的也一樣。`reconnect.enabled: false` 的只有斷線空窗才這樣。
- 還沒連上過、正在等下一次重試時，`open` 催一次：馬上連（離上一次結束至少 1 秒），那一次失敗就帶 `warning` 回，不等下一次，也不重算次數。已經在連的那一次算數。寫了 `failOnStartupError` 的不催。
- `probe` 和帶 `mustConnect` 的 `open` 要真的連上，斷線時最多再等 5 秒。
- 放棄之後再取用，在同一份上重起監督者，重新算次數；寫了 `failOnStartupError` 的，這一輪第一次失敗就停。呼叫時的重連不算取用，只多試，不重算次數。握著這一份的綁定跟著恢復。例外是 stdio 正在[再試](#放棄之後再試)：等那一次的結果，不收掉快起好的行程。那一次失敗就照第一次失敗處理，不另起一輪。

### 放棄之後再試

監督者停了之後（次數用完，或 `failOnStartupError` 的列第一次就失敗），只要還有綁定握著這一份，宿主就每隔 `maxDelayMs`（低於 1 秒當 1 秒）再試一次。呼叫時會[先重連](#呼叫時先重連)，這裡管的是沒有人呼叫的時候。

- 每次只連一次，不走退避。間隔從上一次結束算起。
- 試的期間狀態仍是 `gave-up`，連上才變，之後掉線照平常的退避走。
- 計時在 `pool.rs` 的 `control_loop`，一份一個，開著幾條對話都一樣多。
- 開的時候拿到清單的對話才握著綁定。斷線空窗裡開的拿到最近一代的清單，也握著。取用回錯或帶 `warning` 的沒拿到，會放掉綁定；對話行程閒置被收掉也會放掉。放掉的都不算。
- 沒有綁定、也沒有呼叫在等連線時不連，等下一次到期再看。池不回收，換過憑證留下的舊份才不會一直連。`probe` 不算綁定。
- 停用、`unclosed`、`reconnect.enabled: false` 不試。
- 失敗不記日誌，stdio 的 stderr 尾段也不記。最後一次的原因留在記憶體裡（`Shared::last_failure`），連上就清掉。連上記一行 `reconnected`。
- 憑證被拒（401、403）分不出來，照樣會試。
- 管理者按重連時，stdio 正在試的那一次要先收完才起新的，最久 30 秒。

### 狀態與控制

狀態有 `connecting`、`reconnecting`（這兩個帶第幾次）、`connected`、`gave-up`、`unclosed`、`disabled`。`control` 對池裡叫這個 `serverName` 的每一份做。池裡沒有這個名字時，`status` 回空陣列，其他三個回錯。

| 動作        | 做什麼                                                                                              | 什麼時候回錯       |
| ----------- | --------------------------------------------------------------------------------------------------- | ------------------ |
| `reconnect` | 換一個新的監督者，次數重算，`failOnStartupError` 的列也照 `reconnect` 重試                          | 停用中、`unclosed` |
| `disable`   | 馬上不能呼叫，工具藏起來，連線在背景收                                                              | 池在關             |
| `enable`    | 起新的監督者。手上有清單就馬上放回工具，不等連上；`reconnect.enabled: false` 的等連上。沒停用的不動 | `unclosed`         |

- 停用只在記憶體裡，宿主重起就沒了。
- 停用中的那一份取用時照樣交出，不會啟用它。
- 控制只作用在表裡現在的連線。之後用新設定建的那一份不受影響。
- `unclosed` 是有一代 5 秒內確認不了收線。它的工具藏起來，之後的取用另建一份，停用中的除外。
- 同一份同時最多一個監督者，上一個結束才起下一個。stdio 被丟下的嘗試，要等它收完才起下一個。

## 啟用中的 AsyncLocalStorage

對話行程裡同時啟用的 `AsyncLocalStorage` 不要超過 12 個。Node 22 每建一個 promise，都要把所有啟用中的 store 帶過去。超過 13 個之後，每次 `await` 的代價大約加倍。store 用過一次 `run` 或 `enterWith` 就算啟用，行程結束前不會退。

要多帶一份跟著 async 走的值時，先併進現有的 store（`model-call-scope.ts` 的 `frames`、`channels.ts` 的 `channels`），能用參數就用參數。

`single` 的 serve 已經超過這個數。有些 store 每組 agent 或每條對話各開一個，所以對話越多，啟用的越多。

經宿主連線池的 `per-thread`，每輪 CPU 比 `single` 多一點，因為每個對話行程要各自編譯同一批熱函式。量測和容許的上限在 `harness/apps/harness/src/measure/mcp-pool-post.ts`。

## TLS 與代理

- 只信 `roots` 指的 PEM 檔，不讀系統的信任庫。密碼學實作固定用 ring。
- HTTP 客戶端一律用 `tls::http_client` 建，TLS 和代理的設定才會生效。
- 沒設 `roots` 或它不能用時，https 的 server、走 https 代理的 http server 都在 `open` 時被拒，錯誤會說是沒設還是壞了。其他 http 和 stdio 不受影響。
- 測試擋不到「除了設定的根，又信了系統的信任庫」，因為測試的 CA 在哪裡都不受信任。這種退化只靠掃原始碼擋。
- 代理政策 `{ httpProxy?, httpsProxy?, noProxy? }` 由呼叫端解析好交進來。宿主不讀環境變數，環境的 `NO_PROXY` 也不會讓請求繞過它。只收 `http:` 和 `https:` 的代理，不收 SOCKS。
- 迴圈位址一律直連。`noProxy` 只比主機名和 port，開頭的 `.` 和 `*.` 一樣，`*` 放行全部，不比 CIDR。
- 兩邊的比對規則跑同一份 `proxy-vectors.json`。
- 代理網址帶帳密時送 `Proxy-Authorization`。代理拒絕時，錯誤不帶帳密。

## stdio

用 `std::process::Command` 起行程，清掉環境，只放 `env` 那一份。stdin 和 stdout 接成非阻塞管線交給 rmcp。

`args` 和 `env` 在主機上看得到：同一台主機的其他使用者看得到 `args`，同一個 uid 的看得到整份環境。憑證不要放進 `args`。

一行超過 16 MiB 時，rmcp 丟掉那一行，連線不斷，那次呼叫會等到逾時。

### stderr 尾段

stderr 一直讀走，所以 server 不會因為寫太多而卡住。只留最後 20 行、最多 4 KiB。

- `env` 的每個值和 `args` 的每個參數，8 個字以上的換成 `***`。先遮後截，不會留下半截。
- 尾段只寫進伺服器日誌，在連不上或 server 自己斷掉時。回給對話行程的錯誤不帶尾段，模型看不到。
- server 自己從設定檔讀進來的秘密遮不到。

TypeScript 自己連的那條路用同一套規則，兩邊跑 `credentials-vectors.json` 的 `stderrTail[]`。

### 收線

1. 關掉 stdin，等領頭自己結束，最多 2 秒。
2. 對整組送 SIGTERM，等領頭最多 2 秒。
3. 對整組送 SIGKILL，等領頭最多 0.5 秒。等不到就記一行錯誤，由另一條執行緒收屍。

兩段等待都只看領頭。領頭一結束，組裡剩下的子孫立刻收到 SIGKILL，沒有收尾的機會。

查不到領頭的狀態時，只殺領頭，不對整組送訊號，因為那個組的編號可能已經被別的行程用了。

四種情況不走梯度，直接 SIGKILL，server 沒有機會清理暫存：stdio 握手完成前就被丟下的（例如 30 秒啟動逾時）、監督者 5 秒到了放手的、沒走 `close` 就被丟下的、關池逾時放手的，而且橋的執行環境正在拆掉。這是取捨，讓關橋的時間有上限。

宿主的兩個選用參數給不經監督行程起宿主的情況用：

| 參數                  | 誰帶                                     | 做什麼                                                  |
| --------------------- | ---------------------------------------- | ------------------------------------------------------- |
| `--mcp-groups-file`   | CLI 的 `--composition`、macOS 原生 serve | 把還沒收屍的領頭 pid 寫進檔，宿主卡住時由起它的那一邊收 |
| `--mcp-stop-grace-ms` | macOS 原生 serve                         | 把前兩段的 2 秒縮短                                     |

### 行程群組與 session

子行程自成一個行程群組，但留在宿主的 session，不自己開。這樣收線能收整組（`npx` 底下的 `node` 也收得到），宿主死掉時監督行程也掃得到。

| 情況                                     | 收得到嗎                                                                                                                                                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 同一組的子孫                             | 收得到                                                                                                                                                                                                        |
| 子孫換了組，沒換 session                 | 正常收線收不到。宿主死掉時，監督行程掃得到                                                                                                                                                                    |
| 子孫自己 `setsid`                        | 收不到，有測試釘住這個限制                                                                                                                                                                                    |
| 宿主死掉，有監督行程                     | 監督行程掃同一個 session，最多 8 輪，各送 SIGKILL。有送過、送不成或列不出行程時，監督行程的稽核記一筆 `event:"sweep"`。領頭可能在掃之前就死了，所以稽核的 `signalled` 不一定有它。領頭另有 `PR_SET_PDEATHSIG` |
| 宿主死掉，沒有監督行程，或監督行程也被殺 | 只有領頭會死，子孫可能留著                                                                                                                                                                                    |

- `PR_SET_PDEATHSIG` 只在 Linux 有，綁的是起行程的執行緒。只有橋的執行緒起 stdio server，它在關完池之後才結束，所以正常收線不會被搶先殺掉。
- 領頭是 set-user-ID、set-group-ID 或帶 capability 的執行檔時，exec 會清掉這個設定。自己 daemonize 的 server 也不受保護。
- 終端機的 Ctrl-C 和監督行程對宿主那一組送的訊號，都打不到子行程。
- `panic = "abort"` 只在 release。開發建置裡橋 panic 時，只有那條執行緒結束，領頭同樣被殺。

被 spawner 的 `--exec` 包起來的 server，要在沒有控制終端的 session 裡才起得來，否則結束碼是 125，因為 server 讀寫得到那個終端。判斷讀 `/proc/self/stat` 的 `tty_nr`，不開 `/dev/tty`。讀不到或解不開也拒絕，訊息不同。經監督行程起的宿主沒有控制終端。從終端機手動起宿主時用 `setsid`。`cargo test` 裡對應的那一條，在終端機會自己跳過，要跑用 `setsid cargo test`。

### 不能收別人的子行程

對整組送訊號之前，領頭用 `waitid(WNOWAIT)` 只看不收屍，pid 才不會被別的行程拿去用。前提是宿主裡沒有人用 `waitpid(-1)`、`waitid(P_ALL)`，也沒有忽略 SIGCHLD。

`host/clippy.toml` 禁掉 `libc::wait*`、`libc::signal` 和 `libc::sigaction`，例外要加 `#[allow]` 並寫理由。它擋不到經相依套件的收屍，也擋不到起宿主的行程先把 SIGCHLD 設成忽略。

### 記憶體

監督行程起的宿主在 Linux 上，把子行程的 `oom_score_adj` 調到 800，跟對話行程一樣，子孫會繼承。原本更高的不往下調。寫不進去照起，記一行。帶 `--mcp-groups-file` 的宿主不調。

沒有硬上限。server 吃記憶體時，在 OOM 之前沒有東西擋它，先死的也可能是對話行程。量測和限制見[記憶體不夠時先殺誰](../reference/process-model.md#記憶體不夠時先殺誰)。

### 被殺之後

transport 關了算掉線，stdio 的[探活](#stdio-的探活)判卡死也照掉線走。在跑的呼叫算 `interrupted`，不重送，之後照監督者重連，或下一次呼叫時重連。放棄之後還有對話開著就[再試](#放棄之後再試)，`reconnect.enabled: false` 的不試；開新對話或管理者重連會立刻重起一輪，stdio 正在再試時除外。

主行程死了，但它的子行程還握著管線時：

| 子行程還握著    | 結果                                                                                         |
| --------------- | -------------------------------------------------------------------------------------------- |
| stdout          | 下一次呼叫才發現：它送不出去或逾時，探活也送不出去，就重連。沒有呼叫之前狀態仍是 `connected` |
| stdout 和 stdin | 等某一次呼叫逾時或被取消、探活也逾時才重連。走逾時那條路，預設是 60 秒加 15 秒               |

### 共用一個子行程的前提

不同對話交出的設定要一模一樣，才會共用同一份。現在成立：對話行程繼承的環境只有 `TMPDIR` 每個不同，交給宿主前會換回監督行程的那一個（`mcp-host-stdio-row.ts`）。執行期只有代理安裝會改 `process.env`，每個對話行程改的都一樣。

以後如果有別的每條對話不同的環境變數要進 `scrubbedParentEnv()`，要在交出之前排除，否則每條對話都會各起一個子行程。

### stdio 的包裝

送名字的列由宿主在 `open` 當下包（`mcp/wrap.rs`），在 `Server::parse` 之前做，所以池的鍵包含包過的指令。送整列的已經由 `harness/apps/harness/src/mcp-sandbox.ts` 包好，兩份的語意一樣。

`stdioHost` 的欄位是 `parentEnv`、`spawner`、`systemReadable`、`serveHome`、`userHomes`。`parentEnv` 在底，範本的 `env` 疊上去。

| `wrap`    | 換成                 | 做不到時             |
| --------- | -------------------- | -------------------- |
| `sandbox` | spawner 的 `--exec`  | 拒絕，不會退回直接起 |
| `guard`   | spawner 的 `--guard` | 直接起               |

「做不到」是：不是 Linux、沒有 spawner、沒有 `stdioHost`、`command` 不能執行。`guard` 另外要求檔頭是 `#!` 或 ELF。

沙箱的範圍：

- 能讀 `systemReadable`、`command`、`cwd` 和宣告的 `readable`，能寫宣告的 `writable`。
- 宣告的路徑、`command` 和 `cwd` 先解掉符號連結。不存在、包住使用者的 home 或 serve 的 home、落在 serve 的 home 底下，都拒絕。
- `systemReadable` 裡包住 home 的那一項只是不給，不算拒絕。
- 相對的路徑照 `cwd` 解，沒寫就照宿主的工作目錄，也就是啟動 serve 的目錄。

跟 TypeScript 那份的差別：`--guard` 後面是解好的絕對路徑，不是設定裡的字串。主機事實在啟動時算一次，不會每次重讀。

CLI 的組合模式帶 `--live` 時，`parentEnv` 包含兩層 `.env` 的值，清洗後再疊代理政策。啟動器算的那一份，`TMPDIR` 只認行程環境的，不認 `.env` 的。

## 跟 TS 的差距

宿主照 `@nexus/mcp-pool` 做，日誌和錯誤的英文也一樣。下面是不一樣的地方。

| 項目                                 | 宿主                                                                             | TypeScript                                                                      |
| ------------------------------------ | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| 斷線時的呼叫                         | [先重連](#呼叫時先重連)，確定沒執行的重送一次                                    | 直接失敗                                                                        |
| 放棄之後                             | 工具留著，有對話開著、又沒關 `reconnect` 就[再試](#放棄之後再試)，在同一份上重起 | 工具藏起來，不再試，開著的對話停在舊的，新對話才拿到新的                        |
| 停止重連的日誌、呼叫藏著的工具的錯誤 | 自己的句子，寫這裡會怎麼恢復                                                     | `until the plugin is assembled again`、`assemble the plugin again to reconnect` |
| 手動重連、停用、啟用                 | 有                                                                               | 沒有                                                                            |
| 建立那一份的取用                     | 最多等 5 秒                                                                      | `single` 不設上限                                                               |
| 一則回應的大小                       | 16 MiB                                                                           | HTTP 不設上限                                                                   |
| SSE 續傳                             | 最多 10 次                                                                       | 不續傳                                                                          |
| `server/discover` 沒回               | stdio 10 秒後改走 `initialize`。HTTP 不改走，那次嘗試到 `connectTimeoutMs` 失敗  | 等 60 秒，stdio 才退回舊協定，HTTP 報錯                                         |
| 啟動期限                             | stdio 30 秒；HTTP 預設 30 秒，可調（`connectTimeoutMs`）                         | stdio 不設上限；HTTP 只有每個請求的逾時                                         |
| session 過期                         | 換新連線再送一次                                                                 | 那一次失敗，之後的走新連線                                                      |
| `approval`                           | 整列拒絕                                                                         | 收下，不放進池的鍵                                                              |
| `url`                                | 只收 `http:` 和 `https:`                                                         | 只要求非空                                                                      |
| 網址帶帳密                           | 解設定時就拒                                                                     | 連線時才失敗                                                                    |
| 規格外的欄位                         | 認得的形狀會丟掉多的欄位。有不認得的內容型別時整個原樣交回                       | 原樣留著                                                                        |
| `taskSupport: 'required'` 的工具     | 擋不到，rmcp 沒有這一欄。只影響舊協定                                            | 呼叫前先擋                                                                      |
| 短的 query 值                        | 在錯誤裡會遮                                                                     | 不到 8 個字的不收                                                               |
| resources 的錯誤                     | 會遮                                                                             | 還沒遮                                                                          |

宿主每一條錯誤出口是不是都遮過，沒有逐條量過。

選「在同一份上重起」的理由見 [ADR 0009](../adr/0009-mcp-open-conversations-recover.md)。

discover 要 10 到 60 秒才回的 stdio 新協定 server，宿主會改走 `initialize`。那台 server 不收 `initialize` 的話，宿主連不上。HTTP server 的 discover 超過 10 秒才回時，宿主連不上：遲到的回應跟 `initialize` 的編號對不上，`connectTimeoutMs` 調大也一樣。10 秒是 rmcp 的私有常數，改不了。

`connectTimeoutMs` 只有宿主看：`per-thread` 的 `serve` 與帶 `--composition` 的 CLI。`single` 與不帶 `--composition` 的 CLI 收下但不用。

TypeScript 的 `probeLiveness` 在宿主路徑上沒有作用，它問的是 `open` 當下的清單，不會送到 server。

取消一次呼叫時，送 `notifications/cancelled`，理由是 `cancelled`，不等 server 回：

| 連線  | 舊協定                              | 新協定                           |
| ----- | ----------------------------------- | -------------------------------- |
| HTTP  | server 收到通知，那則 POST 也被中止 | 只看到 POST 被中止               |
| stdio | 收到通知                            | 收到通知，但沒有新協定的 `_meta` |

TypeScript 的 SDK 在新協定的 HTTP 上只中止 POST。呼叫逾時也會送通知，理由是 `request timeout`。

停止重連的日誌（放棄、沒開重連時掉線）是宿主自己的句子，見上表。監督者的其他訊息還有兩處不逐字：小於 1e-6 或不小於 1e21 的毫秒數，宿主不寫成指數。超過 2^31−1 ms 的延遲，TypeScript 會變成 1 ms，宿主照設定等。
