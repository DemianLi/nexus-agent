---
kind: upgrade-guide
description: 掛了遙測的部署，收端每筆會話事件多三格識別屬性，其中 session.cwd 是主機上的絕對路徑。
---

# 遙測多送會話的格式版本、啟動目錄與上層會話

## 變更

- **舊行為：** 每筆會話事件的記錄只帶 `session.id`、`event.type`、`event.seq`，分叉來的再帶 `session.seed_length`。
- **新行為：** 同一批記錄另外帶：
  - `session.format_version`：正在跑的會話日誌格式版本（數字）。續接舊格式的日誌時也是目前版本。
  - `session.cwd`：serve 或 CLI 啟動時的工作目錄。不是 `--workspace`，也不是這條對話的私有工作區。
  - `session.parent_id`：分叉來的是來源 thread id，子代理是派它的主對話 id；其他會話沒有這個鍵。
- 哪些事件會送、什麼時候送、預設值都不變。收端的去重鍵仍是 `(session.id, event.seq)`，**不要**把 `session.format_version` 放進去：升級後重送的舊事件 `seq` 與內容不變，放進鍵裡會多存一份。

受影響的是：掛了遙測而且策略是 `feedback-only`（出貨的 OTel 插件），或自己寫了 `full` 後端的部署。`session.cwd` 是主機上的絕對路徑，可能含帳號名。沒掛遙測、或策略是 `disabled` 的不受影響。

## 遷移

1. 沒掛遙測或 `disabled` 的，什麼都不用做。
2. 收端的欄位清單或 schema 有白名單的，放行上面三個屬性。
3. 不想把啟動目錄送出主機的，加一條脫敏規則拿掉它。出貨的 OTel 插件沒有地方註冊規則，要另外寫一顆插件，例如 `redact-cwd.mjs`：

   ```js
   export default {
     name: 'redact-cwd',
     apply(registry) {
       registry.telemetry.redact((record) => {
         const { 'session.cwd': _, ...attributes } = record.attributes;
         return { ...record, attributes };
       });
     },
   };
   ```

   在 `--patch` 覆寫檔掛上它（`name` 是那個檔的絕對路徑；檔案的擁有者與權限要求見 [`operations.md`](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md)）：

   ```yaml
   - insert:
       - id: redact-cwd
         name: '/etc/nexus/redact-cwd.mjs'
   ```

4. 確認：送一則回饋，收端那一批記錄帶 `session.format_version`；套了第 3 步的沒有 `session.cwd`。
