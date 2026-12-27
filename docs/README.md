# 文件地圖

## 安裝與升級

| 主題 | 怎麼做 | 查閱 | 內部 |
| --- | --- | --- | --- |
| 安裝與啟動 | [跑起來](../README.md#跑起來)、[用 systemd 常駐](operations.md#用-systemd-常駐)、[在 Docker 裡跑](operations.md#在-docker-裡跑) | | |
| 升級與回滾 | [升級與回滾](operations.md#升級與回滾) | [升級指南](upgrade-guide/)、[版本說明](release-notes/) | |
| 核對安裝內容 | [核對安裝內容](operations.md#核對安裝內容) | | |

## 主機與網路

| 主題 | 怎麼做 | 查閱 | 內部 |
| --- | --- | --- | --- |
| 多人共用主機 | [多人共用主機的部署清單](operations.md#多人共用主機的部署清單) | | |
| 行程模型 | [行程模型](operations.md#行程模型single-與-per-thread) | | [沙箱行程](../harness/native/sandbox-spawner/README.md)、[插件樹內核](internals/kernel-semantics.md) |
| 檔案圍堵 | [檔案圍堵](operations.md#檔案圍堵) | | |
| 反向代理 | [放在反向代理後面](operations.md#放在反向代理後面) | | |
| 綁內網位址 | [直接綁內網位址](operations.md#直接綁內網位址--host-加-tls) | | |
| 經代理連外 | [經代理連外](operations.md#經代理連外) | | |
| 壓縮 | [HTTP 回應](operations.md#壓縮-http-回應gzip)、[下行 WebSocket 的壓縮](operations.md#下行-websocket-的壓縮) | | |

## 日常管理

| 主題 | 怎麼做 | 查閱 | 內部 |
| --- | --- | --- | --- |
| 帳號與登入 | [帳號密碼登入](operations.md#帳號密碼登入)、[帳號管理與角色](operations.md#帳號管理與角色) | | |
| 瀏覽器會話 | [瀏覽器會話的安全約束](operations.md#瀏覽器會話的安全約束) | | |
| 金鑰與憑證 | [金鑰放哪裡](operations.md#金鑰放哪裡) | | [受管憑證檔](internals/credentials-file.md) |
| MCP 連線 | [MCP 連線管理](operations.md#mcp-連線管理) | | [宿主的 MCP 連線](host-mcp.md)、[MCP 插件](../harness/packages/nexus-plugin-mcp/README.md) |
| 插件清單 | [plugin 清單](operations.md#plugin-清單) | [工具目錄](tool-catalog.zh.md)、[工具目錄原文](tool-catalog.md) | [插件契約](internals/plugin-contract.md) |
| 伺服器日誌 | [伺服器日誌的等級與格式](operations.md#伺服器日誌的等級與格式) | | |
| 探針與指標 | [探針與指標](operations.md#探針與指標) | | |
| 成本與觀測 | | [成本與觀測分頁的口徑與限制](operations.md#成本與觀測分頁的口徑與限制) | |
| 評測 | [評測](operations.md#評測) | | [量測規矩](development/eval.md) |

## 對話

| 主題 | 怎麼做 | 查閱 | 內部 |
| --- | --- | --- | --- |
| 會話日誌 | [會話日誌](operations.md#會話日誌)、[已刪除存放區](operations.md#已刪除存放區) | [持久化型別目錄](reference/persistence-catalog.md)、[型別圖](reference/persistence-schema.json) | |
| 接續對話 | [接著上一次跑下去](operations.md#接著上一次跑下去)、[重送同一句話](operations.md#重送同一句話請求編號) | | [重放的對照](internals/vs-dsh/conversation-replay-vs-dsh.md)、[中斷回合的對照](internals/vs-dsh/interrupted-turn-and-invariant-vs-dsh.md) |
| 壓縮對話 | | | [壓縮的對照](internals/vs-dsh/compaction-vs-dsh.md) |
| 執行上限 | [執行上限](operations.md#執行上限) | | |
| 核准 | [核准](operations.md#核准)、[前景子代理的核准](operations.md#前景子代理的核准) | | |
| 子代理 | [背景子代理](operations.md#背景子代理)、[點名子代理](operations.md#點名子代理) | | |
| 時區 | [瀏覽器時區](operations.md#瀏覽器時區client_time_zone) | | |

## 嵌進別的系統

| 主題 | 怎麼做 | 查閱 | 內部 |
| --- | --- | --- | --- |
| 嵌入版對話框 | [`<nexus-chat>`](embed-chat.md)、[本機模擬模式](embed-chat.md#本機模擬模式)、[開發時接上另一台主機](embed-chat.md#開發時接上另一台主機的-serve) | [屬性](embed-chat.md#屬性)、[可覆寫的外觀](embed-chat.md#可覆寫的外觀) | |
| 宿主頁工具 | [宿主頁工具](embed-chat.md#宿主頁工具) | | |
| 換票登入 | [嵌入方換票登入](operations.md#嵌入方換票登入)、[宿主頁這一側](embed-chat.md#換票登入) | | |

## 參與開發

- 提交與發版：[提交規則](development/contributing.md)、[發版](development/release.md)、[分支保護](../.github/rulesets/README.md)
- 程式碼：[程式碼規範](development/standards.md)、[來源與授權](ownership/)、[搬進來的套件](../harness/vendor/README.md)
- 網頁：[UI 規範](development/web-ui.md)、[架構](../web/ARCHITECTURE.md)、[元件](../web/COMPONENTS.md)、[token 表](../web/tokengen/token-table.md)、[solid-glass](../web/src/vendor/solid-glass/README.md)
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
