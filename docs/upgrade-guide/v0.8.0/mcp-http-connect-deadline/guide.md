---
kind: upgrade-guide
description: "HTTP MCP server 要超過 30 秒才列得完工具的，升級後宿主會算它連線失敗。"
---

# HTTP MCP server 的連線嘗試有期限

## 變更

由宿主連的 HTTP MCP server，一次連線嘗試現在有期限。由宿主連的是 `per-thread` 的 `serve` 和帶 `--composition` 的 CLI。`single` 與不帶 `--composition` 的 CLI 不受影響。

- **舊行為**：沒有期限。回得慢的 server 在背景一直等，回了就連上。
- **新行為**：從開始連到列完工具超過 `connectTimeoutMs`（預設 30000 毫秒），算這一次失敗，照那一列的 `reconnect` 重試，次數用完就放棄。那一列有 `failOnStartupError: true`，或 `reconnect.enabled` 是 `false` 時，第一次就失敗會直接放棄，不重試。

受影響的：連線加列工具要 30 秒以上的 HTTP server。

## 遷移

1. 在那一列的 `config` 加 `connectTimeoutMs`，寫比那台實際需要的時間長的毫秒數，上限 2147483647。
2. 重啟 serve。
3. 用開發者管理員登入，按頂列的 **MCP 連線**，等那一台變成**已連線**。畫面不會自動更新，要關掉再打開。一直不是**已連線**時，看這次重啟之後的伺服器日誌有沒有 `timed out after`：
   - 有：把 `connectTimeoutMs` 再調大，從第 2 步重做。
   - 沒有，狀態是**放棄重連**：按那一台的**重連**，過了 `connectTimeoutMs` 那麼久再看日誌。這時有了，就調大，從第 2 步重做。有 `failOnStartupError: true` 的列會這樣，它第一次失敗時不記原因。
4. 在目前的對話送一句話，再按**新對話**，請模型用那台的工具。叫得到就改好了。變成**已連線**之前開的對話可能沒有這台的工具；它還沒講過話的話，按**新對話**會留在原地，所以要先送一句。
