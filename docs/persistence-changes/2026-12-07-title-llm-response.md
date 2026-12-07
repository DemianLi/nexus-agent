---
description: "記錄一次持久化型別轉換與它的相容性確認。"
kind: persistence-change
---

# 2026-12-07-title-llm-response

## 摘要

新增一般事件類型 `session/title-llm-response`（#3796）：標題模型呼叫收到回覆之後記一顆，酬載只有選填的 `finishReason?: string`（端點回的 `finish_reason`，沒回就沒有這個 key）。唯一的生產者是 `generateThreadTitle`（`harness/apps/harness/src/session-title-llm.ts`），不論標題收不收都記，所以關不掉推理的模型把輸出上限用完（`length`）時在日誌上看得到。沒有讀方讀它的酬載。會話格式版本不變。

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

同版。新增一般事件類型：舊紀錄沒有這一顆，新讀方照舊。舊讀方讀新紀錄：這個類型在舊版的 `known-event-types.ts` 裡沒有，舊讀方照未知事件類型的既有規則處理（與新增 `session/title-llm-request` 時相同的路徑：讀盤只驗信封與 `request/header`、`tool/result` 兩條資料規則）；全 repo 沒有執行期程式碼讀這個事件的酬載，`model-call-index.ts` 不看位置歸屬，所以它夾在主呼叫起訖之間不影響歸屬。不需要拒絕訊號，不升版。

<a id="verification"></a>
## 驗證

`harness/apps/harness/src/session-title-llm.test.ts`：標題請求收到 `stop` 與 `length` 的回覆都記一顆 `session/title-llm-response`，`finishReason` 是端點回的那個；產品路徑（假端點）上關不掉推理的模型標題帶 `stop` 收尾並記下。`pnpm --filter @nexus/harness run verify-persistence-changes` 通過；`session-log-spec.test.ts` 通過。

<a id="dev-note"></a>
## 開發備註

無。
