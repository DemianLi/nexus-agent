---
kind: upgrade-guide
description: 組合模式下，擋得住或藏得掉工具呼叫的插件裝不上時，對話不再照開。
---

# 組合模式：限制工具的插件裝不上，對話不開

## 變更

- **舊行為：** 不在必掛名單上的插件裝不上（缺依賴、`apply` 失敗、登記時撞名），那一列掉了、講明原因，對話照開。
- **新行為**（[#4401](https://github.com/DemianLi/nexus-agent/issues/4401)）：組合模式下，`contract: 'v2'` 的插件只要 manifest 的 `hooks` 宣告了 `tools:gate`、`thread:gate`、`tools:gateRules`、`thread:admit`、`thread:tools/execute`、`tools/pre-execute` 或 `tools/execute`，它那一列裝不上（缺依賴、`apply` 失敗、撞名、組 thread 時失敗、宿主要的服務版本不合）時這條對話開不起來，原因指名這一列。出貨的與部署方自己的都算。出貨的插件裡有 `mcp`、`submit-record`、`workspace-changes`、`sandbox-policy`。`mcp` 列寫了 `failOnStartupError: true` 而 server 連不上時，以前少掛照開、現在對話不開；沒寫（預設）的只警告，跟以前一樣。
- **不變：** 讀清單那一步就掉的（模組載不進來、設定驗不過）仍照舊：不在必掛名單上的只掉那一列、對話照開。這種插件的限制在那時不生效，要自己看起動與重讀的警告。

受影響的：用 `--composition` 或 `per-thread` 組合模式、清單上有這類插件的部署。其他插件與 Cordis 樹那一側不變。

## 遷移

1. 找出清單上宣告了上面任一種 `hooks` 的插件列。
2. 讓它們掛得上：修掉缺的依賴、撞名的工具或命令名。用不到的那一列寫 `disabled: true`。
3. 確認：開一條新對話。起不來時 serve 的日誌有 `起不來：` 那一段，標出是哪一列。
