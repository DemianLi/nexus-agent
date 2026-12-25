---
kind: upgrade-guide
description: 組合模式下，擋得住或藏得掉工具呼叫的插件裝不上時，對話不再照開。
---

# 組合模式：限制工具的插件裝不上，對話不開

## 變更

- **舊行為：** 不在必掛名單上的插件裝不上（缺依賴、`apply` 失敗、登記時撞名），那一列掉了、講明原因，對話照開。
- **新行為**（[#4401](https://github.com/DemianLi/nexus-agent/issues/4401)）：組合模式下，`contract: 'v2'` 的插件只要 manifest 的 `hooks` 宣告了 `tools:gate`、`thread:gate`、`tools:gateRules`、`thread:admit`、`thread:tools/execute`、`tools/pre-execute` 或 `tools/execute`，它那一列裝不上時這條對話開不起來，原因指名這一列。出貨的與部署方自己的都算。「裝不上」包括缺依賴、`apply` 失敗、撞名、組這條對話時逐 thread 的來源拋錯，以及提供的宿主服務版本不合。
- **兩種情況對話照開：** 設定在讀清單時就驗不過（必掛名單上的照舊起不來，其餘掉了、講明原因）；模組載不進來（讀不到 manifest，認不出它宣告了什麼）。這兩種要自己看日誌的警告。
- **出貨的插件裡多出來的是 `mcp` 與 `submit-record`。** `mcp` 在組這條對話時拋錯的情況都算，例如組合行程沒帶 `--host-socket`、`failOnStartupError: true` 而連不上。沒寫 `failOnStartupError` 的 server 連不上仍只是警告。

受影響的：用 `--composition` 或 `per-thread` 組合模式、清單上有這類插件的部署。其他插件與 Cordis 樹那一側不變。

## 遷移

1. 找出清單上宣告了上面任一種 `hooks` 的插件列。
2. 讓它們掛得上：修掉缺的依賴、撞名的工具或命令名、版本不合的宿主服務。用不到的那一列寫 `disabled: true`。
3. 確認：開一條新對話，日誌裡沒有這幾列的警告。開不起來時 serve 的日誌有 `建不起來：組裝失敗` 或 `起不來：` 那一段，指名是哪一列。
