# 操作指南

跑起來之後會撞到的事：圍堵、會話日誌、瀏覽器會話的安全約束、執行上限、評測。
怎麼安裝與怎麼起一條 agent 見 [README.md](../README.md)；提交規則見 [contributing.md](development/contributing.md)。

## 檔案圍堵

步驟見[管理檔案權限與核准](operations/permissions.md)，數值見[權限查閱表](reference/permissions.md)，原理見[檔案圍堵與沙箱怎麼運作](internals/sandbox.md)。

## 多人共用主機的部署清單

1. 照[用 systemd 安裝](operations/systemd.md)裝好。
2. 照[在多人共用的主機上部署](operations/shared-host.md)做完七節，再開放使用。

## 會話日誌

見[保管會話日誌](operations/session-log.md)、[會話日誌查閱表](reference/session-log.md)與[會話日誌怎麼運作](internals/session-log.md)。

## 已刪除存放區

見[復原刪掉的對話](operations/session-log.md#復原刪掉的對話)、[刪除與復原的錯誤碼](reference/session-log.md#刪除與復原的錯誤碼)與[刪除與復原怎麼運作](internals/session-log.md#刪除與復原)。

## 接著上一次跑下去

見[接著上一次的對話](operations/session-log.md#接著上一次的對話)、[接續對話的條件](reference/session-log.md#接續對話的條件)、[工具結果](reference/limits.md#工具結果)、[附件與圖片的上限](reference/limits.md#附件與圖片)與[附件怎麼運作](internals/session-log.md#附件)。

## 瀏覽器會話的安全約束

見[選使用者怎麼連進來](operations/shared-host.md#6-選使用者怎麼連進來)和 [HTTP 查閱表](reference/http.md)。

## 帳號密碼登入

<a id="帳號管理與角色"></a><a id="mcp-連線管理"></a>怎麼做：[管理帳號](operations/accounts.md)、[處理 MCP 連線問題](operations/mcp-connections.md)。查閱：[帳號查閱表](reference/accounts.md)、[MCP 連線查閱表](reference/mcp-connections.md)。內部：[帳號與登入怎麼運作](internals/accounts.md)。

## 嵌入方換票登入

[開通嵌入換票登入](operations/embed-login.md)、[嵌入換票查閱表](reference/embed-login.md)、[嵌入登入怎麼運作](internals/embed-login.md)、[把對話框放進自己的網頁](operations/embed-chat.md)、[嵌入版對話框查閱表](reference/embed-chat.md)、[宿主怎麼連 MCP server](internals/mcp-host.md)

## 放在反向代理後面

見[放在反向代理後面](operations/reverse-proxy.md)。

## 直接綁內網位址（`--host` 加 TLS）

見[直接綁內網位址](operations/shared-host.md#直接綁內網位址)。

## 金鑰放哪裡

步驟見[放金鑰](operations/credentials.md)，順序與格式見[金鑰查閱表](reference/credentials.md)。

## 經代理連外

見[經代理連外](operations/outbound-proxy.md)。

## 核對安裝內容

步驟見[核對安裝內容](operations/verify-install.md)，每個檔是什麼、漏洞掃描怎麼判見[發版檔案查閱表](reference/release-files.md)。

## 伺服器日誌的等級與格式

操作步驟見[看伺服器日誌](operations/monitoring.md#看伺服器日誌)，等級、格式與欄位見[監看查閱表](reference/monitoring.md)。

## 探針與指標

操作步驟見[監看 serve](operations/monitoring.md)，端點、指標與設定見[監看查閱表](reference/monitoring.md#端點)。

## 壓縮 HTTP 回應（gzip）

見[壓縮 HTTP 回應](reference/http.md#壓縮-http-回應)。

## 下行 WebSocket 的壓縮

見[壓縮下行 WebSocket](reference/http.md#壓縮下行-websocket)。

## 行程模型：`single` 與 `per-thread`

操作步驟見[管理行程模型](operations/process-model.md)，設定、名額與結束碼見[行程模型查閱表](reference/process-model.md)，運作方式見[行程模型怎麼運作](internals/process-model.md)。

## 用 systemd 常駐

步驟見[用 systemd 安裝](operations/systemd.md)，每個值見 [systemd 查閱表](reference/systemd.md)。

## 在 Docker 裡跑

步驟見[用 Docker 安裝](operations/docker.md)，支援的主機與參數見 [Docker 查閱表](reference/docker.md)。

## 升級與回滾

步驟見[升級與回滾](operations/upgrade.md)，資料目錄裡有什麼見[資料目錄查閱表](reference/home-files.md)。

## 執行上限

見[調整執行上限](operations/limits.md)與[執行上限查閱表](reference/limits.md)。

## 前景子代理的核准

見[核准結果的代碼](reference/subagents.md#核准結果的代碼)與[前景子代理怎麼運作](internals/subagents.md#前景子代理)。

## 背景子代理

見[限制背景子代理](operations/limits.md#限制背景子代理)、[子代理查閱表](reference/subagents.md)與[背景子代理怎麼運作](internals/subagents.md#背景子代理)。

## plugin 清單

[管理插件清單](operations/plugins.md)、[插件清單查閱表](reference/plugins.md)、[插件清單的檔案與指令](reference/plugin-files.md)、[系統提示詞](reference/system-prompt.md)、[模型連線](reference/live-model.md)、[每輪標籤](reference/turn-labels.md)、[時間讀數](reference/time-context.md)、[容量與記憶體](reference/capacity.md)、[MCP 工具](reference/mcp-tools.md)、[插件清單怎麼運作](internals/plugin-list.md)、[容量與記憶體怎麼運作](internals/capacity.md)、[模型請求怎麼運作](internals/model-requests.md)

## 核准

步驟見[試一次核准](operations/permissions.md#試一次核准)，各入口的差別見[哪些入口會停下來問人](reference/permissions.md#哪些入口會停下來問人)。測試會讀下面這道指令：

```bash
pnpm --filter @nexus/harness run serve --patch src/approval.patch.yml --process-model single
```

## 評測

見[評測的量測規矩](development/eval.md)。

## 點名子代理

見[點名子代理](reference/subagents.md#點名子代理)與[點名怎麼運作](internals/subagents.md#點名)。

## 瀏覽器時區（`client_time_zone`）

見[瀏覽器時區怎麼運作](internals/client-requests.md#瀏覽器時區)與[升 Node 之前檢查時區名稱](operations/session-log.md#升-node-之前檢查時區名稱)。

## 重送同一句話（請求編號）

見[請求編號怎麼運作](internals/client-requests.md#請求編號)。

## 成本與觀測分頁的口徑與限制

見[成本與觀測分頁查閱表](reference/usage-pages.md)。
