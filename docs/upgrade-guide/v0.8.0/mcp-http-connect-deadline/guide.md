---
kind: upgrade-guide
description: "HTTP MCP server 要超過 30 秒才列得完工具的，升級後宿主會算它連線失敗。"
---

# HTTP MCP server 的連線嘗試有期限

## 變更

由宿主連的 HTTP MCP server，一次連線嘗試現在有期限。由宿主連的是 `per-thread` 的 `serve` 和帶 `--composition` 的 CLI。`single` 與不帶 `--composition` 的 CLI 不受影響。

- **舊行為**：沒有期限。回得慢的 server 在背景一直等，回了就連上。
- **新行為**：從開始連到列完工具超過 `connectTimeoutMs`（預設 30000 毫秒），算這一次失敗，照那一列的 `reconnect` 重試，次數用完就放棄。

受影響的：連線加列工具要 30 秒以上的 HTTP server。

## 遷移

1. 在那一列的 `config` 加 `connectTimeoutMs`，寫比那台實際需要的時間長的毫秒數，上限 2147483647。
2. 重啟 serve。
3. 用開發者管理員登入，按頂列的 **MCP 連線**，等那一台變成**已連線**。畫面不會自動更新，要關掉再打開。一直不是**已連線**，而且伺服器日誌有 `timed out after`，就再調大，從第 2 步重做。
4. 開一條新對話，請模型用那台的工具。叫得到就改好了。變成**已連線**之前開的對話可能沒有這台的工具，沒有就重開。
