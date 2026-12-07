---
kind: upgrade-guide
description: 拿掉 `history-source` 設定列，CLI 的 `--history-source` 只收 `log`：產品入口走不到 `state`、`shadow`；patch 或變更紀錄指到那一列會警告並跳過，裸組裝 `createNexusAgent` 的預設也從 `state` 改成 `log`。
---

# 模型歷史只從會話日誌推，`state`、`shadow` 走不到了

## 變更

- **舊行為：** `cordis.yml` 有一列 `history-source`（出廠 `source: log`），可以改寫成 `state`（把 LangGraph state 原樣送給模型）或 `shadow`（送 state，另拿日誌推出來的歷史比一次）；CLI 有 `--history-source <state|shadow|log>`；推不回模型歷史的老日誌續接失敗時，訊息列出兩條出路：把那一列寫成 `source: state`、或 CLI 帶 `--history-source state`。
- **新行為**（[#3728](https://github.com/DemianLi/nexus-agent/issues/3728)）：
  - 出廠清單沒有 `history-source` 這一列，設定層也沒有這一格；`serve` 與 CLI 一律從會話日誌推（`log`），找不到日誌或推不出來，那一輪就失敗，不退回 state。
  - CLI 的 `--history-source` 只收 `log`（跟不給一樣），`state`、`shadow` 與其他值當場拒收，訊息指到這份指南。
  - `--patch` 檔、變更紀錄或 `plugin disable／enable／config-*` 指到列 id `history-source`：警告「這一列已移除」並跳過，不寫紀錄、不報錯，行為仍是 `log`。用 `insert` 掛 `#settings/history-source` 的列，模組已不在，啟動時印「N 列沒有掛上」並照樣起來。
  - 老日誌續接失敗時，訊息的出路只剩「另開一條對話」（背景子代理是「另派一個新的」）；`source: state` 與 `--history-source state` 那兩條沒了。
  - 直接呼叫 `createNexusAgent` 的嵌入方：不給 `historySource` 時預設從 `state` 改成 `log`，沒有用 `attachSession` 接著會話日誌的話，第一次模型呼叫就拋「找不到這次模型呼叫的日誌…不退回 state」。`defaultHistorySource` 選項也拿掉了。
  - `--history-source` 與 `createNexusAgent` 的 `historySource` 型別仍在，`state`、`shadow` 的程式碼留在內部，之後才刪；產品入口走不到。

**受影響的是：** `--patch` 檔、變更紀錄或自己 copy 的 `cordis.yml` 寫了 `history-source` 那一列的部署（寫 `state` 或 `shadow` 的最需要看）；腳本或 CI 帶 `--history-source state|shadow` 的 CLI 使用者；手上有推不回模型歷史的老日誌、原本靠 `source: state` 續接的人；直接呼叫 `createNexusAgent`、沒接會話日誌的嵌入方。

## 遷移

1. 在 `--patch` 檔、`cordis.yml` 的 copy 與變更紀錄裡找 `id: history-source`，整列刪掉。不刪也起得來，但每次啟動警告那一列已移除或沒有掛上。
2. 腳本與 CI 裡的 `--history-source state` 與 `--history-source shadow` 拿掉；要明寫就寫 `--history-source log`，或乾脆不帶。
3. 有老日誌（推不回模型歷史的）要續接：沒有退回 `state` 的辦法，另開一條對話，舊日誌留著當紀錄。背景子代理的日誌推不回時，另派一個新的子代理。
4. 直接呼叫 `createNexusAgent` 的嵌入方：用 `attachSession(new SessionRegistry(<thread_id>))` 接上會話日誌，呼叫模型時 `configurable.thread_id` 跟它同一個；暫時沒法接的，明給 `historySource: 'state'` 撐到下一次升級（這條出路之後會跟 `state` 的程式碼一起刪）。
5. 確認：`serve` 或 CLI 啟動訊息沒有指到 `history-source` 的「已移除」「沒有掛上」行；`--history-source state` 當場回「只收 log」。
