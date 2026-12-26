---
description: "記錄一次持久化型別轉換與它的相容性確認。"
kind: persistence-change
---

# 2026-12-17-turn-labels

## 摘要

新增三種一般事件類型（#3950），都寫在一輪之外、標 `ignorable`、不進模型：`turn/label-request`（送給旁路分類模型的那一次請求：`labeler`、`turnSeq`、`route`、`system`、`messages`、`maxTokens`、選填的 `reasoningEffort`、`topicsVersion`、選填的 `answerTruncated: true`）；`turn/label`（分類結果：`turnSeq`、`topic`、`status`、`topicsVersion`）；`turn/label-correction`（管理員的人工更正：同 `turn/label` 的四格加 `by`）。`turnSeq` 指那一題的人話 `turn/start {kind:'message'}`。生產者是 `harness/apps/harness/src/turn-labels/turn-label-llm.ts` 的 `labelTurn`（前兩種）與 `turn-labels/turn-label-writer.ts` 的 `applyCorrection`（第三種）；讀方是同目錄的 `effectiveTurnLabels`、`turnLabeled`。會話格式版本不變。

## 目錄

- [聲明](#declaration)
- [相容性](#compatibility)
- [驗證](#verification)
- [開發備註](#dev-note)

<a id="declaration"></a>
## 聲明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-17-turn-labels
baseline: false
changes:
  - root: "event:turn/label"
    previous: null
    after: "34862fe88302bc1477af56d69757f6c1b311c1e5b53c0625c8680f531522ed6a"
    decision: same-version
  - root: "event:turn/label-correction"
    previous: null
    after: "b66dd39c010044804705f2f507674858d1b9974e141f75e20541e748516b1539"
    decision: same-version
  - root: "event:turn/label-request"
    previous: null
    after: "2e205a5528041a33b4804f70d7cdd6f16cc8c66bb9d3ab9c6b09f59a86e10819"
    decision: same-version
```

<a id="compatibility"></a>
## 相容性

同版。新讀方讀舊紀錄：舊紀錄沒有這三種，那些題目就是未標記，`label-backfill` 補得上，其餘照舊。舊讀方讀新紀錄：這三種不在舊版的 `known-event-types.ts` 裡，但每一顆都寫成 `ignorable: true`；TS 讀方的拒讀判準是「不認得而且沒標 ignorable」（`harness/packages/nexus-core/src/session-log.ts` 的 `isUnreadableSessionEvent`），Rust 讀方同一條（`harness/native/sandbox-spawner/host/src/session_log/verdict.rs` 掃描迴圈裡 `known_event_types` 與 `ignorable` 的判斷），所以舊讀方略過，不拒讀、不判損壞、不截尾。它們不進模型、不左右重建，略過是對的（同 `session/title-llm-response`）。新讀方另外在 `session-log-validation.ts` 的 `assertStoredRelationships` 驗 `turnSeq` 指到更早的一顆人話，寫入端只在那種位置寫，所以只擋寫壞的紀錄。不需要拒絕訊號，不升版。

<a id="verification"></a>
## 驗證

`harness/apps/harness/src/turn-labels/turn-label-llm.test.ts`：請求與標籤的形狀、`ignorable: true`。`turn-labels/turn-label-writer.test.ts`：更正寫下 ignorable 的 `turn/label-correction` 並蓋過模型標籤；讀盤時 `turnSeq` 不是更早的人話就拒開（三種各一條）。產品路徑 `turn-labels/turn-label-serve.test.ts`（`runServe --live`，假端點）：落盤的日誌裡有 `turn/label-request`、`turn/label`、`turn/label-correction`，都帶 `ignorable: true`。`pnpm --filter @nexus/harness run verify-persistence-changes` 通過；`known-event-types.test.ts`、`session-log-spec.test.ts` 通過。

<a id="dev-note"></a>
## 開發備註

無。
