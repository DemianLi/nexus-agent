---
kind: upgrade-guide
description: "會話日誌升到格式 58：新版接過的對話，舊版打不開。"
---

# 會話日誌升到格式 58

## 變更

- **舊行為**：v0.8.0 把對話寫成 `session.v57.jsonl`。
- **新行為**：舊對話第一次打開時，就算只看不說話，同一個會話目錄也會多出一份 `session.v58.jsonl`，之後寫在這一份。從它分叉也一樣。原來的 `session.v57.jsonl` 不動，但不含之後的內容。只是列出或搜尋，不會轉檔。
- **受影響的**：要退回 v0.8.0 的人，以及自己讀 `sessions/` 的腳本。v0.8.0 會以格式太新拒絕打開新版建立或接過的對話。

新版多記了什麼，見 [`session-store.ts`](../../../../harness/packages/nexus-core/src/session-store.ts) 檔頭的 `## 58`。

## 遷移

1. 升級前停掉 `serve`，備份 harness home，步驟見[升級與回滾](../../../operations/upgrade.md)。
2. 自己讀日誌的腳本，改成讀會話目錄裡版號最大的 `session.v<N>.jsonl`，並接受 header 的 `version` 是 58、多一格 `eventsBeforeV58`。
3. 升級後打開一條舊對話。它的會話目錄裡有 `session.v58.jsonl`，而且之前的對話都在，就改好了。
