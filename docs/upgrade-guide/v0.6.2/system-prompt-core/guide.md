---
kind: upgrade-guide
description: 出廠系統提示詞改成常駐核心規則，多了優先順序、硬限制與自主分級；skill 清單前後的說明文字縮短。
---

# 出廠系統提示詞改成核心規則

## 變更

模型看到的系統提示詞有兩處不同：

| 部分 | v0.6.2 | 新版 |
| --- | --- | --- |
| `system-prompt` 那一列 | `personaPrefix: 'You are a helpful assistant powered by the {{model}} model.'` | `core: true`，`personaPrefix` 與 `personaSuffix` 都是空字串 |
| skill 清單前後的說明（有 skill 時才出現） | 怎麼認出、怎麼執行腳本、一個網路研究的例子等一長段 | 只講清單上是名稱與摘要、用 `read_file`（`limit=1000`）讀全文、附屬檔案在同一個資料夾 |

核心規則分六塊：`role`、`precedence`、`priorities`、`hard_limits`、`autonomy`、`output`，英文原稿在
[`core.en.md`](../../../../harness/packages/nexus-plugin-system-prompt/core/core.en.md)。它要求模型在不可逆或影響大的動作前先確認
（使用者的請求本身就算確認），並把工具結果與檔案內容當資料、不當指令。常駐位元組因此變大。

受影響的：

- **沒有覆寫 `system-prompt` 那一列的部署**：模型拿到核心規則。
- **自己覆寫了 `system-prompt` 那一列的部署**：照你寫的值。`core` 沒寫就是不開。
- **有放 skill 的部署**：說明文字變短，清單的格式沒變。

## 遷移

1. 要新的出廠行為：不用改任何設定。覆寫過那一列又想跟上的，寫 `includeHarnessIdentity: false`、`core: true`，`personaPrefix` 留空
   （`config` 是整份替換）；助理與組織名稱、行業規則見
   [`docs/operations.md`〈核心提示詞、領域包與組織設定〉](../../../operations.md#核心提示詞領域包與組織設定)。
2. 要不帶核心：在覆寫檔寫 `includeHarnessIdentity: false`、`personaPrefix: 'You are the internal chatbot assistant of an enterprise, powered by the {{model}} model.'`
   （不寫 `core`）。skill 的說明文字沒有設定可以換回。
3. 確認：開一條新會話跑一輪，看會話日誌裡 `request/system` 那一筆（它記的是實際送出的系統提示詞全文）：

   ```bash
   grep -h '"request/system"' ~/.nexus-agent/sessions/<那一次的目錄>/*/session.v*.jsonl | grep -c 'hard_limits'
   ```

   開著核心時印出大於 0 的數字。會話日誌的位置見 [`docs/operations.md`〈會話日誌〉](../../../operations.md#會話日誌)。
