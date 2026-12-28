# 運行時不變量配套入口：分兩刀全部拿掉

2026-10-03 的決定（類別：項目）。各套件自己發布的「運行時不變量」配套入口（`src/invariant.ts`）原本二十個全進；其中十二個是空 installer，一個檢查都不裝，只買到包名歸屬。這十二個拿掉，`harness/apps/harness/src/package-invariants.ts` 的閘門翻面：空 installer 本身算違規，沒有配套入口的套件不再算違規。

**第二刀（2026-12-04，[#3537](https://github.com/DemianLi/nexus-agent/issues/3537)）：剩下的八個也全部拿掉。** 八個真的在檢查跨筆關係，第一刀時暫時保留、觀察中。定案是執行期不再檢查：`registry.invariants`、runner、違規紀錄檔、閘門與八個 `./invariant` 入口一起移除，`plugin-commands` 套件（只剩這個入口）整包刪掉。跨筆關係改由測試守：

- core 的輪、工具、模型呼叫、重試、送出佇列：規則仍在 `createSessionRelationshipChecker`，讀盤時違規就拒開；寫方由 `harness/apps/harness/src/session-relationship-paths.test.ts` 與走真組裝的測試守。
- `command/run` ↔ `command/done`：`harness/packages/nexus-commands/src/command-pairing.test.ts`。
- 其餘六個檢的是各插件自己寫的事件（例如 `todo/write` 要落在開著的輪內），這些關係不再有檢查：core 的檢查不解讀插件的事件種類（`harness/packages/nexus-core/src/session-relationships.ts` 的 `createSessionRelationshipChecker`）。各插件的行為測試量的是寫出什麼，不是事件之間的關係。

dsh 已於 `f028f25667d`（2026-09-30）把整套運行時不變量移除，拿掉之後兩邊一致。

## Considered Options

- **全部拿掉、關係改成測試（第二刀採用）**：與 dsh 一致。代價是手改或寫壞的事件在執行期沒人回報：core 那組要到下次讀盤才拒開，其餘（例如認不得的 `sandbox/mode` 值）不回報。
- **全部保留並登記為偏離**：幾乎沒有改動，但 `AGENTS.md` 的偏離條款是為「表達不出來」寫的，這裡是「dsh 已不做」。
- **兩刀，先拿掉十二個空殼（第一刀採用）**：第一刀不損失任何偵測能力，且與 dsh 在整套移除之前就定下的「沒有獨立觀察就不要發布配套入口」一致。

## Consequences

- 沒有 `invariant-log.jsonl`、沒有 `invariant` logger 的違規行；升級要做什麼見 [升級指南](https://github.com/DemianLi/nexus-agent/blob/v0.7.0/docs/upgrade-guide/v0.6.3/invariant-companions-removed/guide.md)。
- 新增跨筆關係時寫成測試，不再發布配套入口。
- 第一刀時的八個檢查清單與當時量到的事實，在 tag [`archive/docs-2026-11`](https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/invariant-companions-decision-2026-10-03.md) 的原文。
