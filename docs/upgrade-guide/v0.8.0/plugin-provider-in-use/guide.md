---
kind: upgrade-guide
description: "`nexus-plugin` 停用一個還有列在用它服務的插件，以前收下，升級後會被拒絕，要先停用那些列。"
---

# 還有列在用的插件不能先停用

## 變更

- **舊行為**：插件 B 必要依賴插件 A 提供的服務時，`nexus-plugin disable A` 照樣寫進紀錄。組合模式（Linux 出貨就是）下，之後每條新對話都開不起來。
- **新行為**：
  - `nexus-plugin disable A` 被拒絕，什麼都不寫，訊息列出每一個還在用它的列與服務。依賴 `sessionDurability` 的列還開著時，停用 `session-persistence` 也一樣。
  - 直接改 `--patch` 檔拿掉 A 的，對話照開，只少 B 與只靠 B 的列，日誌指名是哪幾列。少掉的列會攔工具呼叫時，照舊不開對話。

受影響的：自己寫的插件彼此用 `provides`、`consumes` 提供與必要依賴服務，而且會用 `nexus-plugin` 停用它們的。出貨的插件彼此沒有這種依賴。

## 遷移

1. 停用的腳本裡，先停用用它的列，再停用提供的那一列。啟用的順序反過來。
2. 用它的列寫在 `--patch` 檔裡的，`nexus-plugin` 停不了：改那個檔，拿掉那一列或寫 `disabled: true`。
3. 跑 `nexus-plugin disable <提供的那一列>`，看到 `生效：` 就是改好了。
