---
kind: upgrade-guide
description: "自己寫的插件在 `provides` 寫預發版本，或在 `provides`、`consumes` 把同一個服務寫兩次，升級後掛不上。"
---

# 插件宣告的服務版本只收三段數字，同一個服務只能寫一次

## 變更

- **舊行為**：`provides[].version` 收任何 semver 版本，例如 `1.0.0-beta`、`v1.0.0`。同一個服務在 `provides` 或 `consumes` 寫兩次也收。這樣的插件在 `single` 掛得上；在組合模式，除了 `consumes` 寫兩次的，所有新對話都開不起來。
- **新行為**：讀清單時就擋下，只掉那一列，警告寫出是哪一欄。`single` 也一樣。出貨的插件不受影響。
- 那一列會攔工具呼叫時要特別注意：它掉了對話照開，它的攔截也就不在了。

受影響的：自己寫的函式插件（模組有 `manifest`）。`consumes[].range` 的寫法沒有變少。

## 遷移

1. 打開插件的 `manifest`，把 `provides[].version` 改成三段數字，例如 `1.0.0-beta` 改成 `1.0.0`。插件自己的 `version` 不用改。
2. `provides` 和 `consumes` 裡重複的服務各留一項。`consumes` 原本一項必要、一項 `optional: true` 的，留必要的那一項。
3. 重啟 serve，看啟動的警告裡沒有這一列，就是改好了。
