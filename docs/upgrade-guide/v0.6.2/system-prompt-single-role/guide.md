---
kind: upgrade-guide
description: 出廠系統提示詞改成一句企業內部聊天機器人的角色，不再自稱 nexus-agent、不再講工作目錄，先讀後改的提示拿掉，核准政策句改短。
---

# 出廠系統提示詞改成一句角色

## 變更

模型看到的系統提示詞有四處不同：

| 部分 | v0.6.2 | 新版 |
| --- | --- | --- |
| 身分句 `You are an AI agent powered by nexus-agent.` | 有 | 沒有（`includeHarnessIdentity: false`） |
| `personaPrefix` | `You are a helpful assistant powered by the {{model}} model.` | 空字串；角色句改由核心規則講（[`system-prompt-core`](../system-prompt-core/guide.md)） |
| `personaSuffix` | `Your working directory is {{cwd}}.` | 空字串 |
| 先讀後改的兩句（`Read a file before editing it …`、`Read an existing file before overwriting it with write_file …`） | 有寫入工具時接上 | 沒有；`edit_file` 的規則由它的工具描述講 |

另外，核准政策那一句三種講法都改短了。會問人的那句現在是「需要核准的操作會經由核准管道問使用者；沒有管道時以拒絕收場。」，
一律回絕的兩句以「需要核准的動作一律自動回絕」開頭（背景子代理那句前面多「你是背景子代理，沒人可問：」）。

先讀後改的檢查本身沒有改：沒讀過的既有檔，`edit_file` 與 `write_file` 照樣被拒，拒絕訊息講怎麼補救。
`write_file` 的工具描述仍寫著新建或整檔取代不必先讀，所以模型覆寫既有檔時可能先被拒一次、讀過再重試。

受影響的：

- **沒有覆寫 `system-prompt` 那一列的部署**：模型不再被告知自己叫 nexus-agent、也不再被告知工作目錄是 `/`。
- **自己覆寫了 `system-prompt` 那一列的部署**：三格照你寫的值，不受出廠值影響；沒寫 `includeHarnessIdentity` 時仍是開的。
  先讀後改與核准政策那兩部分一樣會變。
- **照 [`approval-policy-in-prompt`](../../v0.5.19/approval-policy-in-prompt/guide.md) 的指令比對日誌的人**：那條 `grep` 找的是舊句子，改用下面第 3 步。

## 遷移

1. 要新的出廠行為：不用改任何設定。覆寫過 `system-prompt` 那一列又想跟上的，照 [`system-prompt-core`](../system-prompt-core/guide.md) 的遷移第 1 步寫（`config` 是整份替換）。
2. 要回到舊的身分與工作目錄說法：在覆寫檔把三格寫成 `includeHarnessIdentity: true` 與上表「v0.6.2」的兩個字串，格式見
   [`docs/operations.md`〈部署方的身分與 persona〉](../../../operations.md#部署方的身分與-persona)。先讀後改與核准政策的舊句子沒有設定可以換回。
3. 確認：開一條新會話跑一輪，看會話日誌裡 `request/system` 那一筆（它記的是實際送出的系統提示詞全文）：

   ```bash
   grep -h '"request/system"' ~/.nexus-agent/sessions/<那一次的目錄>/*/session.v*.jsonl | grep -oE 'internal chatbot assistant|需要核准的(操作|動作)'
   ```

   用出廠值時兩個都要印出來。會話日誌的位置見 [`docs/operations.md`〈會話日誌〉](../../../operations.md#會話日誌)。
