# 對話級插件容器進 Rust 組合行程，推翻 Q21

2026-11-27 demian 定方向，2026-11-30 由 #3381 對照表的逐列拍板補齊細節（設計在 [`docs/design/plugin-contract-and-kernel.md`](../design/plugin-contract-and-kernel.md)，地圖 #3024，設計卡 #3026）。**demian 2026-11-30 拍板（第 7、11 題與 A10 全照設計的傾向），這份 ADR 隨設計合併生效。****現況（2026-12-21）：已實作。serve 的出貨清單自 #4146 起用組合行程；`single` 模式仍走 TypeScript 容器。**

對話行程裡的插件樹原本照舊是 TS Cordis、插件寫法不變（#1948 的 Q21，見 [ADR 0001](0001-vendor-cordis-and-plugin-contract.md) 〈過渡狀態〉）。出貨物裡不留 Cordis 與它帶進來的 `cosmokit`（所有權政策，#3024）之後，這條站不住：插件不能再拿 Cordis 的 `Context`。決定：用 Rust 寫 nexus 自己的容器，只對齊 Cordis 與 rutis 的演算法與語意、不引用它們的程式碼；對話級的容器進每條對話的 Rust 組合行程，用 #2569 的共用內核，由 Rust 管插件列、生命週期、依賴解析、順序與服務表；葉子行程只留一層 nexus 自己寫的 TS，照 Rust 的指令執行插件的 `apply` 與 `dispose` 並保管過不了橋的 JS 值，葉子裡不另寫一份 TS 容器。插件本體仍是 TS，寫法從「拿 `Context`」改成「manifest 加 codegen 型別的單一 `apply(handles, config, signal)`」。

[ADR 0006](0006-no-rewrite-container-in-rust.md)（不為熱插拔而以 Rust 重寫容器）對熱插拔的回答仍然成立：新做法的理由是出貨物的所有權與「葉子只裝工具」，不是熱插拔；換版仍是新舊並存、換版後新開的對話用新版，不做執行中插件的就地熱換。

## Considered Options

- **維持 TS Cordis（Q21 照舊）**：現在就在跑，但出貨物帶 Cordis 與 `cosmokit`，不過所有權政策。
- **葉子裡自寫 TS 容器**：過政策，但等於自己重寫一份 Cordis，又要跟 Rust 內核各維護一份容器；違反「葉子裡不另寫一份 TS 容器」。
- **容器進 Rust 組合行程，葉子只留執行器（採用）**：唯一同時過政策、只維護一份容器、葉子死掉不帶走容器狀態的做法。

## Consequences

- 22 顆 `nexus-plugin-*` 都要改成新契約（#3029），出貨在它們全改完、一致性套件全綠之後一次切過去；切換前新容器只在測試路徑上跑，不進出貨（相容葉是有期限的鷹架）。
- 推翻 Q21；ADR 0001 的「vendor Cordis」「絞殺式遷移」「容器擁有執行」等過渡期做法，等 #3024 完成就被取代。
- ADR 0006 的重開條件之一（Rust 這一側接手每條 thread 容器的載入與註冊）在這裡提出，並更新了它的分界；隨設計合併生效。
- 內核要長出新能力（單一提交入口、版本化綁定、只增事件紀錄、葉子執行器協定、能力授權），#2596、#2597、#2598 三項延後的能力併入或被取代，不照原樣做。
- 「葉子只裝工具」到 #2573 決定 2（demian 2026-12-15）改成「工具與 TS 插件（含模型供應端）」：供應端留在葉子，Rust 的模型呼叫步經橋叫它（[`docs/design/agent-loop-in-rust.md`](../design/agent-loop-in-rust.md)）。
