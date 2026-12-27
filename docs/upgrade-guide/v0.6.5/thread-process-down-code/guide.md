---
kind: upgrade-guide
description: "`per-thread` 下對話行程沒起來時，wire 的錯誤碼從 `unknown_error` 改成 `thread_process_down`（多一欄 `cause`），訊息也改了。"
---

# 對話行程沒起來的錯誤碼改名

## 變更

只影響 `per-thread`（Linux 與 Docker 部署的出貨行程模型）上直接接 wire 的客戶端。隨附的網頁讀取失敗與叫醒子代理時認得新碼；下行收到新碼或 `process/down` 都照舊自動重連。

- **舊行為**：開下行、讀取或下指令時對話行程沒起來，回 `error: "unknown_error"`，死因只寫在 `message` 裡。
- **新行為**：回 `error: "thread_process_down"`，多帶 `cause`（`heap`、`memory`、`host-oom`、`stalled`、`crash`、`protocol`）。`message` 改指 serve 的日誌與監督行程的稽核檔。停機中仍回 `server_closing`。
- **新增**：下行開著時對話行程死掉，收線之前會多送一顆 `method: "process/down"` 的框。不認得的 `method` 跳過即可。監督行程還沒回報行程死了時，前台最多扣住下行 3 秒，所以行程還活著、自己斷開下行的，客戶端最多晚 3 秒看到斷線。

受影響的：把 `unknown_error` 當成「可以重試」判斷、而不認得新碼的客戶端；比對舊 `message` 字樣的腳本。

## 遷移

1. 客戶端裡靠 `unknown_error` 處理這個情形的地方改認 `thread_process_down`；`unknown_error` 的處理留著，監督行程不在、請求轉送途中行程死掉時仍回它。下行收到 `thread_process_down`（或 `process/down` 框）時，不要自動重連：行程很可能照原樣再死，讓使用者決定要不要再開。
2. 比對「對話行程沒起來（…），原因記在監督行程的稽核檔」的腳本，改讀 `cause` 欄位。
3. 確認改好：在 `per-thread` 下讓一條 thread 的行程起不來，檢查客戶端收到 `thread_process_down` 之後停下來、沒有反覆重開。欄位與框的形狀見 [`operations.md`](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md)〈行程模型：`single` 與 `per-thread`〉。
