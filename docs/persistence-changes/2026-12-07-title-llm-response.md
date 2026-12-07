---
description: "記錄一次持久化型別轉換與它的相容性確認。"
kind: persistence-change
---

# 2026-12-07-title-llm-response

## 摘要

新增一般事件類型 `session/title-llm-response`（#3796）：標題模型呼叫收到回覆之後記一顆，標 `ignorable`，酬載只有選填的 `finishReason?: string`（端點回的 `finish_reason`，沒回就沒有這個 key）。唯一的生產者是 `generateThreadTitle`（`harness/apps/harness/src/session-title-llm.ts`），回覆在時限內回來就記、標題收不收都記，所以關不掉推理的模型把輸出上限用完（`length`）時在日誌上看得到。沒有讀方讀它的酬載。會話格式版本不變。

## 目錄

- [聲明](#declaration)
- [相容性](#compatibility)
- [驗證](#verification)
- [開發備註](#dev-note)

<a id="declaration"></a>
## 聲明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-07-title-llm-response
baseline: false
changes:
  - root: "event:session/title-llm-response"
    previous: null
    after: "23b8ca969bc70e8e1a954e950bc4c5e7acd9e463214e08832101dfc3c55754b7"
    decision: same-version
```

<a id="compatibility"></a>
## 相容性

同版。新讀方讀舊紀錄：舊紀錄沒有這一顆，照舊。舊讀方讀新紀錄：這個類型不在舊版的 `known-event-types.ts` 裡，但每一顆都寫成 `ignorable: true`；TS 讀方的拒讀判準是「不認得而且沒標 ignorable」（`harness/packages/nexus-core/src/session-log.ts` 的 `isUnreadableSessionEvent`），Rust 讀方同一條（`harness/native/sandbox-spawner/host/src/session_log/verdict.rs` 掃描迴圈裡 `known_event_types` 與 `ignorable` 的判斷），所以舊讀方略過它，不拒讀、不判損壞、不截尾。它不進模型、不左右重建，略過是對的（同 `session/resumed`、`approval/decided` 標 ignorable 的理由，#507）。`model-call-index.ts` 不看位置歸屬，它夾在主呼叫起訖之間不影響歸屬。不需要拒絕訊號，不升版。

<a id="verification"></a>
## 驗證

`harness/apps/harness/src/session-title-llm.test.ts`：單元：回覆是 `stop`、`length`、沒有結束原因三種都記一顆 `session/title-llm-response`，`finishReason` 是端點回的那個（沒有就沒有這個 key）。產品路徑（`runCli --live`，假端點）：關不掉推理的模型與出廠那一筆都記下 `{ finishReason: 'stop' }`，關不掉推理的那一條斷言帶 `ignorable: true`，出廠那一份日誌經 `openJsonlSessionStore(...).open('cli', 'read').read()`（續接與唯讀共用的驗證）讀得回來。`pnpm --filter @nexus/harness run verify-persistence-changes` 通過；`known-event-types.test.ts`、`session-log-spec.test.ts` 通過。

<a id="dev-note"></a>
## 開發備註

無。
