---
kind: upgrade-guide
description: "`ContractService` 與 `checkConformance` 不再從 `@nexus/sdk` 根入口匯出，改走子路徑。"
---

# SDK 的服務基底類別與一致性套件改走子路徑

## 變更

- **舊行為：** `ContractService` 與 `checkConformance` 從 `@nexus/sdk` 匯入。
- **新行為**（[#3622](https://github.com/DemianLi/nexus-agent/issues/3622)）：`ContractService` 從 `@nexus/sdk/contract` 匯入，
  `checkConformance` 從 `@nexus/sdk/conformance` 匯入。根入口不再載入 Cordis。`ContractError`、型別
  （`ContractIntercept`、`Conformance*`）仍在根入口。

**受影響的是：** 自己寫的插件裡提供服務的（繼承 `ContractService`）、或在測試裡跑一致性套件的。

## 遷移

1. 把 `import { ContractService } from '@nexus/sdk'` 改成 `from '@nexus/sdk/contract'`。
2. 把 `import { checkConformance } from '@nexus/sdk'` 改成 `from '@nexus/sdk/conformance'`。
3. 確認：型別檢查通過，插件的一致性測試照舊是空陣列。
