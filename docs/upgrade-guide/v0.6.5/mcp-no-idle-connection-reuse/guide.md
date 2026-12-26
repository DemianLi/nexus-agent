---
kind: upgrade-guide
description: 宿主連 HTTP MCP server 不再重用連線，有 session 的 server 開多台而分流沒設黏著時工具呼叫會失敗
---

# 宿主連 HTTP MCP server 不再重用閒置連線

## 變更

經宿主連 MCP 的路徑：`serve` 的 `per-thread`（出廠值）、macOS 原生的組合路徑，與 CLI 的 `--composition`。舊版重用閒置的 HTTP 連線，server 剛好收掉那一條時工具呼叫會失敗。現在每個請求開新連線，走代理時也一樣。

代價是每次請求重新建 TCP 連線，https 還要做 TLS 握手。

受影響的是同時符合這四項的部署：server 講舊協定（`initialize`）、回應帶 `Mcp-Session-Id`、開兩台以上、前面逐連線分流而沒有黏著。請求會落到不認得那個 session 的那一台、回 404，宿主判掉線重連，工具呼叫失敗（`session expired (HTTP 404)` 或 `server is disconnected`），或那條對話沒有這一台的工具。

`single` 與不帶 `--composition` 的 CLI 不變。

## 遷移

1. 只有一台，或 server 不發 `Mcp-Session-Id`：不必改任何東西。
2. 開多台而且發 session id：在前面的負載平衡器設黏著，讓同一個 session（照 `Mcp-Session-Id` 標頭）或同一個來源固定到同一台。
3. 驗證：開幾條新對話，各呼叫一次那一台的工具，都要成功。
