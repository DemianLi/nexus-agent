---
kind: upgrade-guide
description: "home 底下的 `cordis.patch.yml` 不再被遷進變更紀錄，也不再警告；放在那裡的設定不會生效，要改用 `plugin` 寫入口或 `--patch`。"
---

# home 的 `cordis.patch.yml` 不讀了，也不再警告

## 變更

- **舊行為：** 從有 `cordis.patch.yml` 的版本升上來，第一次啟動把它的每條 patch 遷進變更紀錄（`plugin-journal.jsonl`）、原檔改名為 `cordis.patch.yml.migrated-<時間>`；之後 home 裡又出現這個檔，serve 與 CLI 警告「看到、沒讀」。
- **新行為**（[#3738](https://github.com/DemianLi/nexus-agent/issues/3738)，屬 [#3629](https://github.com/DemianLi/nexus-agent/issues/3629) 的代碼減量）：遷移的程式拿掉了。home 底下的 `cordis.patch.yml` 一律不讀、不遷、不改名，也不警告；`[清單] 已把舊的 cordis.patch.yml … 遷進變更紀錄` 那一行不會再出現。變更紀錄的格式沒變，已經遷過、操作者記「遷移」的紀錄照樣讀得回來。
- 文件與設定檔註解裡「在 `~/.nexus-agent/cordis.patch.yml` 調整」的說法都改成 `--patch <檔>` 或 `plugin config set`。

**受影響的是：** 還把設定放在 home 的 `cordis.patch.yml`、而變更紀錄（`plugin-journal.jsonl`）還不存在的部署，也就是從沒有變更紀錄的舊版（v0.5.19 與更早）直接升到這一版：那個檔的設定靜靜不生效。起過任何一版有遷移的版本（v0.6.0 到 v0.6.3）的部署，檔早已被遷走或只是被忽略的殘檔，不受影響。

## 遷移

1. 檢查 home（`$NEXUS_AGENT_HOME`，預設 `~/.nexus-agent`）有沒有 `cordis.patch.yml`，且沒有 `plugin-journal.jsonl`。沒有就不用做。
2. 有的話，升級之前用 v0.6.3 起一次 serve（它會遷移），或把檔案內容改放進 `--patch <檔>`，或用 `plugin disable／enable／config set` 重做。
3. 確認：`--dump-config` 印出的分組行寫 `patched by <home>/plugin-journal.jsonl` 或你的 `--patch` 檔，之前改過的列都在。
4. 確認過了，殘留的 `cordis.patch.yml`、`cordis.patch.yml.migrated-<時間>` 才可以自己刪掉：它們不再被讀，刪掉之後設定救不回來。
5. 確認改好了：home 裡 `ls <home>` 看不到 `cordis.patch.yml*`；重啟 serve，起動輸出沒有指到 `cordis.patch.yml` 的行；再跑一次 `--dump-config`，分組行與改過的列跟第 3 步一樣。
