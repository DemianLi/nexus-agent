---
kind: upgrade-guide
description: "MCP server 斷線後，它的工具不再從清單消失，呼叫會先等重連；HTTP server 建立連線超過 5 秒的會連不上；逾時和斷線的錯誤文字換了；有 server 沒連上的對話，每次提問最多多等 2 秒。"
---

# MCP 斷線時工具留著，呼叫會先重連

## 變更

第 1、2 項只影響由宿主連的 MCP server，也就是 `per-thread` 的 `serve` 和帶 `--composition` 的 CLI。第 3 項不分行程模型，第 4 項只影響 `per-thread`。

1. **斷線時的呼叫**
   - 舊行為：斷線時呼叫馬上失敗。重試用完後，工具從模型的清單消失。
   - 新行為：工具留在清單上。呼叫會先等重連，使用者的同一句話對同一台最多等 10 秒，連上就執行。server 長期壞著時，每一句話第一次用到它會多等這一段。規則見[斷線時的呼叫](../../../reference/mcp-tools.md#斷線時的呼叫)。
2. **HTTP 建立連線的時限**
   - 舊行為：TCP 和 TLS 沒有自己的時限，只受 `connectTimeoutMs` 和 `toolCallTimeoutMs` 管。
   - 新行為：最多 `reconnectWaitMs` 和 `toolCallTimeoutMs` 裡較小的那個的一半，最少 1 秒，預設 5 秒，到了算連不上。這一段不算進 `toolCallTimeoutMs`，所以工具一直不回時，預設要 65 秒才顯示逾時。
3. **失敗的文字和錯誤碼**
   - 舊行為：斷線和逾時是英文，沒有 MCP 專用的錯誤碼。
   - 新行為：第一行是中文，並帶 `MCP_UNREACHABLE`、`MCP_TIMEOUT` 這類錯誤碼。會話日誌裡也是這一份。server 自己回的錯誤不變。
4. **開對話時沒連上的 server**
   - 舊行為：這條對話一直沒有它的工具，server 恢復後要開新對話。
   - 新行為：使用者每次提問，回答之前先再連一次，連上就在同一條對話補上工具。幾台一起等，每次提問最多多等 2 秒，不能調；全部連著的對話不多等。模型會收到一則訊息，說明哪一台沒連上或又可以用。規則見[開對話時沒連上](../../../reference/mcp-tools.md#開對話時沒連上)。

受影響的：server 會長期連不上，又不想讓使用者等的；TCP 加 TLS 要 5 秒以上的 HTTP server；用 `server is disconnected`、`timed out` 這類字找 MCP 失敗的監控或腳本。

## 遷移

1. 不想等 10 秒，或 HTTP server 建立連線要 5 秒以上的，在那一列的 `config` 加 `reconnectWaitMs`。單位是毫秒，建立連線的時限是它的一半，最少 1 秒。`toolCallTimeoutMs` 比它小時，時限改取 `toolCallTimeoutMs` 的一半，要一起調大。
2. 會長期連不上的 server，不想讓每次提問多等 2 秒的，用[長期停用一台 server](../../../operations/mcp-connections.md#長期停用一台-server) 拿掉。
3. 監控或腳本改認錯誤碼，清單見[斷線時的呼叫](../../../reference/mcp-tools.md#斷線時的呼叫)。
4. 重啟 serve。
5. 用開發者管理員登入，按頂列的 **MCP 連線**，看每一台都是**已連線**。再開一條新對話，請模型用那台的工具，有結果就是改好了。
