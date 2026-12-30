---
kind: upgrade-guide
description: "補標籤的 --from、--to 只寫日期時，從 UTC 改成照台灣時間；資料目錄多一個有對話內容的檔。"
---

# 統計的時區

## 變更

- **補標籤的日期**：`nexus-label-backfill` 的 `--from`、`--to` 只寫日期時，舊版當成那天的 00:00 UTC，也就是台灣時間早上 8 點。新版照統計的時區，出廠是 `Asia/Taipei`，所以同一個指令涵蓋的範圍早 8 小時。`--to` 一樣不含那一天。受影響的：用日期呼叫它的排程和腳本。帶時區的完整時間不變。
- **補標籤的版本**：新版的 `nexus-label-backfill` 只認新版的 serve。serve 還是舊版時會說沒有 serve 在收件。
- **資料目錄**：serve 啟動後會在背景建 `turn-stats.sqlite`，給統計用。它有提問與回答的原文，權限是 `0600`，最多跟會話日誌差不多大。serve（`per-thread` 時是前台）多用約 100 MB 記憶體。

## 遷移

1. 確認資料目錄所在的磁碟，剩下的空間比 `sessions/` 大。
2. 部署不在台灣時間的，在 patch 檔設定時區，例如：

   ```yaml
   - id: turn-stats
     config:
       timeZone: Asia/Tokyo
   ```

3. 補標籤的指令要維持原本的範圍，就把日期改成完整時間，例如 `--from 2026-12-01T00:00:00+00:00`。
4. 更新後先重啟 serve，再跑 `nexus-label-backfill`。用 `--dry-run` 看請求數，跟預期一樣就改好了。

降回舊版時，`turn-stats.sqlite` 可以留著，也可以在 serve 停著時刪掉。
