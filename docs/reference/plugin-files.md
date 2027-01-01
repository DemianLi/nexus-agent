# 插件清單的檔案與指令查閱表

操作步驟見[管理插件清單](../operations/plugins.md)。每一列能設什麼，見[插件清單查閱表](plugins.md)。

## 清單從哪裡來

後面的蓋過前面的：

| 順序 | 來源 | 誰讀 |
| --- | --- | --- |
| 1 | 出貨的 `harness/apps/harness/cordis.yml` | serve 和 CLI |
| 2 | 出貨的 `harness/apps/harness/cordis.serve.yml` | 只有 serve |
| 3 | 變更紀錄 `$NEXUS_AGENT_HOME/plugin-journal.jsonl` | serve 和 CLI |
| 4 | `--patch <檔>`，可以多個，照命令列的順序 | 帶了那個參數的 |

- 兩份出貨的檔不要改，升級會換掉。
- `$NEXUS_AGENT_HOME` 沒設時是 `~/.nexus-agent`。
- home 底下的 `cordis.patch.yml` 不會讀，也不會警告。
- serve 每開一條新對話就重讀一次清單。已經開著的對話不變。
- 換插件的程式版本要重啟 serve。

## `nexus-plugin`

| 指令 | 作用 |
| --- | --- |
| `disable <id>` | 停用一列 |
| `enable <id>` | 啟用一列 |
| `config set <id> --file <路徑>` | 整份換掉一列的設定。`--file -` 是從標準輸入讀 |
| `config reset <id>` | 拿掉這一列的設定覆蓋，回到出貨清單的值 |
| `import-mcp --file <路徑>` | 把 `mcpServers` 片段轉成 patch 檔的列印出來，不寫任何檔、不記紀錄。`--file -` 同上 |

| 選項 | 說明 |
| --- | --- |
| `--patch <檔>` | serve 帶了幾個 `--patch`，這裡就照同樣的順序帶幾個 |
| `--workspace <目錄>` | serve 帶了 `--workspace`，這裡也帶同一個 |
| `--help`、`--version` | 印說明、版本 |

- 設定檔是 YAML 或 JSON，最外層要是一張表。設定值不能寫在命令列上，因為同一台主機的人用 `ps` 看得到。
- 不能直接在清單上新增或移除一列。要加一列，用 patch 檔的 `insert`。
- 結束碼 0 是成功或本來就是那樣，1 是被拒絕或寫不進去，2 是用法錯誤。

會被拒絕的情況：

- 沒有這個 `id`，或關的是關不掉的列。
- 設定不合那一列的格式。停用的列也會檢查。
- 設定被 `--patch` 蓋住。停用和啟用被蓋住時會寫進紀錄，但不生效。
- 還有開著的列必要依賴這一列提供的服務。訊息會列出是哪幾列、要哪個服務，先停用它們。那一列來自 `--patch` 時，要改那個檔。幾列必要依賴互相等、繞成一圈的，可以直接停用其中一列。停用 `session-persistence` 時，看的是 `sessionDurability`。
- 試掛時，有本來好好的列掛不上。這一列改了設定就不再交出服務也算，訊息會列出直接用它的列。
- 有人同時在改，試了 5 次都碰上。

試掛會真的連一次 MCP server，連完就關。一台連不上時：

| 那台的設定 | 最多等 |
| --- | --- |
| 沒寫 `failOnStartupError` | 5 秒，只警告 |
| `failOnStartupError: true` | 約 120 秒，連不上就拒絕 |

多台會一台一台等，最後收尾再約 5 秒。

## patch 檔

最外層是一個 YAML 清單，每一項是下面其中一種：

```yaml
# 停用一列
- id: todo
  disabled: true

# 換掉一列的設定
- id: feedback
  config:
    maxNoteBytes: 4096

# 加一列
- insert:
    - id: my-probe
      name: './my-probe.ts'
```

| 欄位 | 說明 |
| --- | --- |
| `id` | 指到哪一列。找不到就警告並跳過。指到已經拿掉的列（例如 `history-source`、`quickjs`）時，警告會寫要怎麼改 |
| `name` | 寫了就要跟那一列的一樣，不一樣就警告並跳過。它不能用來找列 |
| `disabled` | `true` 停用，`false` 啟用 |
| `config` | 整份換掉那一列的設定 |
| `insert` | 要加的列，每一項有 `id`、`name`，可加 `config` 和 `disabled` |

- `insert` 的 `name` 是套件名或檔案路徑。`./` 和 `../` 從 patch 檔的位置算起。
- 後面的 patch 可以改前面 `insert` 的列。`id` 不能重複。
- 空檔和只有註解的檔會讓啟動失敗。要停用整份檔，內容寫 `[]`。
- 不能放在 `--workspace` 的目錄裡。

### 檔案權限

patch 檔、變更紀錄和 `insert` 指到的模組檔，都要符合這兩條，不符合就起不來：

- 檔案的擁有者是跑 serve 的帳號。
- 檔案和每一層上層目錄，群組和其他人都不能寫。有 sticky 位元的目錄（例如 `/tmp`）除外。

模組檔只檢查 `insert` 指到的那一個，它再載入的檔不檢查。所以放模組的整個目錄都要設成只有自己能進。用套件名指到的不檢查。

模組要給好幾個人用時，各自複製一份到自己的私有目錄，或裝成套件再用套件名指。直接指到共用目錄會起不來。

### 自己寫的模組要配哪一版

`insert` 指到檔案時，會先讀最近的 `package.json`：

- 有 `engines.nexus` 就只看它。
- 沒有的話，看 `peerDependencies` 裡每一個 `@nexus/*` 套件。`@nexus/cordis`、`@nexus/cordis-plugin-include`、`@nexus/cordis-plugin-loader` 和 `@nexus/cordis-plugin-logger-console` 不看。
- `peerDependencies` 裡的 `workspace:*`、`workspace:^` 和 `workspace:~` 一律算符合。
- 都沒寫，或沒有 `package.json`，就放行。
- 範圍不符合、寫錯或讀不懂，那一列就不掛，模組的程式不會執行。沒有略過檢查的方法。

### 自己寫的插件怎麼寫服務版本

寫在模組的 `manifest` 裡：

| 欄位 | 收得下的寫法 |
| --- | --- |
| `consumes[].range` | npm 的版本範圍都可以，例如 `^1.2.0`、`~1.2.0`、`1.x`、`>=1.2.3 <1.5.0`、`1.2 - 2.0`、`^1.0.0 \|\| ^2.0.0`、`*` |
| `provides[].version` | 只有三段數字，例如 `1.2.0`。`1.0.0-beta`、`v1.0.0` 都不行 |

- 同一個服務在 `consumes` 或 `provides` 裡各只能寫一次。
- `consumes[].provider` 寫 `host` 時，`token` 要是 serve 本身有的服務。
- `provides[].token` 不能是 serve 本身提供的服務，例如 `memory`、`tools`。
- 列的 `id` 不能以 `host:` 開頭。
- 列的 `config` 裡，一個值的陣列和物件最多疊 27 層，數字不能是 `.inf` 或 `.nan`，字串不能有不成對的代理字元（例如 `"\uD800"`），整列不能超過 1 MiB。全部的列加起來也不能超過 1 MiB，超過時每一列都掉，`nexus-plugin` 看不出來。
- 不合的只掉那一列，警告會寫出是哪一欄。有別的列必要依賴它提供的服務時，那幾列也跟著掉，對話照開。會攔工具呼叫的列不同，見[掛不上的時候](#掛不上的時候)。
- `provider: host` 的服務不存在、`provides` 寫了 serve 的服務、`id` 以 `host:` 開頭、`config` 不合這四種，組合模式一定掉。沒帶 `--composition` 的 CLI 掛得起來就照掛，也不警告，例如 `provides` 寫 `memory`，或不存在的服務寫了 `optional: true`。必要的服務不存在時照樣掉，警告寫等不到哪個服務，不寫是哪一欄；會攔工具呼叫的列才寫。
- 用 `nexus-plugin` 改到這樣的列時會被拒絕，訊息跟開對話時一樣。用 `--patch` 插的列，`nexus-plugin` 改不到。

## 掛不上的時候

| 情況 | 結果 |
| --- | --- |
| 一般的列掛不上 | 印 `警告：N 列沒有掛上，其餘照樣起來`，其他功能照常。組合模式只印 `警告：N 列沒有掛上`，而且可能連對話都打不開，見下面組合模式那幾列 |
| 列必要的服務沒有別的列提供：提供的列拿掉了、停用了，或自己也掛不上（模組載不進來、設定寫錯、內核不收） | 每一種模式都只少那一列與只靠它的列，對話照開。serve 的日誌印一次是哪一列、缺哪個服務。會攔工具呼叫的列照下面 |
| 組合模式下，兩列必要依賴互相等，列必要的服務版本不合（serve 的或別的插件的），或插件的 `apply` 出錯 | 啟動的警告寫 `所有對話可能打不開，結果以對話行程的日誌為準`，那一列標 `〔可能擋對話〕`，後面是原因，版本不合時也寫哪個服務和兩邊的版本。在對話行程裡也掛不上時，新對話和重啟前開過的對話都開不起來 |
| 組合模式下，列必要的服務只有對話行程才有，例如 `memory` | 每次啟動都印上一列那種警告，只寫等不到哪個服務，版本不合也看不出來。會攔工具呼叫的列標的是 `〔擋對話〕`。在對話行程裡掛得上，對話就照開 |
| 組合模式下，前台掛得上、只在對話行程裡掛不上的列 | 前台的啟動警告沒有它，原因在對話行程的日誌。有預熱行程時，可能還沒開對話就印了 |
| [插件清單查閱表](plugins.md#每一列)寫「起不來」的列掛不上 | 啟動失敗，訊息列出全部掛不上的列 |
| serve 跑著時，「起不來」的列壞了 | 只有新對話開不起來，下一條會再試 |
| 會攔工具呼叫的列掛不上：`manifest` 寫錯、插件的 `apply` 出錯、必要的服務版本不合，或必要的服務沒有別的列提供（停用了、自己也掛不上） | 每一種模式都一樣：serve 起得來並印警告，那一列標 `〔擋對話〕`，新對話和重啟前開過的對話都開不起來。CLI 起不來 |
| 會攔工具呼叫的列，組 thread 時才掉（`apply` 跑完了，用 `threadSource` 登記的那一段才出錯，或登記的工具名撞到基座保留的名字）。警告一樣寫 `apply` 失敗 | 跟上一列一樣，每一種模式的對話都開不起來 |
| 會攔工具呼叫的列，`config` 過得了插件自己的檢查，卻有[上面](#自己寫的插件怎麼寫服務版本)說的收不下的值 | 組合模式跟上面第一種攔工具的列一樣，serve 起得來並印警告，對話開不起來。沒帶 `--composition` 的 CLI 照掛，攔截也在。出貨的 `mcp` 有一個例外：組合模式下，它連線設定的字串（例如 `headers` 的值）有不成對的代理字元時，serve 和 CLI 都起不來，訊息是 `host-plugins.json` 不是合法的 JSON |
| 會攔工具呼叫的列，設定寫錯、模組載不進來、[版本檢查](#自己寫的模組要配哪一版)沒過，或插件叫 `session-persistence` | 每一種模式都只少那一列，對話照開，攔截不在 |
| 插件自己有話要說，例如 MCP 連不上 | 印 `警告：N 則外掛掛上時交出的話` |

- 自己寫的插件不能叫 `session-persistence`，叫了就掛不上，見[這一列的說明](plugins.md#session-persistence)。
- 會攔工具呼叫的出貨插件是 `mcp`、`submit-record`、`workspace-changes` 和 `sandbox-policy`。自己寫的插件有宣告攔工具的也算。帶 `--workspace` 時，`sandbox-policy` 另有規則，見[插件清單查閱表](plugins.md#每一列)。
- MCP server 起不來，而且寫了 `failOnStartupError: true` 時，只少那一列，對話照開。
- 版本不合的服務寫了 `optional: true` 時，那一列照掛，只是拿不到那個服務，對話照開，啟動也不警告。
- 幾列的依賴繞成一圈、圈上有寫 `optional: true` 的：組合模式固定有一條不接，那一列照掛、對話照開，日誌印一次哪一列的哪個服務沒接上。要換另一列犧牲，見[依賴繞成一圈](../internals/plugin-contract.md#依賴繞成一圈)。
- 啟動時就掛不上的列，之後的新對話也不會掛，到重啟或它的設定改了為止。缺的是別的列時，清單有任何改動就會再試一次。上表組合模式的例外不同，每開一條對話都會再試。
- 執行中的訊息，CLI 印在標準錯誤，開頭是 `[外掛]`。serve 記在伺服器日誌，開頭是 `[清單]`、`[組裝]` 或 `[外掛]`。

## 變更紀錄

`plugin-journal.jsonl` 一行一筆，只增不改，權限是 `0600`。serve 或 `nexus-plugin` 第一次跑時會建一個空的。CLI 不寫。

```json
{"v":1,"seq":1,"at":"2026-12-01T02:00:00.000Z","actor":{"kind":"host-account","effective":"nexus-agent","invoker":"amy","invokerSource":"SUDO_USER"},"op":"disable","id":"todo","name":"@nexus/plugin-todo","before":false,"after":true}
```

| `op` | 意思 | 會改清單 |
| --- | --- | --- |
| `disable`、`enable` | 停用、啟用 | 會 |
| `config-set`、`config-reset` | 換設定、恢復設定 | 會 |
| `patch` | 舊版搬進來的 patch | 會 |
| `rejected` | 被拒絕的改動，`requested` 是原本要做什麼 | 不會 |
| `failed` | 有一列掛不上，`stage` 是掉在哪一步 | 不會 |
| `self-disabled` | 插件自己停用自己，重啟或改設定才會再試 | 不會 |

- `config-set` 和 `config-reset` 的 `before`、`after` 是明文，可能有秘密。`rejected` 和 `failed` 的 `reason` 也可能引用到一部分。不要貼到別的地方。
- `actor.effective` 是執行的帳號。`invoker` 是 `sudo` 之前的帳號，從環境變數來，可以造假，不能當作身分證明。
- `failed` 的 `triggerSeq` 指到最後一筆改過這一列的紀錄；這一列沒被改過、是依賴的列被關掉時，指到最新的一筆。它不一定是原因，不要拿來追究責任。
- `failed` 的 `stage` 是 `module` 載不進來、`config` 設定不合、`apply` 掛上時出錯，或 `requires` 缺少需要的列。
- 只被出貨設定或 `--patch` 影響而掛不上的列，不記進紀錄，只在伺服器日誌。
- `seq` 從 1 連續遞增。中間某一行壞了或跳號，serve 就起不來，訊息會寫第幾行。最後一行沒寫完不算壞。
- 以前關掉、後來變成關不掉的列，serve 也起不來，照訊息修。停用寫在變更紀錄的，跑 `nexus-plugin enable <id>`。停用寫在 `--patch` 檔的，改那個檔，把那一列的 `disabled: true` 拿掉。
- 搬動 home 之後，`patch` 裡 `insert` 的模組路徑還指到舊位置，要自己核對。

## 對照快照

serve 把「磁碟上的清單」和「啟動時讀到的清單」逐列比較，寫進 `$NEXUS_AGENT_HOME/plugin-snapshot.json`，權限是 `0600`。啟動時寫一次，之後每開一條新對話更新一次。

寫了之後，伺服器日誌記一行 `[對照快照] N 列，與執行中相同 …、新對話生效 …、待重啟 …；寫在 <路徑>`。第一次一定記，之後只在哪一列的 `sync` 變了才記。

| 欄位 | 說明 |
| --- | --- |
| `rows[].id`、`rows[].module` | 哪一列 |
| `rows[].running.state` | 啟動時的狀態：`mounted` 掛上、`disabled` 停用、`dropped` 掛不上、`absent` 沒有這一列 |
| `rows[].saved.state` | 磁碟上現在的狀態，值同上 |
| `rows[].running.dropStage`、`rows[].saved.dropStage` | 掛不上時掉在哪一步 |
| `rows[].sync` | `same` 沒差別、`next-thread` 新對話生效、`restart` 要重啟。MCP 列見下面 |
| `rows[].unaudited` | `true` 是被 `--patch` 改過，變更紀錄看不到 |
| `rows[].live` | 哪些開著的對話在用哪一版設定，見下表 |
| `summary` | 三種 `sync` 各幾列 |
| `layers` | 變更紀錄有幾筆、`--patch` 改到哪幾列 |
| `runningJournalSeq` | `serve` 啟動時讀到變更紀錄的第幾筆。啟動時紀錄是空的就是 `0` |

`live` 只在有對話用到那一列時出現：

| 欄位 | 說明 |
| --- | --- |
| `version` | 這一版設定的代號。設定改了又改回來是同一個。組合模式的 MCP 列不一樣，見下面 |
| `current` | 是不是下一條新對話會拿到的那一版。停用的列一律是 `false` |
| `threads` | 用這一版的對話 `id` |

- 檔裡沒有設定值，也沒有掛不上的原因。原因在伺服器日誌。
- 用 `nexus-plugin` 改完之後，要等下一條新對話，這個檔才會更新。
- 前台掛不上的列（啟動時，或改了設定之後），原因排除後不用重啟：修好之後才起的對話行程把它掛上，`saved.state` 就是 `mounted`。又掛不上了，第一條碰到的新對話之後就是 `dropped`，對話開不開得起來都一樣。沒有人開新對話時，仍是上一次的結果。
- 修好之前就預熱好的對話行程可能還掛不上，這不影響已經寫好的 `mounted`。對話行程還沒回報結果就死了，看不出是哪一列造成的，這些列先都寫 `dropped`，到下一條新對話回報為止。
- 上面兩項不管前台一直掛得上、只在對話行程裡掛不上的列：這裡照寫 `mounted`，要看伺服器日誌。一般的列啟動時在組 thread 那一步才掉的，也不管。
- 要重啟才生效的列沒有 `live`，看 `sync`。組合模式的 MCP 列例外，它們是 `restart` 也可能有 `live`。
- serve 實際跑在組合模式時，沒停用的 MCP 列只要改了設定、是新增的、啟動時停用現在啟用，或同名的第一列停用或改名後由它接手（名單同名只收第一列），就是 `restart`。停用的那一列是 `next-thread`。看的是 serve 實際的模式。
- 組合模式的 MCP 列，新舊只看 `current`，不要比 `version`：
  - 前台重起或重啟 `serve` 之後，代號會換。
  - 前台重起後，還沒認出設定的舊對話各自一個代號，所以同一份設定會列成好幾版。這種對話的代號之後不用再重起也會換，包括它別的 MCP 列。
- 組合模式的 MCP 列，`current` 看的也是磁碟上的設定。執行期改了網址時，`current` 是 `true` 的新對話仍連到啟動時的網址，重啟才換。
- 子代理不另外列。`live` 只涵蓋這次啟動之後開的對話。
- 剛失敗的對話可能暫時留在名單上，下一條新對話開出來就會消失。
- `session-persistence` 關掉時沒有 `live`。
- 這個檔列出全部使用者的對話 `id`，不要給主機管理者以外的人看。

## 印出清單的旗標

serve 和 CLI 都收，印完就結束，不開 server。一次只能用一種。

| 旗標 | 印什麼 | 能配 `--patch` |
| --- | --- | --- |
| `--dump-config` | 疊完的清單。`# ==` 開頭的行寫每一段來自哪個檔、被誰改過 | 可以 |
| `--dump-default-config` | 只有出貨的清單。變更紀錄或 patch 檔壞掉時也印得出來 | 不行 |
| `--dump-config-schema` | 每一列收哪些欄位，格式是 JSON Schema 2020-12 | 可以 |

- 輸出可能有設定裡的秘密，不要貼到別的地方。
- 輸出的格式不保證每一版都一樣，不要拿來給程式比對。
- CLI 的這三個旗標不能配 `--resume` 或要說的話。
- 指到不存在的 `id` 的 patch 會印在標準錯誤。要查 patch 為什麼沒生效，先看這裡。

`--dump-config-schema` 另外要知道：

- 停用的列也會列出來。會載入每一列的模組，但不會掛上。
- 停用的列可以不寫必填的欄位，寫了的仍要對。
- 別人寫得動的模組不會載入，那一列標成 `failed`。沒有設定格式的列標成 `absent`，不算不完整。
- 有些檢查轉不成 JSON Schema，那一列標成 `partial`。有任何一列 `partial` 或載不起來，結束碼就是 1，檔案還是能用。出貨的清單就有這種列，所以不帶 patch 也是 1。
- 通過這份檢查，不代表啟動時一定過。
- `x-nexus` 有整份的結果：`complete` 是能不能取代啟動時的檢查，`entries` 是每一列的狀態。
