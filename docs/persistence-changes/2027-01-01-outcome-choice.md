---
description: "記錄一次持久化型別轉換與它的相容性確認。"
kind: persistence-change
---

# 2027-01-01-outcome-choice

## 摘要

會話格式 57 → 58（#4799）。多一種事件 `tool/outcome-choice`，記下使用者對「結果不明」的呼叫選了什麼；`interrupt/raised` 多一格選填的 `outcome`；header 多一格選填的 `eventsBeforeV58`，記開頭有幾筆是 58 以前寫的。`SessionHeader` 與 `JsonlHeaderLine` 的 `version` 字面量從 57 變 58。

## 目錄

- [聲明](#declaration)
- [相容性](#compatibility)
- [驗證](#verification)
- [開發備註](#dev-note)

<a id="declaration"></a>
## 聲明

```yaml persistence-change
schemaVersion: 1
id: 2027-01-01-outcome-choice
baseline: false
changes:
  - root: "JsonlHeaderLine"
    previous: "2026-12-07-account-thread-owner"
    after: "245fb09662bbd42e0d7d263283638f26e4a663cdf28389a3e5d8837d6331f2c0"
    decision: version-bump
  - root: "SessionHeader"
    previous: "2026-12-07-account-thread-owner"
    after: "69710938bf00149faf5717f7cf6309aeaf908413aff61b6d8403bc43326f9bdc"
    decision: version-bump
  - root: "event:interrupt/raised"
    previous: "2026-10-23-initial"
    after: "b7bac3fd861e8d16568b15a14660d69c78466447df7192e908dc1c98ac68532d"
    decision: version-bump
  - root: "event:tool/outcome-choice"
    previous: null
    after: "0d55504c174cd3bbdf32792501a75ade03b80c2ad9310bfd3eac919b6d52fa28"
    decision: version-bump
```

<a id="compatibility"></a>
## 相容性

升版。選擇左右續接之後擋不擋工具，57 的讀方略過它會把答過的當成沒答，所以 `tool/outcome-choice` 不標 `ignorable`；57 的 header 白名單會把帶 `eventsBeforeV58` 的好檔判成壞檔。升版讓 57 在讀之前就以格式太新拒讀。58 的讀方讀 57 以前的檔：沒有這幾樣，事件照讀；續接轉檔時事件原樣複製，header 換版號並補 `eventsBeforeV58`（搬過來的筆數，0 筆就不寫）。回滾：被 58 碰過的 thread，57 打不開。

<a id="verification"></a>
## 驗證

`packages/nexus-core/src/session-log-data-rules.test.ts`：新事件與 `outcome` 的每一格，合格的收、不合格的拒。`packages/nexus-core/src/session-format.test.ts`：版本邊目錄從 1 連續走到 58，`eventsBeforeV58` 的算法。`apps/harness/src/session-generation-writer.test.ts`：57 以前的檔續接後事件逐位元組相同、舊檔不動。`apps/harness/src/thread-fork-wire.test.ts` 與 `serve-thread-fork.test.ts`：分叉的界線。`apps/harness/src/session-format-fixtures.test.ts`：已出貨各版的凍結夾具照樣讀得對。`harness/native/sandbox-spawner` 的 `cargo test -p nexus-host --features test-hooks`：組合行程的核對，與 Rust 讀今天 TS 寫入器寫的 58 快照。

<a id="dev-note"></a>
## 開發備註

無。
