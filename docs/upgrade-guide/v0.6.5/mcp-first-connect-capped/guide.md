---
kind: upgrade-guide
description: per-thread 下第一次連 MCP server 最多等 5 秒，慢起的 server 第一條對話沒有它的工具
---

# 第一次連 MCP server 最多等 5 秒

## 變更

`serve` 的 `per-thread`（出廠值）下，對話向宿主取用 MCP 連線，舊版建立那一份的第一次取用等到連上或連線拋錯為止：
stdio 最多 30 秒，接了連線卻不回話的 HTTP server 沒有上限。現在最多等 5 秒，寫了 `failOnStartupError: true` 的列也一樣。

受影響的是握手加列工具超過 5 秒的 server（例如冷啟動要下載套件的 stdio server）：5 秒到了，這條對話照常開始、
沒有這一台的工具（寫了 `failOnStartupError: true` 的列這一條不掛），起動報告印 `still connecting after 5000ms`。
連線留在背景繼續連，下一條新對話用得到。另外，HTTP server 的一次連線嘗試超過 60 秒會丟掉、照 `reconnect` 重試。
`single` 不變。

## 遷移

1. 不必改任何檔或指令。
2. 起動報告出現 `still connecting after 5000ms`，而那台 server 本來就起得慢：讓它起得快（例如事先裝好套件，不要在啟動時下載），
   或在它起好之後再開對話。
3. 驗證：開一條新對話，工具清單裡有那一台的工具。
