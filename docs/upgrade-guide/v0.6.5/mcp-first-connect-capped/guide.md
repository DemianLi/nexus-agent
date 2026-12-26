---
kind: upgrade-guide
description: 經宿主第一次連 MCP server 最多等 5 秒，慢起的 server 第一條對話與 CLI `--composition` 沒有它的工具
---

# 第一次連 MCP server 最多等 5 秒

## 變更

經宿主連 MCP 的路徑：`serve` 的 `per-thread`（出廠值）、macOS 原生的組合路徑，與 CLI 的 `--composition`。舊版建立那一份連線的第一次取用
等到連上或連線拋錯為止：stdio 最多 30 秒，接了連線卻不回話的 HTTP server 沒有上限。現在最多等 5 秒，寫了 `failOnStartupError: true` 的列也一樣。

受影響的是握手加列工具超過 5 秒的 server（例如冷啟動要下載套件的 stdio server）：5 秒到了，這條對話照常開始、沒有這一台的工具
（寫了 `failOnStartupError: true` 的列這一條不掛）。各列依序取用，卡住幾台就加幾次 5 秒。

- `serve`：起動報告印 `still connecting after 5000ms`，連線留在背景繼續連，連上之後開的對話用得到。
- CLI `--composition`：一次執行只有一次對話，沒有下一條，這種 server 每次執行都沒有工具。

`single` 與不帶 `--composition` 的 CLI 不變。

## 遷移

1. 不必改任何檔或指令。
2. 起動報告出現 `still connecting after 5000ms`，而那台 server 本來就起得慢：讓它起得快（例如事先裝好套件，不要在啟動時下載），
   `serve` 也可以等它起好之後再開對話。HTTP server 行程沒重起、舊請求一直不回、只對新請求恢復回應時，再開對話也沒有工具，
   要 `developer-admin` 在「MCP 連線」按「重連」。
3. CLI `--composition` 要用到起得慢的 server 而又沒法讓它變快的：拿掉 `--composition`。
4. 驗證：開一條新對話，工具清單裡有那一台的工具。
