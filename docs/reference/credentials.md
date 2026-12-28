# 金鑰查閱表

操作步驟見[放金鑰](../operations/credentials.md)。憑證檔的完整格式見[受管憑證檔的契約](../internals/credentials-file.md)。

## 金鑰從哪裡找

由上往下找，先找到的算數。

| 順序 | 位置 | serve | `cli`、`eval` |
| --- | --- | --- | --- |
| 1 | 受管憑證檔 `$NEXUS_AGENT_HOME/.credentials.yaml` | 讀 | 不讀，也不檢查 |
| 2 | 啟動環境 | 讀 | 讀 |
| 3 | 目前資料夾的 `.env` | 讀 | 讀 |
| 4 | `$NEXUS_AGENT_HOME/.env` | 讀 | 讀 |

- `NEXUS_AGENT_HOME` 沒設就是 `~/.nexus-agent`。
- 兩份 `.env` 帶 `--live` 才讀。
- 環境變數和 `.env` 裡的空字串當作沒有，往下一層找。只有空白的值算有，會被拒收，不往下找。
- 兩邊都有同名金鑰時不警告，也沒有改順序的開關。
- 上面是模型金鑰的順序。MCP server 的憑證在組合模式只讀受管憑證檔，見[把憑證交給 MCP server](../operations/shared-host.md#把憑證交給-mcp-server)。

## 金鑰的名字

`live-model` 那一列的 `apiKeyEnv` 決定，出廠是 `NVIDIA_API_KEY`。改了之後，每一層和訊息都用新名字。`eval` 不讀這一列，一律用出廠名字。

## 受管憑證檔

```yaml
version: 1
refs:
  NVIDIA_API_KEY: <金鑰>
```

| 情況 | 結果 |
| --- | --- |
| 檔案不存在、是空的，或只有註解 | 當作沒有金鑰，往下一層找 |
| 群組或其他人有任何權限 | 拒絕，訊息帶 `chmod 600` |
| `version` 不是 1 | 拒絕 |
| 有 `records` | 拒絕 |
| `refs` 有重複的鍵、空字串，或不是字串的值 | 拒絕 |
| 用了 YAML 指令、tag、錨點或別名 | 拒絕 |
| 有其他的頂層鍵 | 照用，日誌講一次有幾個、在第幾行 |

- 拒絕的訊息寫檔案和位置，不印值。
- 帶 `--live` 起動時，拒絕就是 serve 起不來。沒帶 `--live` 時，起動不檢查。

## 什麼時候生效

| 改了什麼 | 什麼時候生效 |
| --- | --- |
| 受管憑證檔裡的模型金鑰 | 下一個模型請求 |
| 啟動環境、`.env` | 重啟之後 |

執行中把受管憑證檔改壞或放寬權限時，繼續用上一次讀到的內容，在標準錯誤警告一次。還沒讀成功過，那個請求就失敗。金鑰整個拿掉、別的地方也沒有時，那個請求失敗，訊息指名缺哪一個。

## 起動時的來源訊息

帶 `--live` 起動時印一行，只有名字和來源。serve 印在伺服器日誌，`cli` 和 `eval` 印在標準錯誤。

| 訊息 | 來源 |
| --- | --- |
| `<名字>：來自受管檔 <路徑>` | 受管憑證檔 |
| `<名字>：來自啟動環境` | 啟動環境 |
| `<名字>：來自<路徑>/.env` | 其中一份 `.env` |

`cli` 和 `eval` 的那一行結尾是「（此入口不讀受管檔）」。

## 模型金鑰的格式

- 頭尾的空白和換行會自動去掉。
- 中間只收可列印的 ASCII 字元。空白、換行、全形字和零寬空白都不行。
- 不合格時，`--live` 起不來。執行中才變成不合格的，那一輪以 `INVALID_CREDENTIAL` 失敗，不送請求，也不重試。
- 訊息寫金鑰的名字和來源，不含金鑰的任何一段。

## 誰看得到值

| 來源 | 子行程看不看得到 |
| --- | --- |
| 受管憑證檔 | 看不到。例外是 MCP 那一列用 `{ credential: <名字> }` 引用的，只交給那一台 server |
| 啟動環境、`.env` | 在 serve 的環境變數裡 |

## `.env` 不能設的名字

有下面這些名字就起不來，訊息指名檔案和變數：

- 行程和程式庫：`PATH`、`HOME`、`USERPROFILE`、`SHELL`、`NODE_OPTIONS`、`NODE_PATH`、`NODE_EXTRA_CA_CERTS`、`LD_PRELOAD`、`LD_LIBRARY_PATH`、`LD_AUDIT`。
- 直譯器：`BASH_ENV`、`ENV`、`SHELLOPTS`、`BASHOPTS`、`PERL5OPT`、`PERL5LIB`、`PYTHONSTARTUP`、`PYTHONPATH`、`PYTHONHOME`、`RUBYOPT`、`RUBYLIB`、`JAVA_TOOL_OPTIONS`、`_JAVA_OPTIONS`、`JDK_JAVA_OPTIONS`。
- git 和外部命令：`GIT_SSH`、`GIT_SSH_COMMAND`、`GIT_EXTERNAL_DIFF`、`GIT_PAGER`、`GIT_EDITOR`、`GIT_ASKPASS`、`SSH_ASKPASS`、`GIT_CONFIG_GLOBAL`、`GIT_CONFIG_SYSTEM`、`GIT_CONFIG_COUNT`、`EDITOR`、`VISUAL`、`PAGER`、`BROWSER`。
- 網路：`SSL_CERT_FILE`、`SSL_CERT_DIR`、`REQUESTS_CA_BUNDLE`、`CURL_CA_BUNDLE`、`NODE_TLS_REJECT_UNAUTHORIZED`，和 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY`。
- 開頭是 `NEXUS_AGENT_`、`XDG_`、`DYLD_` 或 `BASH_FUNC_` 的。

四個代理變數可以寫在 `$NEXUS_AGENT_HOME/.env`。大小寫不分。

## 舊位置的 `.env`

原始碼根目錄的 `.env` 只有在它就是目前資料夾時才讀。金鑰哪裡都找不到、而這份檔還在時，起動失敗，訊息寫要搬去哪裡。安裝包不找這個位置。
