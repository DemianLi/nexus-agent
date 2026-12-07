---
kind: upgrade-guide
description: 型錄宣告的推理等級會真的送出去；宣告了 off、default 以外的等級卻沒有 thinking.effort 佔位符的型錄起動就拒收，標題在關不掉推理的模型上的輸出上限預設改成 1024。
---

# 型錄宣告的推理等級送出去，送不出去的等級起動就拒收

## 變更

- **推理等級送出去**（[#3796](https://github.com/DemianLi/nexus-agent/issues/3796)）：
  - 舊行為：`live-model` 那一列 `models` 型錄裡的 `reasoningEfforts`，只有 `off` 會送出去（經 `compat.chatTemplateKwargs`）。
    其他等級的值沒有程式讀；每會話的選單只列得出 `default` 與 `off`，子代理（`subagent` 工具的 `reasoning_effort`、定義的 `reasoningEffort`）選 `low` 這類等級會被拒。
  - 新行為：`compat.chatTemplateKwargs` 多認一個佔位符 `{ $var: thinking.effort }`，解成那一級在 `reasoningEfforts` 裡的值。
    型錄宣告過的等級每會話與子代理都選得到，選了就送。條目多一格選填的 `defaultEffort`：寫了，沒選等級的模型呼叫都送那一級。
    `default` 是保留名，等於沒選等級：送 `defaultEffort`，沒寫就什麼都不送、照模型自己的預設。
  - **拒收的寫法**：宣告了 `off`、`default` 以外的等級，`compat.chatTemplateKwargs` 卻沒有一格寫成 `{ $var: thinking.effort }`，起動就拒收，
    訊息指名是哪一顆的哪一級。舊版收下這種寫法，但那些等級選不到，也送不出去。
- **標題在關不掉推理的模型上**（[#2952](https://github.com/DemianLi/nexus-agent/issues/2952)）：
  - 舊行為：標題請求一律送 `thread-title-llm` 的 `maxOutputTokens`（出廠清單寫 64），關不掉推理的模型（宣告了推理等級卻沒有 `off`）會把 64 個 token 全花在推理上，
    以 `finish_reason: length` 收尾，標題一直停在第一句話。
  - 新行為：宣告了 `off` 的模型照舊關推理。關不掉推理的，標題送 `thread-title-llm` 新的 `reasoningEffort`（那顆宣告過的一級），沒寫就送那一筆的 `defaultEffort`。
    `maxOutputTokens` 不寫時，關不掉推理的模型用 1024，其餘照舊 64；出廠清單不再寫這一格。關不掉推理、又沒有等級可送時，起動時講一次。
    每次標題請求收到回覆，會話日誌多記一顆 `session/title-llm-response`，帶端點回的 `finishReason`。
- 出廠那一筆（`nvidia/nemotron-3.5-lightning-30b-a3b`）沒寫 `defaultEffort`，主請求、標題、子代理送出去的請求跟升級前一樣。

受影響的：在 `--patch` 或自己的 `cordis.yml` 覆寫了 `live-model` 的 `models`、宣告了 `low`、`high` 這類等級的部署；
覆寫了 `thread-title-llm`、把 `maxOutputTokens` 寫死成 64、又接了關不掉推理的模型的部署；自己解析會話日誌、遇到不認得的事件類型不看 `ignorable` 就停的程式。

## 遷移

1. 起動時看到 `reasoningEfforts.<等級> 送不出去` 的，在那一筆的 `compat.chatTemplateKwargs` 加一格，鍵是那顆模型 chat template 收推理等級的參數名：

   ```yaml
   - id: live-model
     config:
       models:
         - id: <模型 id>
           # 其餘欄位照舊
           reasoningEfforts: { low: low, medium: medium, high: high }
           compat:
             chatTemplateKwargs:
               reasoning_effort: { $var: thinking.effort } # 鍵名是範例，照那顆模型的 chat template
   ```

   不打算讓人選這些等級的，把它們從 `reasoningEfforts` 拿掉。
2. 要主對話固定用某一級的，在那一筆加 `defaultEffort: <等級>`，要是 `reasoningEfforts` 裡宣告過的那一級。
3. 標題接的是關不掉推理的模型的：自己的 `thread-title-llm` 寫了 `maxOutputTokens: 64` 就拿掉，或改成留得下推理的數字。
   要標題用較低的等級，加 `reasoningEffort: <等級>`。
4. 自己解析會話日誌的程式：新的事件類型 `session/title-llm-response`（酬載只有選填的 `finishReason`）每一顆都標 `ignorable: true`，
   照 `ignorable` 略過不認得的事件就不必改。
5. 確認：起動沒有 `送不出去` 的錯誤，也沒有 `[標題] 標題模型 … 關不掉推理` 那一行（除非刻意不設等級）。開一條新對話送一句話，
   那條對話的日誌裡 `session/title-llm-response` 的 `finishReason` 是 `stop`，對話列表換成模型產生的標題。
