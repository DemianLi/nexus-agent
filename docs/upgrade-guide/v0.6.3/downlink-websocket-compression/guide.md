---
kind: upgrade-guide
description: 瀏覽器下行的 WebSocket 出廠改成壓縮，`serve` 的記憶體與 CPU 用量變高。
---

# 下行 WebSocket 出廠開壓縮

## 變更

- **舊行為：** `/threads/mux` 與 `/embed/threads/mux` 的訊息不壓縮。
- **新行為**（[#3571](https://github.com/DemianLi/nexus-agent/issues/3571)）：客戶端提出 permessage-deflate 時照它壓縮，上線位元組變少，`serve` 每條連線的記憶體與 CPU 變高。數字見 [`operations.md`〈下行 WebSocket 的壓縮〉](../../../operations.md#下行-websocket-的壓縮)。
- 既有的 `downlink` 覆寫檔沒寫 `webSocketCompression` 的，也是開著。

**受影響的是：** 主機記憶體或 CPU 抓得很緊、同時開很多分頁的 `serve` 部署。

## 遷移

1. 要維持舊行為，在覆寫檔的 `downlink` 列設 `webSocketCompression: false`，重起 `serve`。
2. 確認：瀏覽器開發者工具看那條 WebSocket 的回應標頭，沒有 `Sec-WebSocket-Extensions` 就是沒壓。
