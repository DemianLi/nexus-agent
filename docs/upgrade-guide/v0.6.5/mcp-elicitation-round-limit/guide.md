---
kind: upgrade-guide
description: "MCP 工具一次呼叫最多回答 10 輪反問；連問超過 10 輪的 server 改成以工具錯誤收尾。"
---

# MCP 反問加上 10 輪上限

## 變更

影響接了新協定（`2026-07-28`）MCP server、而且該 server 一顆呼叫會反問超過 10 輪的部署。兩種 agent loop 都是。

- **舊行為**：client 不限輪數。真人一直回答就一直問下去；由系統回絕時靠工具時限收尾，`langgraph` 不會停。
- **新行為**：回答滿 10 輪後 server 還要問，這顆呼叫以工具錯誤收尾：`MCP tool "<工具>" on server "<server>" still asked for input after 10 rounds; giving up`。剛好 10 輪、第 11 次給結果的照常成功。上限不能設定。

## 遷移

1. 找出你的 server 裡一次呼叫會連問超過 10 輪的工具。
2. 把它改成每輪多問幾個欄位（一份表單可以有多個欄位），或拆成多顆工具。
3. 確認改好：叫那顆工具走完一遍，結果不是上面那句錯誤。
