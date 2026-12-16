---
kind: upgrade-guide
description: 上行命令的結果全換成 { ok, value | error } 外殼、業務錯誤碼改成底線，照舊讀 result 的 wire 客戶端會讀錯。
---

# 上行命令結果統一外殼，錯誤碼改成底線

## 變更

- **舊行為：** `/threads/:id/commands/:method` 成功回應的 `result` 有三種寫法：`{ ok, value | error }`、裸的 `{ accepted: true }`／`{ run_id }`／`{ commands }`／`{ skills }`，以及 `slash.run` 的 `{ kind, … }`。業務錯誤碼有底線、連字號、`deliverable/` 前綴三種寫法。
- **新行為**（[#3324](https://github.com/DemianLi/nexus-agent/issues/3324)）：
  - 28 支命令的 `result` 都是 `{ ok: true, value }` 或 `{ ok: false, error: { code, … } }`。原本裸的那幾支，舊的 `result` 整個搬進 `value`：`run.start` 是 `{ ok: true, value: { run_id } }`，`run.cancel`、`queue.update`、`subagent.send`、`subagent.interrupt` 是 `{ ok: true, value: { accepted: true } }`，`slash.list`、`skill.list`、`slash.run` 同理。
  - `input.respond` 不再回 `run_id`，回 `{ ok: true, value: { accepted: true } }`；接著跑的那一輪從下行看。
  - 錯誤碼一律底線：`version-conflict`→`version_conflict`、`target-not-found`→`target_not_found`、`note-blank`→`note_blank`、`note-too-large`→`note_too_large`、`goal-not-found`→`goal_not_found`、`goal-not-active`→`goal_not_active`、`goal-stale`→`goal_stale`、`deliverable/no-anchor`→`deliverable_no_anchor`、`deliverable/not-found`→`deliverable_not_found`、`deliverable/not-regular-file`→`deliverable_not_regular_file`、`deliverable/not-text`→`deliverable_not_text`、`deliverable/too-large`→`deliverable_too_large`。
  - 回饋的四支命令遇到「這條 thread 從沒開過」一律回 `{ ok: false, error: { code: 'target_not_found' } }`（`feedback.put`、`feedback.delete` 另帶 `messageId`）。原本 `feedback.record` 回傳輸層的 `invalid_argument`，`feedback.list` 回空清單。
  - `@nexus/wire` 的 client 在執行期照結果表驗回應：信封不對、`id` 對不上、`result` 不照表，回傳輸層的 `invalid_response`。多出沒宣告的欄位剝掉、記一筆 console 警告。下行四個核心 channel 的 `data` 形狀不對（含 `null`）的那一顆丟掉、記警告，不斷線。

受影響的：自己打 wire 上行、或用舊版 `@nexus/wire` client 讀 `result` 的客戶端。同版的 web 與嵌入版 `<nexus-chat>` 已一起改好，不受影響。server 收的參數不變。

## 遷移

1. 讀上行結果的地方先看 `result.ok`，成功時從 `result.value` 取原本的欄位。例如 `run.start` 的 `result.run_id` 改讀 `result.value.run_id`，`slash.run` 的 `result.kind` 改讀 `result.value.kind`。
2. 讀 `input.respond` 的 `run_id` 的，拿掉；要知道接著那一輪，從下行的 `lifecycle` 與 `messages` 取。
3. 比對業務錯誤碼的字串照〈變更〉那張對照換成底線，搜尋程式裡的 `-not-`、`goal-`、`note-`、`version-conflict`、`deliverable/`。
4. 回饋命令處理「thread 從沒開過」的，`feedback.record` 改看 `error.code === 'target_not_found'`，`feedback.list` 把它當成沒有評分。
5. 用 `@nexus/wire` client 的，把 `invalid_response` 當成命令失敗處理（同 `invalid_argument`，重送同一個請求不會變好）。
6. 確認：對一條開過的 thread 送 `run.cancel`，`result` 是 `{"ok":true,"value":{"accepted":true}}`；對一條沒開過的 thread 送 `feedback.list`，`result` 是 `{"ok":false,"error":{"code":"target_not_found"}}`。格式的完整樣本見 `harness/packages/nexus-wire/uplink-result-vectors.json`。
