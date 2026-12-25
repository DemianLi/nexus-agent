---
kind: upgrade-guide
description: per-thread 與 CLI --composition 下第一次連 MCP server 最多等 5 秒；HTTP 握手單一請求超過 60 秒的 server 連不上
---

# 第一次連 MCP server 最多等 5 秒

## 變更

`serve` 的 `per-thread`（出廠值）與 CLI 的 `--composition` 下，對話向宿主取用 MCP 連線，舊版建立那一份的第一次取用等到連上或連線拋錯為止：
stdio 最多 30 秒，接了連線卻不回話的 HTTP server 沒有上限。現在最多等 5 秒，寫了 `failOnStartupError: true` 的列也一樣。

受影響的是握手加列工具超過 5 秒的 server（例如冷啟動要下載套件的 stdio server）：5 秒到了，這條對話照常開始、
沒有這一台的工具（寫了 `failOnStartupError: true` 的列這一條不掛），起動報告印 `still connecting after 5000ms`。
`serve` 的連線留在背景繼續連，連上之後開的新對話用得到。CLI 的 `--composition` 只有這一次對話、沒有下一條，這一次就是沒有。
多台是依序取用，等的時間會相加。

另外，HTTP server 握手裡的每個請求（`initialize`、`tools/list` 的每一頁等）最久 60 秒，沒有設定可調；超過那一次嘗試失敗、照 `reconnect` 重試
（寫了 `failOnStartupError: true` 的列不在背景重試，下一次取用才重起）。舊版 `per-thread` 沒有這個上限，
所以**單一握手請求固定超過 60 秒的 HTTP server 以前連得上、現在連不上**。工具呼叫的時限不變。
`single` 與沒加 `--composition` 的 CLI 不變。

## 遷移

1. 不必改任何檔或指令。
2. 起動報告出現 `still connecting after 5000ms`，而那台 server 本來就起得慢：讓它起得快（例如事先裝好套件，不要在啟動時下載），
   或（`serve`）在它起好之後再開對話。CLI 的 `--composition` 沒有下一條對話：只能讓它起得快，或拿掉 `--composition`。
3. HTTP server 的 `initialize` 或某一頁 `tools/list` 固定超過 60 秒（日誌印 `timed out after 60s`）：
   等多久都連不上，也沒有設定可調。讓那台 server 的那個請求在 60 秒內回；`single` 用的 TS SDK 預設每個請求也是 60 秒。
4. 驗證：開一條新對話，工具清單裡有那一台的工具。
