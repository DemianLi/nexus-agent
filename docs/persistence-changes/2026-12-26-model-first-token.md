---
description: "記錄一次持久化型別轉換與它的相容性確認。"
kind: persistence-change
---

# 2026-12-26-model-first-token

## 摘要

新增一般事件類型 `model/first-token`（#3460）：`data` 只有 `modelCall`，指回它的 `model/start`，標 `ignorable`。一次模型呼叫第一段非空的文字或推理到達時寫一筆，它的 `time` 就是首字時刻；生產者是 `harness/packages/nexus-core/src/model-call-scope.ts` 的 `beginFirstToken`，讀方是 `session-stats.ts`。它不進模型、不左右重建。會話格式版本不變。

## 目錄

- [聲明](#declaration)
- [相容性](#compatibility)
- [驗證](#verification)
- [開發備註](#dev-note)

<a id="declaration"></a>
## 聲明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-26-model-first-token
baseline: false
changes:
  - root: "event:model/first-token"
    previous: null
    after: "5fb5500235067a89aa14b394e4c08c8894b839a7e8e359c964edbf9ef920185e"
    decision: same-version
```

<a id="compatibility"></a>
## 相容性

同版。新讀方讀舊紀錄：舊紀錄沒有這個事件，`session-stats` 的首字延遲與解碼那幾格缺席（不是 0），其餘照舊。舊讀方讀新紀錄：舊版的 `known-event-types.ts` 沒有它，但每一顆都寫成 `ignorable: true`；TS 讀方的拒讀判準是「不認得而且沒標 ignorable」（`session-log.ts` 的 `isUnreadableSessionEvent`），Rust 讀方（`harness/native/sandbox-spawner/host/src/session_log/verdict.rs`）同一條，所以舊讀方略過，不拒讀、不判損壞、不截尾。不需要拒絕訊號，不升版。

<a id="verification"></a>
## 驗證

`harness/apps/harness/src/first-token.test.ts`：兩個 loop 下事件的時刻、`ignorable: true` 與指回的 `model/start`。`harness/packages/nexus-core/src/session-stats.test.ts`：沒有首字的日誌那幾格缺席。`pnpm --filter @nexus/harness run verify-persistence-changes` 通過。

<a id="dev-note"></a>
## 開發備註

無。
