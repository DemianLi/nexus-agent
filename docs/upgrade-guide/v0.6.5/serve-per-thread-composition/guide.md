---
kind: upgrade-guide
description: serve 出貨改成 `per-thread` 加組合模式：Linux 上每條對話起一對行程；macOS 原生改走單一組合行程加宿主，Windows 原生沒給旗標起不來。
---

# serve 出貨改成 `per-thread` 加組合模式

## 變更

- **舊行為：** 出貨清單 `cordis.serve.yml` 的 `process-model` 列寫 `mode: single`：一個 Node 行程放所有對話。
- **新行為**（[#3383](https://github.com/DemianLi/nexus-agent/issues/3383)）：那一列改寫 `mode: per-thread`、`composition: true`。schema 的預設沒變，只改出貨清單。
  - Linux 上，沒帶 `--process-model`、也沒用 `--patch` 或變更紀錄（`plugin` 寫入口）改這一列的 serve，改由監督行程 `nexus-supervisor` 起前台，每條對話起一對行程（組合行程 `nexus-composition` 加對話行程）。一條對話的行程死掉，只斷那一條。
  - macOS 原生、沒帶 `--process-model` 的改起單一組合行程加宿主（[#3958](https://github.com/DemianLi/nexus-agent/issues/3958)）：不起監督行程、`contract: 'v2'` 的列不經 Cordis，所有對話共用一個行程。要 `nexus-composition` 與 `nexus-host`（`NEXUS_COMPOSITION_BIN`、`NEXUS_HOST_BIN`，或監督行程旁邊），找不到就起不來。起動時標準錯誤多一行，講明只給開發與試用、不能拿來部署。`process-model` 列是 `per-thread` 而 `composition` 關著，或那一列寫壞了，也起不來。
  - Windows 與其他非 Linux、非 macOS 的平台，沒帶 `--process-model` 的起動就停，訊息指向 Docker 映像。
  - 旗標明講 `--process-model per-thread` 而不是 Linux，照舊起動就停；明講 `--process-model single` 照舊走 `single`。
  - 監督行程、宿主 `nexus-host`、組合行程三支要放在同一個目錄（省略 `supervisorBinary` 時從 harness 往上找 `native/`，離線包帶著）；少了任何一支，serve 起不來。
  - 對話數的名額改由監督行程照記憶體算（`thread-capacity` 的 `maxThreads` 不交給它，2 GiB 的容器只有 4 條），滿了先騰閒置的、騰不出來才回 `thread_at_capacity`；每條對話多一對行程，記憶體比 `single` 多。條數、怎麼騰與怎麼用 `maxProcesses` 蓋掉，見 [`serve-per-thread-capacity`](../serve-per-thread-capacity/guide.md)。
  - 執行檔帶 setuid／setgid，或不以 root 跑而 node 行程帶 capability（例如 `setcap cap_net_bind_service`）時拒起。
  - 啟動器解得出會話日誌根時，會話日誌由組合行程寫，`session-persistence` 的 `windowMs` 不生效（併批固定 10 ms）。
  - MCP 由組合行程代連，憑證只讀受管憑證檔 `<home>/.credentials.yaml`，不讀啟動環境與 `.env`。
  - HTTP 的 MCP server 一則回應最多 16 MiB，超過的那一次呼叫失敗，`tools/list` 超過的那台連不上；`single` 不設上限（[#4260](https://github.com/DemianLi/nexus-agent/issues/4260)）。
  - 照預設旗標，serve 停機最壞要 41 秒。
  - Linux 上沒給旗標、`thread-capacity` 列寫壞了（例如 `idleEvictAfterMs: -1`）：舊版照 `single` 起、只印警告；新版起動就停、以 1 結束，訊息指名那一列（[#4151](https://github.com/DemianLi/nexus-agent/issues/4151)；落盤 `session-persistence` 關著也一樣，[#4286](https://github.com/DemianLi/nexus-agent/issues/4286)）。

受影響的：在 Linux 上跑 serve、沒明講行程模型的部署；用 `--patch` 改過 `process-model` 列的部署（patch 整份取代這一列的 `config`，沒寫 `composition` 的就是關、沒寫 `mode` 的就是 `single`）；用行程數或子行程名稱做監控、沙箱白名單的部署；用 systemd 且自己把 `TimeoutStopSec` 調到 41 秒以下的部署；用 systemd 而單元檔沒寫 `OOMPolicy=continue` 的部署（照 systemd 的預設，一個對話行程被 OOM 殺掉會停掉整個服務，不只斷那一條）；Docker 部署（容器裡沒帶 `--process-model` 的一樣改走出貨模式，[#4152](https://github.com/DemianLi/nexus-agent/issues/4152)）。在 macOS、Windows 等非 Linux 上原生跑 serve、沒明講行程模型的開發機。

## 遷移

1. 要留在 `single` 的：起 serve 時加 `--process-model single`，或在自己的 `--patch` 寫 `- id: process-model` 與 `config: { mode: single }`。Docker 部署要留在 `single` 的，把這個旗標寫進映像的 `CMD`；`docker run` 後面給了參數會蓋掉 `CMD`，那時寫在 `docker run` 的參數裡。
2. patch 改過 `process-model` 列、要走出貨模式的：把 `mode: per-thread` 與 `composition: true` 都寫上。
3. 改走 `per-thread` 的，照 [`operations.md`](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md)〈行程模型：`single` 與 `per-thread`〉核對：
   - `native/` 底下有 `nexus-supervisor`、`nexus-host`、`nexus-composition`；
   - 執行檔沒有 setuid／setgid，node 沒做過 `setcap`；要綁 1024 以下的 port 就放在反向代理後面；
   - MCP 要的憑證都寫進受管憑證檔；
   - 記憶體夠起你要的對話數；
   - 監控與沙箱白名單放行這幾支子行程；
   - systemd 的 `TimeoutStopSec` 不小於 41 秒（範例是 45，見〈用 systemd 常駐〉）；
   - systemd 的單元有 `OOMPolicy=continue`（見〈用 systemd 常駐〉）。
4. macOS 開發機：要照舊走 `single` 的加 `--process-model single`；要走組合路徑的，在 `harness/native/sandbox-spawner` 編好 `nexus-composition` 與 `nexus-host`（`cargo build --workspace --bins`），用 `NEXUS_COMPOSITION_BIN`、`NEXUS_HOST_BIN` 指過去。Windows 原生跑 serve 的改用 Docker 映像（[`operations.md`](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md)〈在 Docker 裡跑〉），只是要試就加 `--process-model single`。
5. Docker 部署改走 `per-thread` 的，照 [`operations.md`](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md)〈在 Docker 裡跑〉重建映像（`CMD` 不寫 `--process-model single`），部署前先跑〈驗證沙箱〉那一行，通過再換；不通過照那一段的「怎麼處理」查，查好之前留在 `single`。哪些主機驗過，見同一節的〈主機的支援狀態〉。
6. 有 HTTP 的 MCP 工具一次回超過 16 MiB 的：在 MCP server 那邊分頁或縮小回傳（[`operations.md`](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md)〈行程模型：`single` 與 `per-thread`〉的已知限制），或照第 1 步留在 `single`。
7. 確認：
   - Linux 上起 serve 後 `ps` 看得到 `nexus-supervisor`、`nexus-host` 與 `nexus-composition`（監督行程預熱一對，不必開對話）。
   - macOS 原生的起動輸出有「macOS 原生 serve 只給開發與試用，不能拿來部署」那一行，`ps` 看得到 `nexus-composition` 與 `nexus-host`、看不到 `nexus-supervisor`；明寫了 `--process-model single` 的沒有這一行，`ps` 也看不到這幾支。
