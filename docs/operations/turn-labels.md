# 開每輪標籤

每輪標籤替每一題貼上最多五個主題和「答了沒」，給統計用。每一題會多一次模型請求，先確認額度夠。

## 打開

`nexus-plugin` 是短指令，新的終端要先照[先準備指令](plugins.md#先準備指令)貼一次。

1. 打開這一列。

   ```bash
   nexus-plugin enable turn-label-llm
   ```

2. 確認 serve 的啟動指令有 `--live`。
3. [重啟 serve](plugins.md#重啟-serve)。上一步才加 `--live` 的，照那一節開頭的做法。

改主題清單見[改標籤清單](usage-stats.md#改標籤清單)。

## 補以前的標籤

要先有一個開了每輪標籤的 serve 在跑。補標的時候新問的題目先貼，不用等。

1. 用管理員帳號打開**使用統計**，選日期。
2. 看**補貼標籤**寫的次數。一次就是一個模型請求。已刪除的對話補不了，另外寫幾題。
3. 次數可以接受，就按**補貼 n 題**。按下的那一刻定下是哪幾題，之後才問的不算。
4. 看進度。要停就按**停止補貼**，停了就不再做。關掉網頁或重啟 serve 都會接著做。

失敗的可以再按一次，已經貼好的不會重送。新增標籤之後，之前貼成「其他」的會算進次數裡[重貼](../reference/turn-labels.md#重貼)。

## 用命令列補

1. 先試算要送幾個請求。

   ```bash
   sudo -u nexus-agent env NEXUS_AGENT_HOME=/var/lib/nexus-agent node /opt/nexus-agent/current/lib/label-backfill-cli.js --from 2026-12-01 --to 2026-12-08 --dry-run
   ```

   Docker 把 `sudo` 到 `node` 換成 `docker exec -i nexus-agent node`。原始碼目錄用 `pnpm --filter @nexus/harness run label-backfill`。

2. 請求數可以接受，就拿掉 `--dry-run` 再跑一次。
3. 看最後的結果。

整台同時只做一份，已經有一份在做時會拒絕。命令列開的那一份，在網頁也看得到、停得掉。等的時候 serve 停了也沒關係，它再起來會接著做。只寫日期時照統計的時區算，出廠是台灣時間；`--to` 那一天不含。要換時區，見 [`turn-stats`](../reference/plugins.md#turn-stats)。
