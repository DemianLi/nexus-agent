---
kind: upgrade-guide
description: "自己寫的插件叫 session-persistence 的，升級後掛不上；原本靠它開著的會話日誌會關掉，帶 --session-log 或 --sandbox 的 serve 起不來。"
---

# 插件名 `session-persistence` 只給出貨的那一列

## 變更

1. **同名的插件**
   - 舊行為：自己寫的插件也叫 `session-persistence` 時照樣掛上。出貨的那一列關著的話，會話日誌會因為它而打開，MCP 的核准檢查卻沒開，也沒有警告。
   - 新行為：這種列不掛，啟動時印 `警告：N 列沒有掛上`，會話日誌開不開只看 `@nexus/core/session-persistence` 那一列。
   - 日誌原本靠這種列開著的，帶 `--session-log` 或 `--sandbox` 的 serve，和帶 `--resume` 或 `--session-log` 的 CLI，升級後會起不來。帶 `--session-log` 或 `--resume` 時，錯誤只說出貨的那一列關掉了，看不到上面的警告。先照遷移第 1、2 步改好再啟動。
2. **補充 v0.7.0 的核准檢查**：v0.7.0 起，`per-thread` 加組合模式會照啟動時的設定檢查 MCP 呼叫有沒有人核准。[當時的升級指南](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/upgrade-guide/v0.6.5/mcp-approval-checked-by-composition/guide.md)寫沒放寬過 `approval` 的不用做什麼，漏了兩種：
   - 同一個 `serverName` 寫了兩列：新對話開不起來，跟 `approval` 怎麼寫無關。serve 日誌會寫 `同一個 serverName 不能掛兩次`。
   - 執行中關掉會話日誌，沒有重啟：要核准的呼叫，人核准了也會被拒。設成放行的不受影響。

受影響的：用 `--patch` 或變更紀錄插入的插件叫 `session-persistence` 的，包括用檔案路徑指到出貨那個模組的；上面第 2 項的兩種設定。

## 遷移

1. 自己寫的插件叫 `session-persistence` 的，換一個名字。相容層插件改 `export default` 裡的 `name`；`v2` 插件改 `export const name`，沒寫的改 manifest 的 `id`。
2. 要留會話日誌的，把 `session-persistence` 那一列打開：停用寫在變更紀錄的，跑 `nexus-plugin enable session-persistence`；寫在 `--patch` 檔的，拿掉那一列的 `disabled: true`。用檔案路徑指到出貨模組的，刪掉自己插入的那一列。
3. 同一個 `serverName` 寫了兩列的，刪掉多的那一列。
4. 重啟 serve。執行中關過會話日誌的，重啟就好。
5. 看啟動日誌：沒有 `警告：N 列沒有掛上`，`會話日誌：` 後面是你要的位置，就是改好了。再開一條新對話叫 MCP 工具，日誌沒有 `拒絕 mcp_call`。
