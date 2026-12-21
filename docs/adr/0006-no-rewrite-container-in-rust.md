# 不為熱插拔而以 Rust 重寫容器

2026-10-08 的決定（類別：項目），取代 [`decisions-2026-10-08.md`](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/decisions-2026-10-08.md)，並限縮成它真正回答的那一題：**不為了熱插拔而用 Rust 重寫 Cordis 或 plugin 載入與註冊那一層**。理由：Rust 化容器帶不來熱插拔（dsh 的熱重載靠 Node 內部的模組快取，Rust 沒有對應物）；新舊並存（新版放版本目錄、絕對路徑 `import()`、新 thread 載入新版）已驗證可行；量到的效能熱點都是 JS 層的演算法與資料保留問題，而且已用 TypeScript 修掉。 **現況（2026-12-21）：serve 的出貨清單自 #4146 起用 Rust 組合行程當對話容器（[ADR 0008](0008-conversation-container-in-rust.md)）；`single` 模式仍是 TypeScript 容器。下面〈與 Rust 宿主行程的分界〉一節寫的是 2026-11 的狀態。**

## 與 Rust 宿主行程（#2568）的分界

這份決定管的是每條 thread 的**容器**（plugin 的載入、註冊與熱換）當時為什麼不用 Rust 重寫。今天每條 thread 的容器仍是 TypeScript（`loadPluginConfig` 與 `cordis.yml`）。2026-11-27 demian 定的方向是對話級的容器進每條對話的 Rust 組合行程，理由是出貨物的所有權與「葉子只裝工具」，不是熱插拔；這個方向與它對 Q21 的推翻提在 [ADR 0008](0008-conversation-container-in-rust.md)，已由 #3026 設計拍板（2026-11-30），隨設計合併生效。這份決定對熱插拔的回答仍然成立：Rust 化容器帶不來熱插拔，新舊並存才是換版的做法。Rust 宿主行程的設計是 [#2568](https://github.com/DemianLi/nexus-agent/issues/2568)，不在這份決定裡。

## 沒有回答的

- 要不要拿掉 LangChain：今天由 [#2336](https://github.com/DemianLi/nexus-agent/issues/2336) 與 #3024 承接。
- Rust 當 plugin 內的實作語言：不排除，只在 profile 指出具體熱點、TypeScript 最佳化動不了時才用。
- 隔離不信任的插件：另議，與容器語言無關。

## Consequences

- 重開條件：出現量測證明的瓶頸、根因在容器本身，且 TypeScript 層修不掉；客戶要求單一原生二進位，且 Node SEA 與 bun compile 都滿足不了；要隔離不信任的插件，且子行程與 WASM 都不夠。
- 全文與相關調研在 tag `archive/docs-2026-11`。
