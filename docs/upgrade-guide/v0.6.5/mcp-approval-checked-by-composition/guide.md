---
kind: upgrade-guide
description: serve 的組合行程照啟動時的核准設定檢查 MCP 呼叫；執行期放寬 `approval` 而沒重啟，原本會過的呼叫現在被拒。
---

# MCP 的呼叫改由組合行程檢查有沒有人工核准

## 變更

- **舊行為：** `approval` 只由對話行程判。執行期經變更紀錄放寬某台 server 的 `approval`，下一個新對話就照放寬後的做。
- **新行為**（[#4261](https://github.com/DemianLi/nexus-agent/issues/4261)）：`per-thread` 加組合模式、開著會話日誌的 serve，組合行程另外照**啟動時**的 `approval` 檢查每一次 `tools/call`。啟動時要問的工具，沒有對得上的人工核准就拒，工具結果會寫「改過 `approval` 要重啟才生效」。收緊不受影響：新對話照樣多問。
- 檢查的範圍與仍擋不住的，見 [`mcp-host.md`](../../../internals/mcp-host.md#核准檢查) 的〈核准檢查〉。

受影響的是：在 serve 不重啟的情況下放寬 `approval`（`default` 改成 `allow`、`exempt` 加名字）的部署。CLI、單行程與 macOS 原生 serve 不變。

## 遷移

1. 沒有在執行期放寬過 `approval` 的，什麼都不用做。
2. 放寬過的：重啟 serve。
3. 確認：開新對話叫那支工具，不再被拒，serve 的日誌沒有「拒絕 mcp_call」。
