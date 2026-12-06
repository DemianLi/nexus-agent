---
kind: upgrade-guide
description: 選配外掛 `@nexus/plugin-quickjs` 與它的 `run_javascript` 工具整個拿掉；patch 檔掛了它的那一列會在啟動時掉掉並警告。
---

# 選配外掛 quickjs（`run_javascript`）拿掉了

## 變更

- **舊行為：** `@nexus/plugin-quickjs` 是選配外掛，不在出廠清單；部署方在 patch 檔用 `insert` 掛上它，模型就多一個 `run_javascript` 工具，在隔離的 QuickJS 直譯器裡求值一段 JavaScript。
- **新行為**（[#3736](https://github.com/DemianLi/nexus-agent/issues/3736)，屬 [#3629](https://github.com/DemianLi/nexus-agent/issues/3629) 的代碼減量）：套件、`run_javascript` 工具與它的 `quickjs-emscripten` 相依都刪了，沒有替代的內建外掛。patch 檔還掛著它的那一列，啟動時模組載不進來，那一列掉掉、其餘照樣起來，警告裡指到這份指南。
- 出廠清單本來就沒掛它，沒掛的部署不受影響。
- 舊會話日誌裡已經寫下的 `run_javascript` 工具呼叫與結果照舊讀得開；網頁上那幾張卡改用一般工具卡的畫法。
- v0.5.19 那份 `quickjs-default-stack-size` 指南描述的是舊版行為，保留不動。

**受影響的是：** 在 `cordis.patch.yml` 或 `--patch` 檔用 `insert` 掛了 `@nexus/plugin-quickjs` 的部署；靠模型呼叫 `run_javascript` 算東西的使用情境。

## 遷移

1. 在 `cordis.patch.yml` 與每個 `--patch` 檔裡找 `name: '@nexus/plugin-quickjs'` 的 `insert` 列（常見 id 是 `quickjs`），整列刪掉。不刪也起得來，但每次啟動警告那一列沒有掛上；刪了 `insert` 列、卻還留著指到 id `quickjs` 的 `disabled`、`config` 覆寫，也要一起刪：警告會指到本指南，並跳過那一條。
2. 變更紀錄與 `plugin disable／enable／config-*` 指到列 id `quickjs` 時，回「這一列已移除」那句話，不寫紀錄；把那幾筆紀錄清掉即可。
3. 還需要讓模型算東西的部署，沒有內建替代：可在 `--workspace` 開沙箱，由 `execute` 工具跑指令，或自己掛一個提供該能力的 MCP server。
4. 外部插件的 `package.json` 若相依 `@nexus/plugin-quickjs`，拿掉那條相依與對 `RUN_JAVASCRIPT_TOOL_NAME` 的引用。
5. 確認：啟動訊息沒有指到 `@nexus/plugin-quickjs` 或 `quickjs` 的「沒有掛上」「已移除」行。
