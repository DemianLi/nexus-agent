# 宿主的 MCP 連線在原地重起，開著的對話跟著恢復

2026-12-05 demian 定（[#3607](https://github.com/DemianLi/nexus-agent/issues/3607)）。推翻先前的 Q5 (b)：放棄重連之後，開著的對話停在舊的監督者上，只有新對話拿到重開的那一個。放棄之後也可以手動重連，另外可以停用、啟用單台，開著的對話都跟著看到結果。做法是池裡的那一份物件不換，換的是它裡面的監督者；工具集不變，只在每次模型呼叫前藏起來或放回來。範圍是宿主那一條路（`process-model: per-thread`）；單行程的 TS 連線池照舊是 Q5 (b)。

## Considered Options

- **照舊（Q5 (b)）**：放棄之後要重開對話才恢復，管理者修好 server 也救不到正在用的人。
- **照 dsh 換掉整個實例**（`mcp-manager` 的 `restart`）：dsh 能撤掉再重掛工具；nexus 的一條對話組好之後工具集不換，握著舊物件的對話救不回來。
- **同一份物件原地重起（採用）**：開著的對話不用換手，藏與放回沿用放棄後隱藏的那顆閘門。

## Consequences

- 放棄不再是終局：下一次取用或手動重連都在同一份上重起監督者。還有對話開著時，宿主每隔 `maxDelayMs` 自己再試一次，server 恢復後不用任何人動作（[#4603](https://github.com/DemianLi/nexus-agent/issues/4603)）；代價是 server 長期不在時，出廠值下每台每分鐘多連約 2 次。沒有對話握著的、`reconnect.enabled` 是 `false` 的不試。
- 每一份要自己保證同時最多一個監督者；收線確認不了的那一份拒絕重起。
- 組裝時沒拿到那一台工具的對話，恢復後仍要重開；事後補新工具併進 [#2699](https://github.com/DemianLi/nexus-agent/issues/2699)。
- 重連、停用、啟用只給管理者，入口在 [#3608](https://github.com/DemianLi/nexus-agent/issues/3608)；停用只記在宿主記憶體裡。
