---
kind: upgrade-guide
description: serve 出貨改成 `per-thread` 之後，同時開著的對話數從 `maxThreads` 的 500 條改成照記憶體算，2 GiB 的容器只剩 4 條；名額可以用 `thread-capacity` 的 `maxProcesses` 蓋掉；指標 `nexus_threads_max` 不再匯出，`nexus_memory_rss_bytes` 只算前台。
---

# `per-thread` 的名額改成照記憶體算

## 變更

- **舊行為：** serve 出貨走 `single`，`thread-capacity` 那一列的 `maxThreads`（出廠 500）是一個行程裡同時開著的 thread 上限。
- **新行為**（[#3383](https://github.com/DemianLi/nexus-agent/issues/3383) 的出貨切換、[#4286](https://github.com/DemianLi/nexus-agent/issues/4286)）：Linux 出貨走 `per-thread`，每條對話一個對話行程（組合模式下一對），名額在監督行程，`maxThreads` 不管用。
  - 名額出廠照記憶體上限算：⌊（上限 MiB − 上限的一半 − 19 − 150）÷ 209⌋，最少 1；上限取 cgroup 的 `memory.max`（含上層）與主機 `MemTotal` 的最小值。2 GiB 是 4、4 GiB 是 8、8 GiB 是 18，讀不到上限是 1，都含一個預熱的空行程。小容器比原本的 500 少很多。記憶體控制器在 cgroup v1 的主機讀不到 cgroup 的上限，會拿整台主機的記憶體算（[#4537](https://github.com/DemianLi/nexus-agent/issues/4537)）。
  - 只數行程，不看每個行程實際用了多少記憶體；常數還沒照出貨形狀重量（[#2342](https://github.com/DemianLi/nexus-agent/issues/2342)）。
  - 名額滿時先騰再拒收：先收預熱池裡還沒綁對話的（組合模式下先收沒有葉子的組合行程），再請一個閒置的對話行程收掉（只讀打開的先、閒置最久的先），都沒有才回 `thread_at_capacity`。開著頁籤（下行開著）的對話不算閒置。
  - 新增三格蓋掉監督行程的值，都在 `thread-capacity` 那一列、都沒有出廠值：`maxProcesses`（同時活著的對話行程數）、`warmProcesses`（預熱池大小，算進 `maxProcesses`，不寫是 1）、`readOnlyIdleEvictAfterMs`（只讀打開的閒置多久收，不寫是 5 分鐘，`0` 不收）。`single` 與 macOS 原生的開發路徑不讀。
  - `per-thread` 下這一列寫壞了（任何一格，例如 `maxProcesses: 0`），不論落盤開關，起動就停、以 1 結束，訊息指名那一列。
- **指標**（打開 `/metrics` 的部署）：
  - `nexus_threads_max` 不再匯出，拿它算比例的告警（例如 `(nexus_threads + nexus_threads_closing) / nexus_threads_max`）會沒有資料。監督行程的名額沒有對應的指標。
  - `nexus_memory_rss_bytes`、`nexus_memory_heap_used_bytes` 只算前台那一個行程，不含對話行程、組合行程、宿主與監督行程；拿它看整台 serve 用量的告警會遠低於實際。

受影響的：在 Linux 上跑 serve、走出貨 `per-thread` 的部署，尤其是容器記憶體小、同時在線的人多的；調過 `maxThreads`、以為它還管得到 `per-thread` 名額的部署；對上面三個指標設了告警的部署。

## 遷移

1. 照 [`operations.md`](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md)〈行程模型：`single` 與 `per-thread`〉的「名額」那一條，用容器（或主機）的記憶體上限算出新版的條數，對照同時在線、開著頁籤的人數。
2. 設了記憶體上限而主機是 cgroup v1 的，一定要寫 `maxProcesses`；`stat -fc %T /sys/fs/cgroup` 印的不是 `cgroup2fs` 就是。不夠的，擇一：
   - 調高容器的記憶體上限（照公式，每多一條約要多 418 MiB 的上限：209 MiB 再加上保留的一半）；
   - 或在自己的 `--patch <檔>`（或 `plugin config set thread-capacity --file -`）寫 `maxProcesses`。`config` 是整份替換，`maxThreads` 與 `idleEvictAfterMs` 沒寫的由 schema 補出廠值：

     ```yaml
     - id: thread-capacity
       config:
         maxProcesses: 6
     ```

     調大之前先算記憶體：每個對話行程峰值約 209 MiB，超過容器上限時核心先殺對話行程。不要照抄 `maxThreads` 的 500。
3. 要改預熱池或只讀打開的閒置時間，同一列加 `warmProcesses`、`readOnlyIdleEvictAfterMs`。
4. 改完重啟 serve。
5. 改監控的告警（有打開 `/metrics` 的部署）：
   - 用到 `nexus_threads_max` 的告警拿掉。沒有指標可以代替：名額看第 6 步起動印的容量；`nexus_threads` 是前台的數字，不含預熱的空行程，不要拿它去比容量。
   - 用 `nexus_memory_rss_bytes` 看整台用量的，改用 `nexus_cgroup_memory_current_bytes / nexus_cgroup_memory_max_bytes`：它量前台所在的整個 cgroup（systemd 單元或容器），其他行程也算在內。cgroup 沒設上限時沒有 `_max` 這一項；`_current` 含 page cache，會比行程的 RSS 合計高，門檻要重新抓。
6. 確認：起動時監督行程在標準錯誤印一行容量。沒寫 `maxProcesses` 的是 `容量 N 個對話行程（記憶體上限 M MiB）`，寫了的是 `容量 N 個對話行程（--capacity 給的，不照記憶體算）`；`ps` 看 `nexus-supervisor` 的命令列，寫了的三格各有 `--capacity`、`--warm`、`--read-only-idle-ms`。改了告警的，抓一次 `/metrics`：有 `nexus_cgroup_memory_current_bytes`、沒有 `nexus_threads_max`。
