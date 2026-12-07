---
description: "記錄一次持久化型別轉換與它的相容性確認。"
kind: persistence-change
---

# 2026-12-07-account-thread-owner

## 摘要

會話格式 56 → 57（#3755）：帳號登入的人開的 root 在 header 寫 `owner: { userId: <帳號 id> }`，不帶 `embedOrigin` 與 `profile`。header 的鍵與型別結構不變（`owner`、`embedOrigin` 54 起就是選填），變的是讀盤驗證收的組合：54 起 `owner` 只跟 `embedOrigin`、`profile: 'embed'` 一起出現，57 起也可以單獨出現。`SessionHeader` 與 `JsonlHeaderLine` 的 `version` 字面量從 56 變 57。

## 目錄

- [聲明](#declaration)
- [相容性](#compatibility)
- [驗證](#verification)
- [開發備註](#dev-note)

<a id="declaration"></a>
## 聲明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-07-account-thread-owner
baseline: false
changes:
  - root: "JsonlHeaderLine"
    previous: "2026-11-10-mention-delegation-tool"
    after: "2b2d23697d3554f80f67d79b5dd1cabfa0fc03628b286013ac1af7ece4556fbe"
    decision: version-bump
  - root: "SessionHeader"
    previous: "2026-11-10-mention-delegation-tool"
    after: "673b6e439bfb349c7bd14c2e5df813ce2bc89eeb6f3f81ef46a229bf79669ffd"
    decision: version-bump
```

<a id="compatibility"></a>
## 相容性

升版，不同版：型別圖只有版號字面量變，但 56 的讀盤驗證要求 `owner` 與 `embedOrigin` 同進同出，讀到只帶 `owner` 的 header 會拒成 `SessionCorruptionError`，把好檔判成壞檔；升版讓 56 在讀之前就以格式太新拒讀。57 的讀方讀 56 以前的檔：沒有 `owner` 的照舊是沒有擁有者（帳號裡只有開發者管理員打得開，主機擁有者照開），嵌入 thread 的三格照 54 讀；續接改寫 header 時只動 `version`，不補 `owner`。回滾：被 57 碰過的 thread，56 打不開。

<a id="verification"></a>
## 驗證

`packages/nexus-core/src/session-format.test.ts`：版本邊目錄從 1 連續走到 57。`apps/harness/src/session-format-fixtures.test.ts`：已出貨各版（含 v56）的凍結夾具今天照樣讀得對。`apps/harness/src/session-log-spec.test.ts` 與 `session-log-vectors.test.ts`：給 Rust 的共用表與向量跟 57 一致；`harness/native/sandbox-spawner` 的 `cargo test -p nexus-host --features test-hooks`：Rust 讀得了今天 TS 寫入器寫的 57 快照，v56 的凍結夾具在 header 被拒。快照情境用 `src/snapshot/refresh.ts` 離線重產：快照以帳號登入跑，三份 `session.v57.jsonl` 與原本的 56 只差版號與 header 的 `"owner":{"userId":"serve-test"}`，Rust 讀得了這種只帶 `owner` 的 header。

<a id="dev-note"></a>
## 開發備註

無。
