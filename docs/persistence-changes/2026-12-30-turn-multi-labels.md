---
description: "記錄一次持久化型別轉換與它的相容性確認。"
kind: persistence-change
---

# 2026-12-30-turn-multi-labels

## 摘要

每題可以貼最多五個主題（#4656）。`turn/label` 與 `turn/label-correction` 多一格選填的 `topics`（兩個以上才寫，含第一個的完整一串）；`topic` 保持必填、仍是第一個。`turn/label-request` 多一格選填的 `questionTruncated: true`。`turn/label` 同一題可能有第二顆（重貼），以最後一顆為準。會話格式版本不變。

## 目錄

- [聲明](#declaration)
- [相容性](#compatibility)
- [驗證](#verification)
- [開發備註](#dev-note)

<a id="declaration"></a>
## 聲明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-30-turn-multi-labels
baseline: false
changes:
  - root: "event:turn/label"
    previous: "2026-12-17-turn-labels"
    after: "d6f5964fdd9a27c91aa5ed179c10d6d85f6539b48f7de3a45440def0d9901d13"
    decision: same-version
  - root: "event:turn/label-correction"
    previous: "2026-12-17-turn-labels"
    after: "c0b29162705a0619927c681e53d4ec4a29657ddd9fcebc29de1c0885a7c028f2"
    decision: same-version
  - root: "event:turn/label-request"
    previous: "2026-12-17-turn-labels"
    after: "1d463285a2ffd2f435c90d7c4f98626a3331c02db0b9b9970e001f0bef42b1b6"
    decision: same-version
```

<a id="compatibility"></a>
## 相容性

同版。新讀方讀舊紀錄：沒有 `topics` 就當成只有 `topic` 一個（`labelTopics`）。舊讀方讀新紀錄：v0.8.0 的讀法只挑 `turnSeq`、`topic`、`status`、`topicsVersion`，多出的格子略過，讀到第一個主題；同一題第二顆 `turn/label` 照它原本的規則以最後一顆為準。這三種紀錄本來就標 `ignorable`、不進模型、不左右重建。

<a id="verification"></a>
## 驗證

`turn-labels/turn-label-llm.test.ts`：兩個以上寫 `topics`、一個不寫；重貼寫第二顆並沿用答了沒。`turn-labels/turn-label-writer.test.ts`：只改答了沒時整串沿用。`pnpm --filter @nexus/harness run verify-persistence-changes` 通過。

<a id="dev-note"></a>
## 開發備註

無。
