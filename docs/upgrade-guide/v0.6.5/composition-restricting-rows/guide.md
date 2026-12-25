---
kind: upgrade-guide
description: 組合模式下，擋得住或藏得掉工具呼叫的插件裝不上時，對話不再照開。
---

# 組合模式：限制工具的插件裝不上，對話不開

## 變更

- **舊行為：** 不在必掛名單上的插件裝不上（缺依賴、`apply` 失敗、登記時撞名），那一列掉了、講明原因，對話照開。
- **新行為**（[#4401](https://github.com/DemianLi/nexus-agent/issues/4401)）：組合模式下，`contract: 'v2'` 的插件只要 manifest 的 `hooks` 宣告了 `tools:gate`、`thread:gate`、`tools:gateRules`、`thread:admit`、`thread:tools/execute`、`tools/pre-execute` 或 `tools/execute`，它那一列裝不上（缺依賴、`apply` 失敗、撞名、組 thread 時失敗、宿主要的服務版本不合）時這條對話開不起來，原因指名這一列。出貨的與部署方自己的都算。出貨的插件裡有 `mcp`、`submit-record`、`workspace-changes`、`sandbox-policy`。唯一的例外是出貨的 `mcp`：寫了 `failOnStartupError: true` 而那台 server 起不來（連不上、逾時、憑證或沙箱包不起來、列不出工具）時，只掉那一列、講明原因，對話照開，跟以前一樣（它的閘門規則只管自己那台的工具）。`mcp` 因別的原因裝不上（server 活著而工具撞名或閘門登記不上、同一個 `serverName` 掛兩次、缺依賴、宿主要的服務版本不合等）照上面那句，對話不開。部署方自己的插件沒有這個例外。沒寫 `failOnStartupError`（預設）的 `mcp` 列連不上只警告，跟以前一樣。
- **不變：** 讀清單那一步就掉的（模組載不進來、設定驗不過）仍照舊：不在必掛名單上的只掉那一列、對話照開。這種插件的限制在那時不生效，要自己看起動與重讀的警告。

受影響的：用 `--composition` 或 `per-thread` 組合模式、清單上有這類插件的部署。其他插件與 Cordis 樹那一側不變。

## 遷移

1. 找出清單上宣告了上面任一種 `hooks` 的插件列。
2. 讓它們掛得上：修掉缺的依賴、撞名的工具或命令名。用不到的那一列寫 `disabled: true`。
3. 確認：開一條新對話。開不起來時看 serve 的日誌，有兩種寫法，都指名那一列：
   - 啟動時或內核裝列那一步掉的：`起不來：N 列必掛的沒有掛上。這一次掉了的全部：`，那一列標 `〔必掛〕`。
   - 組這條對話時才掉的（例如 `mcp` 的撞名、同一個 `serverName` 掛兩次）：`[thread] "<對話 id>" 建不起來：組裝失敗：N 個不能少掛的條目沒有掛上。這一次掉了的全部：`，那一列標 `〔不能少掛〕`。
