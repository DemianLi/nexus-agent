---
kind: upgrade-guide
description: CLI 的 `--composition` 多起一個 `nexus-host`，MCP 與會話日誌改經組合行程；預設不變。
---

# CLI 的 `--composition` 再多起一個宿主

## 變更

- **舊行為：** `--composition` 只多起一個 `nexus-composition`，MCP 由 Node 行程每列自己連，會話日誌由 Node 行程寫。
- **新行為**（[#3470](https://github.com/DemianLi/nexus-agent/issues/3470)）：加 `--composition` 時：
  - CLI 另起一個 `nexus-host`（只給這條對話用），CLI 自己扮宿主的監督行程；`nexus-composition` 帶 `--host-socket` 連它。
  - MCP 的連線在宿主上，Node 行程只送 server 的名字，由組合行程代發。**這個模式下 stdio 的 MCP server 不能用**（宿主不連 stdio 的列，包裝還沒搬進宿主），HTTP 的可以。
  - 會話日誌由組合行程寫（帶 `--session-log-root`）；讀、續接照舊在 Node 行程，檔案格式不變，serve 與 CLI 寫的同一條對話可以互讀。
  - 宿主的位置：環境變數 `NEXUS_HOST_BIN`，沒設就找 `nexus-composition` 旁邊的 `nexus-host`；找不到或起不來，CLI 起不來（退出碼 1）。
  - 不加 `--composition` 的 CLI 行為不變。
  - 行程模型見 [`operations.md`](../../../operations.md)〈CLI 的行程模型：`--composition`〉。

受影響的是：用 `--composition` 的人，與用行程數、子行程名稱做監控或沙箱白名單的部署（開了旗標的 CLI 多一個 `nexus-host` 子行程；暫存目錄的 `nxc-` 資料夾多放宿主的清單與 socket）。

## 遷移

1. 不用 `--composition` 的，什麼都不用做。
2. 要用的：確認 `nexus-host` 在 `NEXUS_HOST_BIN` 或 `nexus-composition` 旁邊；用到 stdio 的 MCP server 的，改成 HTTP，或先不用 `--composition`。
3. 沙箱或監控白名單要放行 CLI 起 `nexus-host`。
4. 確認：`--composition` 跑一輪，結束後 `ps` 看不到 `nexus-host` 與 `nexus-composition`。
