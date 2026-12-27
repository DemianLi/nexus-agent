---
kind: upgrade-guide
description: "撞到步數上限時，`turn/failed` 與 wire 上的失敗訊息改成一句中文，不再以 `Recursion limit of` 開頭。"
---

# 步數上限的失敗訊息改成中文

## 變更

影響讀會話日誌或直接接 wire 的腳本與客戶端，兩種 agent loop 都是。CLI 的 stderr 與退出碼不變。

- **舊行為**：`turn/failed` 的 `message`、`error.message` 與失敗的 `lifecycle` frame 是 `Recursion limit of N reached without hitting a stop condition. …`（`langgraph` 另接排錯網址）。背景子代理撞到上限時，給主對話的通知是 `Background subagent <id> failed before it finished.`。
- **新行為**：三處訊息都是「步數用完了，還沒整理出回答就停了下來。查詢結果可能不完整，不能當成結論；可以接著問，或把範圍縮小再試。」，失敗碼仍是 `UNKNOWN`。英文原文只進伺服器日誌。背景子代理的通知改成 `Background subagent <id> ran out of steps before it finished.`。

受影響的：用訊息開頭的 `Recursion limit of` 認這種失敗的腳本與客戶端（[native 步數上限的錯誤碼改名](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/upgrade-guide/v0.6.2/native-step-limit-code/guide.md)的遷移步驟就是這樣教的）。

## 遷移

1. 在你的程式裡搜尋 `Recursion limit of`。
2. 讀會話日誌或 wire 的：改認訊息開頭的「步數用完了」。升級前寫下的會話日誌仍是英文原文，要讀舊檔就兩種都認。
3. 讀 CLI 的：不用改，認退出碼 2 或 stderr 都照舊。
4. 確認改好：讓 serve 的一輪撞到上限（把 `recursion-limit` 那一列的 `config.limit` 設小），檢查你的判斷式認得到這次失敗。
