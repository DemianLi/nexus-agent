---
kind: upgrade-guide
description: "`per-thread` 下對話行程沒起來時，wire 的錯誤碼從 `unknown_error` 改成 `thread_process_down`（多一欄 `cause`），訊息也改了。"
---

# 對話行程沒起來的錯誤碼改名

## 變更

只影響 `--process-model per-thread`（Docker 部署的預設）上直接接 wire 的客戶端。隨附的網頁同一版一起改了。

- **舊行為**：開下行、讀取或下指令時對話行程沒起來，回 `error: "unknown_error"`，死因只寫在 `message` 裡。
- **新行為**：回 `error: "thread_process_down"`，多帶 `cause`（`heap`、`memory`、`host-oom`、`stalled`、`crash`、`protocol`）。`message` 改指 serve 的日誌與監督行程的稽核檔。停機中仍回 `server_closing`。
- **新增**：下行開著時對話行程死掉，收線之前會多送一顆 `method: "process/down"` 的框。不認得的 `method` 跳過即可。

受影響的：把 `unknown_error` 當成「可以重試」判斷、而不認得新碼的客戶端；比對舊 `message` 字樣的腳本。

## 遷移

1. 客戶端裡把 `unknown_error` 當暫時失敗重試的地方，一併認 `thread_process_down`。
2. 比對「對話行程沒起來（…），原因記在監督行程的稽核檔」的腳本，改讀 `cause` 欄位。
3. 確認改好：在 `per-thread` 下讓一條 thread 的行程起不來，檢查客戶端收到 `thread_process_down` 之後照它該做的重試。欄位與框的形狀見 [`operations.md`](../../../operations.md)〈行程模型：`single` 與 `per-thread`〉。
