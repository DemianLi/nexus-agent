---
kind: upgrade-guide
description: "出貨清單上五列 `@nexus/core/*` 改成 `@nexus/plugin-*` 插件；`@nexus/core` 不再有這五個子路徑，也不再匯出它們的 `NexusPlugin` 物件。"
---

# 五列 `@nexus/core/*` 設定列改成 `@nexus/plugin-*` 插件

## 變更

- **舊行為：** 出貨清單（`cordis.yml`）上的 `repeat-reminder`、`tool-result-pruner`、`summarization`、`observation-policy`、`model-usage`
  五列，`name` 是 `@nexus/core/<列 id>`；`@nexus/core` 匯出同名子路徑與 `repeatReminderPlugin`、`toolResultPrunerPlugin`、
  `summarizationPlugin`、`observationPolicyPlugin`、`modelUsagePlugin` 五個 `NexusPlugin`。
- **新行為**（[#3415](https://github.com/DemianLi/nexus-agent/issues/3415)）：五列的 `name` 是 `@nexus/plugin-<列 id>`，
  各自是 `contract: 'v2'` 的插件套件。列 id、`config` 的欄位與預設值、`disabled` 的語意都沒變；設定改經插件提供的宿主服務
  （`repeatReminder`、`toolResultPruning`、`summarization`）送到宿主。`@nexus/core` 拿掉五個子路徑
  （`./repeat-reminder`、`./tool-result-pruner`、`./summarization`、`./observation-policy`、`./model-usage`）與上面五個 `NexusPlugin` 物件；
  設定的 schema、`resolve*` 函式與服務名常數仍在 `@nexus/core` 根入口；三顆有設定的插件經新的定義套件 `@nexus/core-settings` 取用它們（插件不能 import `@nexus/core`）。

**受影響的是：**

- 自己的 `cordis.patch.yml` 或 `--patch` 用 `insert` 加進 `@nexus/core/<這五個>` 的，或用 `name:` 指到它們的。以列 id 覆寫 `config` 或 `disabled` 的**不受影響**。
- 自己的程式碼 `import` 了 `@nexus/core/<這五個子路徑>` 或那五個 `NexusPlugin` 物件的。
- 讀會話日誌 header 的外部工具：header 裡這五列的 `name` 會變成新的 specifier（舊會話的 header 不改寫，照樣可以接續）。

## 遷移

1. 把 patch 裡的 `name: '@nexus/core/<列 id>'` 改成 `name: '@nexus/plugin-<列 id>'`；只用列 id 覆寫的不用動。
2. 把 `import … from '@nexus/core/<子路徑>'` 改成 `from '@nexus/core'`（常數、schema、`resolve*`），或直接用 `@nexus/plugin-<列 id>`（`manifest`、`plugin`）。
3. 確認：`--dump-config` 印出的五列 `name` 是新的 specifier，`config` 值與升級前一樣；服務照常啟動。
