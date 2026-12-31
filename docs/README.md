# 文件地圖

## 安裝與升級

| 主題 | 怎麼做 | 查閱 | 內部 |
| --- | --- | --- | --- |
| 從原始碼跑起來 | [跑起來](../README.md#跑起來) | | |
| 用 systemd 安裝 | [用 systemd 安裝](operations/systemd.md) | [systemd 查閱表](reference/systemd.md) | |
| 用 Docker 安裝 | [用 Docker 安裝](operations/docker.md) | [Docker 查閱表](reference/docker.md) | |
| 核對安裝內容 | [核對安裝內容](operations/verify-install.md) | [發版檔案](reference/release-files.md) | |
| 升級與回滾 | [升級與回滾](operations/upgrade.md) | [資料目錄](reference/home-files.md)、[升級指南](upgrade-guide/)、[版本說明](release-notes/) | |

## 主機與網路

| 主題 | 怎麼做 | 查閱 | 內部 |
| --- | --- | --- | --- |
| 多人共用主機 | [在多人共用的主機上部署](operations/shared-host.md) | [HTTP 查閱表](reference/http.md) | |
| 反向代理 | [放在反向代理後面](operations/reverse-proxy.md) | [HTTP 查閱表](reference/http.md) | |
| 經代理連外 | [經代理連外](operations/outbound-proxy.md) | | |
| 行程模型 | [管理行程模型](operations/process-model.md) | [行程模型查閱表](reference/process-model.md) | [行程模型怎麼運作](internals/process-model.md)、[沙箱行程](../harness/native/sandbox-spawner/README.md)、[插件樹內核](internals/kernel-semantics.md) |
| 容量與記憶體 | [調整能同時開幾條對話](operations/process-model.md#調整能同時開幾條對話)、[改記憶體上限](operations/systemd.md#改記憶體上限) | [容量與記憶體查閱表](reference/capacity.md) | [容量與記憶體怎麼運作](internals/capacity.md) |
| 監看 | [監看 serve](operations/monitoring.md) | [監看查閱表](reference/monitoring.md) | |

## 日常管理

| 主題 | 怎麼做 | 查閱 | 內部 |
| --- | --- | --- | --- |
| 帳號與登入 | [管理帳號](operations/accounts.md) | [帳號查閱表](reference/accounts.md) | [帳號與登入怎麼運作](internals/accounts.md) |
| 權限與核准 | [管理檔案權限與核准](operations/permissions.md) | [權限查閱表](reference/permissions.md) | [檔案圍堵與沙箱怎麼運作](internals/sandbox.md) |
| 金鑰與憑證 | [放金鑰](operations/credentials.md) | [金鑰查閱表](reference/credentials.md) | [受管憑證檔](internals/credentials-file.md) |
| 插件清單 | [管理插件清單](operations/plugins.md) | [每一列的設定](reference/plugins.md)、[檔案與指令](reference/plugin-files.md) | [插件清單怎麼運作](internals/plugin-list.md)、[插件契約](internals/plugin-contract.md) |
| MCP 連線 | [接一台 MCP server](operations/plugins.md#接一台-mcp-server)、[處理 MCP 連線問題](operations/mcp-connections.md) | [MCP 連線](reference/mcp-connections.md)、[MCP 工具](reference/mcp-tools.md) | [宿主怎麼連 MCP server](internals/mcp-host.md)、[MCP 插件](../harness/packages/nexus-plugin-mcp/README.md) |
| 模型連線 | [改用公司內部的模型閘道](operations/credentials.md#改用公司內部的模型閘道) | [模型連線查閱表](reference/live-model.md) | [模型請求怎麼運作](internals/model-requests.md) |
| 系統提示詞 | [改 persona 和組織規則](operations/plugins.md#改-persona-和組織規則) | [系統提示詞](reference/system-prompt.md) | |
| 每輪標籤 | [開每輪標籤](operations/turn-labels.md) | [每輪標籤查閱表](reference/turn-labels.md) | [每輪標籤怎麼運作](internals/model-requests.md#每輪標籤) |
| 查別人的對話 | [檢索對話](operations/conversation-search.md) | [對話檢索查閱表](reference/conversation-search.md) | [帳號與登入怎麼運作](internals/accounts.md#管理員怎麼讀別人的對話) |
| 使用統計 | [看使用統計](operations/usage-stats.md) | [使用統計查閱表](reference/usage-stats.md) | [帳號與登入怎麼運作](internals/accounts.md#管理員怎麼讀別人的對話) |
| 成本與觀測 | | [成本與觀測分頁](reference/usage-pages.md) | |

## 對話

| 主題 | 怎麼做 | 查閱 | 內部 |
| --- | --- | --- | --- |
| 會話日誌 | [保管會話日誌](operations/session-log.md)、[備份與還原](operations/backup.md) | [會話日誌查閱表](reference/session-log.md)、[持久化型別目錄](reference/persistence-catalog.md)、[型別圖](reference/persistence-schema.json) | [會話日誌怎麼運作](internals/session-log.md) |
| 接續對話 | [接著上一次的對話](operations/session-log.md#接著上一次的對話) | [接續對話的條件](reference/session-log.md#接續對話的條件) | [送話時的時區與請求編號](internals/client-requests.md)、[重放的對照](internals/vs-dsh/conversation-replay-vs-dsh.md)、[中斷回合的對照](internals/vs-dsh/interrupted-turn-and-invariant-vs-dsh.md) |
| 刪除與復原 | [復原刪掉的對話](operations/session-log.md#復原刪掉的對話) | [刪除與復原的錯誤碼](reference/session-log.md#刪除與復原的錯誤碼) | [刪除與復原怎麼運作](internals/session-log.md#刪除與復原) |
| 壓縮對話 | | | [壓縮的對照](internals/vs-dsh/compaction-vs-dsh.md) |
| 執行上限 | [調整執行上限](operations/limits.md) | [執行上限查閱表](reference/limits.md) | |
| 子代理 | [限制背景子代理](operations/limits.md#限制背景子代理) | [子代理查閱表](reference/subagents.md) | [子代理怎麼運作](internals/subagents.md) |
| 時間與時區 | [升 Node 之前檢查時區名稱](operations/session-log.md#升-node-之前檢查時區名稱) | [時間讀數](reference/time-context.md) | [瀏覽器時區](internals/client-requests.md#瀏覽器時區) |
| 模型看到的工具 | | [工具目錄](reference/tool-catalog.zh.md)、[工具目錄原文](reference/tool-catalog.md) | |

## 嵌進別的系統

| 主題 | 怎麼做 | 查閱 | 內部 |
| --- | --- | --- | --- |
| 嵌入版對話框 | [把對話框放進自己的網頁](operations/embed-chat.md) | [嵌入版對話框查閱表](reference/embed-chat.md) | |
| 換票登入 | [開通嵌入換票登入](operations/embed-login.md) | [嵌入換票查閱表](reference/embed-login.md) | [嵌入登入怎麼運作](internals/embed-login.md) |

## 參與開發

- 提交與發版：[提交規則](development/contributing.md)、[發版](development/release.md)、[分支保護](../.github/rulesets/README.md)
- 程式碼：[程式碼規範](development/standards.md)、[Rust 核心底座的護欄](development/guardrails.md)、[護欄檢查工具](../tools/standard-check/README.md)、[來源與授權](ownership/)、[搬進來的套件](../harness/vendor/README.md)
- 網頁：[UI 規範](development/web-ui.md)、[架構](../web/ARCHITECTURE.md)、[元件](../web/COMPONENTS.md)、[token 表](../web/tokengen/token-table.md)、[solid-glass](../web/src/vendor/solid-glass/README.md)
- 評測：[評測的量測規矩](development/eval.md)
- 詞彙：[詞彙表索引](../GLOSSARY-MAP.md)
- 測試夾具：[請求基準檔](../harness/apps/harness/src/fixtures/request-baseline/README.md)、[TLS 測試憑證](../harness/native/sandbox-spawner/host/tests/fixtures/tls/README.md)

## 為什麼這樣做與改過什麼

### 決策

- [核心底座 vendor Cordis，agent loop 成為插件，插件遵守同一份規範](adr/0001-vendor-cordis-and-plugin-contract.md)
- [運行時不變量配套入口：分兩刀全部拿掉](adr/0002-invariant-companions-first-cut.md)
- [不掛 web 搜尋與抓取，也不做 Office 轉 PDF](adr/0003-no-web-search-no-office-to-pdf.md)
- [企業功能：自管身分、三種角色、對話隔離與可驗證的稽核](adr/0004-enterprise-identity-roles-audit.md)
- [Jev：未落地，不進產品路徑，落地要 operator 同意](adr/0005-jev-not-landed.md)
- [不為熱插拔而以 Rust 重寫容器](adr/0006-no-rewrite-container-in-rust.md)
- [項目倉庫分成 harness 與 web 兩個頂層目錄](adr/0007-harness-and-web-layout.md)
- [對話級插件容器進 Rust 組合行程，推翻 Q21](adr/0008-conversation-container-in-rust.md)
- [宿主的 MCP 連線在原地重起，開著的對話跟著恢復](adr/0009-mcp-open-conversations-recover.md)
- [模型 port 只有串流，一次性的呼叫者自己收完](adr/0010-model-port-stream-only.md)
- [TS 插件移進 Rust 時，服務名與方法形狀不變](adr/0011-move-to-rust-keeps-service-name-and-method-shape.md)

### 設計

- [agent loop 搬進每條對話的 Rust 組合行程](design/agent-loop-in-rust.md)
- [底座範圍與清單上每一列的去處](design/base-scope-and-row-destinations.md)
- [Cordis 與 rutis 的機制對照表](design/cordis-rutis-comparison.md)
- [對話級插件契約與內核語意](design/plugin-contract-and-kernel.md)

### 紀錄

- 版本：[版本說明](release-notes/)、[升級指南](upgrade-guide/)
- 持久化格式：[型別變更紀錄](persistence-changes/)
- 相依來源：[來源紀錄](ownership/)
