---
kind: upgrade-guide
description: 嵌入版 `<nexus-chat>` 寬度不到 480 時，左右留白變小、表格裡的代碼類短值不再斷行。
---

# `<nexus-chat>` 的窄框換了版面

## 變更

- **舊行為：** 元件多窄，對話欄左右留白都是 24px、輸入區 16px；表格裡的 `AHU-07` 這類值可以在 `-` 後面斷行。
- **新行為**（[#3568](https://github.com/DemianLi/nexus-agent/issues/3568)）：元件寬度不到 480 時，對話欄左右留白 12px、輸入區 8px，表格裡的代碼類短值整格不斷行（表格比框寬時橫捲）。寬度 480 以上的版面不變。這一節的留白 px 值都以根字級 16px 計。
- **新增給宿主頁的面：** 屬性 `density`、`hide`、`reasoning`，CSS 自訂屬性 `--nexus-gutter`、`--nexus-font-size`、`--nexus-approval-max-height`（[`embed-chat.md`](../../../embed-chat.md)）。名字與意圖是穩定的，實際尺寸可能隨版本微調。

**受影響的是：** 把 `<nexus-chat>` 放在不到 480 寬的地方、而且照舊版面排過周邊樣式的宿主頁。

## 遷移

1. 不用改程式。想讓對話欄的左右留白回到 24px，在宿主頁寫 `nexus-chat { --nexus-gutter: 24px; }`。這個值對話欄與輸入區共用、寬框窄框都套，所以輸入區會從 16px 變成 24px，舊版面回不去原樣。
2. 確認：打開宿主頁，窄框裡的對話照常顯示，console 沒有 `<nexus-chat> 的 --nexus-gutter 用不了` 這類警告。
