---
kind: upgrade-guide
description: CLI 多了 `--composition`：打開時多起一個 `nexus-composition` 子行程、插件經內核組裝；預設不變。
---

# CLI 加 `--composition`：多起一個組合行程

## 變更

- **舊行為：** CLI 只有一種跑法：一個 Node 行程，插件經 Cordis 樹組裝。
- **新行為**（[#3469](https://github.com/DemianLi/nexus-agent/issues/3469)）：
  - 加 `--composition`，CLI 多起一個 `nexus-composition` 子行程（Rust），CLI 的 Node 行程自己當葉子，清單上 `contract: 'v2'` 的插件經內核組裝，不載入 Cordis。**預設不開，不加旗標時行為不變。**
  - 組合行程的位置：環境變數 `NEXUS_COMPOSITION_BIN`，沒設就找監督行程旁邊的 `nexus-composition`；找不到或起不來，CLI 起不來（退出碼 1）。
  - 只有 v2 契約的插件掛得上；不是 `contract: 'v2'` 的列（舊契約的函式插件）在這個模式下沒有掛上。
  - 會話日誌與 MCP 照舊在 Node 行程裡。
  - 組合行程先死時 CLI 以 70 結束；CLI 結束時組合行程跟著結束。
  - 行程模型與開銷見 [`operations.md`](../../../operations.md)〈CLI 的行程模型：`--composition`〉。

受影響的是：想用 `--composition` 的人，與用行程數、子行程名稱做監控或沙箱白名單的部署（開了旗標的 CLI 會多一個 `nexus-composition` 子行程，並在系統暫存目錄建一個 `nxc-` 開頭的資料夾放它的 socket 與期望樹檔；跑完、跑壞、起動失敗或以 70、71 結束時移除，CLI 被 SIGKILL 時留下）。

## 遷移

1. 不用 `--composition` 的，什麼都不用做。
2. 要用的：確認 `nexus-composition` 在 `NEXUS_COMPOSITION_BIN` 或監督行程旁邊；清單與 `--patch` 裡要掛的插件都是 v2 契約。
3. 沙箱或監控白名單要放行 CLI 起 `nexus-composition` 與暫存目錄的 socket。
4. 確認：`--composition` 跑一輪，輸出與沒加旗標時一樣，結束後 `ps` 看不到 `nexus-composition`。
