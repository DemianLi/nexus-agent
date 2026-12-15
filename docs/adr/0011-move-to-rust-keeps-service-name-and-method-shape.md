# TS 插件移進 Rust 時，服務名與方法形狀不變

這條規則原本只在 repo 外的 ADR-001「Rust 底座加 TS plugin 的 harness 架構」（demian 給的 claude.ai artifact，repo 讀不到）；repo 裡只剩封存研究文件的轉述（`git show archive/docs-2026-11:.docs/core-base-rust-reeval-2026-11-08.md` 第 78 行，2026-11-08）。#2573 決定 1（demian 2026-12-15）要引它，所以照轉述把條文寫進 repo：**TS 插件成為熱路徑時移到 Rust；移動時不可改變服務名與方法形狀；要不要移用 trace 統計判斷，不憑經驗。** 移動前後，呼叫那個服務的插件與宿主程式碼不必改：它們仍按同一個服務名拿到同一組方法、同樣的參數與回傳形狀，差別只在實作跑在哪個行程。

## Consequences

- 規則管的是容器上的服務（插件經服務表拿到的那些，清單與底座列見 [`docs/design/base-scope-and-row-destinations.md`](../design/base-scope-and-row-destinations.md) §4.2）。不是容器服務的介面不歸它管：`LoopAgent` 不在服務表上，#2573 決定 1 把它收成窄把手不違反這條（[`docs/design/agent-loop-in-rust.md`](../design/agent-loop-in-rust.md) 決定 1）。
- 「用 trace 統計判斷」今天沒有對應的量具；搬移的卡各自量（例如 #2573 決定 8 的量具）。
