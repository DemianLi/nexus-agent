---
kind: upgrade-guide
description: per-thread 的對話行程上了只管寫的 Landlock、改用自己的暫存目錄，寫到寫根以外（含系統的 /tmp）的工具與 node 旗標會被核心拒絕。
---

# per-thread 的對話行程只准寫進寫根

## 變更

- 舊行為：`--process-model per-thread` 時，對話行程沒有任何核心級限制，寫得到 harness home 那一層（稽核紀錄、憑證、`plugin-journal.jsonl`、`config-hash-key.json`）、系統的 `/tmp` 與這個使用者寫得到的任何地方；`TMPDIR` 照 serve 的。
- 新行為（[#2698](https://github.com/DemianLi/nexus-agent/issues/2698)）：監督行程在 exec 之前替每個對話行程上一份 Landlock，只管寫。准寫的只有 home 底下的 `thread-roots/`、`attachments/`、`cache/`，會話日誌的根，工具結果暫存的根，`/dev/null` 與它自己的暫存目錄（`run/t<序號>`，設成 `TMPDIR`）；`run/` 底下只准建 socket。`--workspace` 只給舊對話（header 沒記根、或記的就是這一次的 `--workspace`）的行程，上得了 Landlock 時，新對話的行程寫不到它。清單與細節見 [`operations.md`](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/operations.md)〈行程模型：`single` 與 `per-thread`〉。
  - 對話行程起的子行程繼承這份限制，也繼承 `TMPDIR`：`danger-full-access` 模式跑的工具、改動卡的 git，寫到寫根以外都會失敗（`EACCES`，Linux 的 `Permission denied`）。stdio 的 MCP server 在 `per-thread` 下由宿主起，不是對話行程的子行程，不受這份限制，`TMPDIR` 照 serve 的。上 Landlock 會先設 `no_new_privs`，對話行程底下跑 `sudo` 這類 setuid 程式不再提權。
  - 核心上得了 Landlock 時，舊對話的行程不用預熱池，每次要起行程都現起（第一次打開、閒置被收掉後再打開都是），所以預熱池有現成的時候，舊對話比新對話多等一次行程起動。
  - 名額滿、要騰名額時，監督行程先收掉預熱的行程，沒有才逐出閒置的對話；不論有沒有 `--workspace`。
  - 部署方自己加在 serve 的 `execArgv` 或 `NODE_OPTIONS` 裡、會讓 node 寫檔的旗標（例如 `--heapsnapshot-near-heap-limit`、`--diagnostic-dir`、`--report-directory`、`--cpu-prof-dir`），對話行程照樣拿到，寫的位置不在寫根裡就寫不出來。
  - 起動時多一行 `對話行程：…`；核心沒有 Landlock 或 ABI 不到 6 時對話行程照起，監督行程的稽核紀錄多一種 `"event":"conversation-landlock"`。
  - harness home 的路徑上限從 74 個字元降到 71：`run/t<序號>/s<6 碼>/s` 要放得進 108 bytes 的 socket 路徑，不然監督行程起動就停（`--run-dir 太長`）。

受影響的：用 `per-thread` 的部署。`single` 與 CLI 不變。

## 遷移

1. 有 `danger-full-access` 工具要寫檔的，把寫的位置改到該條對話的可寫根底下（新對話是私有根，舊對話是 `--workspace`；上得了 Landlock 時新對話寫不進 `--workspace`）；要寫暫存檔的，照 `TMPDIR` 寫，不要寫死 `/tmp`。
2. 在 serve 的 node 旗標或 `NODE_OPTIONS` 加了寫檔旗標的，把輸出目錄指到寫根裡（例如 home 底下的 `cache/`），或從對話行程拿掉這些旗標。
3. 解析監督行程稽核紀錄（home 的 `supervisor-audit.jsonl`）的腳本，放過 `"event":"conversation-landlock"` 這一種。
4. harness home 的路徑（`NEXUS_AGENT_HOME`，或預設的 `~/.nexus-agent`）超過 71 個字元的，換到短一點的路徑（以前的上限是 74）。
5. 確認：重啟 serve，起動輸出有 `對話行程：寫入受 Landlock 限制` 那一行（或講明沒有／只有部分限制的那一行），開一條對話講一輪、用一次要寫檔的工具，照常回覆；`supervisor-audit.jsonl` 裡沒有 `error` 是「對話行程的 Landlock 規則建不起來」的行。
