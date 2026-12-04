---
kind: upgrade-guide
description: "出廠停用 `echo`、goal、`submit_record` 三列（`/goal` 與 `submit_record` 的核准閘門一起不在）；系統提示詞與工具描述改成英文，模型一律用繁體中文回覆；送給模型的工具參數 schema 拿掉 `$schema` 與 `additionalProperties: false`。"
---

# 內建工具與系統提示詞瘦身

## 變更

為了讓常駐內容放得進地端的上下文（[#3515](https://github.com/DemianLi/nexus-agent/issues/3515)）：

- **出廠停用三列**，CLI 與 serve 都一樣：
  - `goal`：`create_goal`、`get_goal`、`update_goal` 三支工具與 `/goal` 命令不在，目標不會自己續行。`--goal-driver`、`--max-goal-rounds`（serve 另有 `--no-goal-driver`）
    照樣收，但沒有目標域時什麼都不做；啟動時印的「續行」那一行改說「沒有作用」。
  - `submit-record`：`submit_record` 工具與它的核准閘門一起不在。出廠啟用的列因此沒有任何一位登記的核准閘門。
  - `echo`：接線檢查用的工具不在。出廠假模型腳本的第一步改成呼叫 `ls`。
- **系統提示詞與工具描述改成英文**。模型一律用繁體中文（zh-TW）回覆，只有使用者明確要求英文時才用英文；舊版沒有這條規則。
- **送給模型的工具參數 schema 少兩個欄位**：`$schema` 與 `"additionalProperties": false`。MCP 工具與宿主頁的 `page__` 工具也一樣；
  標了 `strict` 的工具原樣送。執行端驗參數照舊。
- 領域包（`system-prompt` 列的 `domainPack`）的建議長度從 800 字改成 1,500 token，仍然只是建議。

受影響的：用 `/goal` 或靠目標續行的使用方式；靠 `submit_record` 寫 CSV 的流程；用 `--patch` 把工具名寫成 `echo`、goal 三支或
`submit_record` 的設定與假模型腳本；比對送出請求本文的測試或代理伺服器。

## 遷移

要留著哪一項，就在 `--patch` 覆寫檔打開那一列，只寫要的：

```yaml
- id: goal
  disabled: false
- id: submit-record
  disabled: false
- id: echo
  disabled: false
```

確認：帶同一份 patch 跑 `--dump-config`，那幾列不再有 `disabled: true`。打開之後常駐的工具 schema 會變大。

自己寫的假模型腳本（`#settings/scripted-model`）若呼叫了上面停用的工具，打開對應的列，或改掉腳本裡的工具名。
