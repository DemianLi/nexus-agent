---
kind: upgrade-guide
description: 執行期的不變量檢查整套拿掉：八列 `*-invariant` 從出廠清單消失、不再寫 `invariant-log.jsonl`、伺服器日誌不再有不變量違規，`plugin-commands` 套件刪除。
---

# 執行期的不變量檢查拿掉了

## 變更

- **舊行為：** 出廠清單掛八列配套入口（`core-invariant`、`commands-invariant`、`goal-invariant`、`plan-mode-invariant`、
  `present-invariant`、`workspace-changes-invariant`、`sandbox-policy-invariant`、`todo-invariant`），執行期逐筆檢查會話日誌；
  違規印在 CLI 的 stderr（`[不變量] …`）或伺服器日誌（logger 名 `invariant`，`error` 等級），並另寫一份
  `$NEXUS_AGENT_HOME/invariant-log.jsonl`。
- **新行為**（[#3537](https://github.com/DemianLi/nexus-agent/issues/3537)，[ADR 0002](../../../adr/0002-invariant-companions-first-cut.md)）：
  八列與檢查都沒有了，不再寫那個檔，伺服器日誌不再有不變量違規這一類。讀盤時的跨筆關係檢查不變，寫壞的日誌照樣拒開。
- 手改壞的 `sandbox/mode` 值，續接時以前會報一筆違規，現在沒有任何回報，照日誌上那個值起算。
- `@nexus` 底下的 `plugin-commands` 套件刪除；各插件的 `/invariant` 子路徑、`registry.invariants`、`createNexusAgent` 的 `invariants`、
  `onInvariantViolation` 與 `invariantTap` 選項、回傳值的 `attachInvariants` 一併移除。

**受影響的是：** 覆寫檔或變更紀錄指到那八個列 id 的部署；靠 `invariant-log.jsonl` 或不變量違規行做監看的部署；直接用上面那些
套件或介面的外部插件與嵌入方。

## 遷移

1. 在 `cordis.patch.yml`、`--patch` 檔與變更紀錄裡找 `-invariant` 結尾的列 id，整條刪掉。不刪也起得來，但每次啟動警告
   「這一列已移除」；`plugin disable／enable／config-*` 指到這些 id 回同一句、不寫紀錄。自己用 `insert` 掛 `…/invariant` 模組的列也要刪掉：那個模組載不進來了，伺服器照樣起來，
   但每次啟動警告那一列沒有掛上。
2. `logger-console` 的 `levels` 裡有 `invariant:` 那一格的，刪掉；留著沒有作用。
3. 監看規則裡比對 `[不變量]`、`invariant violated by` 或 `invariant-log.jsonl` 的，拿掉。
4. 舊的 `$NEXUS_AGENT_HOME/invariant-log.jsonl` 不會再被寫入，程式也不刪它；不需要就自己刪。
5. 外部插件呼叫 `registry.invariants.register`、或相依 `plugin-commands` 套件的，拿掉那些呼叫與相依。
6. 確認：啟動訊息沒有「已移除」或「沒掛上」指到上述列的行。
