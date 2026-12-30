---
kind: upgrade-guide
description: "更正標籤端點的本文改了、清單少送主題會被拒絕；改過清單之後降版，舊版讀不懂清單檔。"
---

# 每題最多五個主題標籤

## 變更

- **更正端點**：`POST /admin/turn-label-corrections` 的 `topic`（一個字串）換成 `topics`（1 到 5 個的陣列）。送 `topic` 會回 `400`。受影響的：直接呼叫這個端點的腳本。
- **主題清單**：`PUT /admin/turn-topics` 少了任何一個現有的 `id` 會回 `400`。舊版是整份換掉，漏送就刪掉；現在只能停用。使用中的清單超過 8,192 位元組也會回 `400`。
- **分類**：一題最多貼 5 個主題，模型回的格式跟著改。補標時，模型貼成 `other`、之後清單新增或恢復過主題的題目會再送一次，多打模型請求。
- **設定**：`maxInputBytes` 只算問題加回答，主題清單不再算在裡面。關得掉推理的模型，`maxOutputTokens` 沒寫時從 64 改成 512。
- **降版**：改過清單之後，`turn-topics.json` 會多出 `addedVersion`、`disabled`、`mergedInto`。舊版讀不懂，會停止貼標籤、清單端點也用不了。會話日誌舊版照樣讀得到，看到第一個主題。

## 遷移

1. 更正標籤的腳本，把 `"topic": "policy"` 改成 `"topics": ["policy"]`。
2. 改清單的腳本，先 `GET` 再改，把讀到的主題全部送回去。不要的加 `"disabled": true`。
3. 升級後送一次更正和一次清單 `PUT`，兩個都回 `200` 就改好了。

要降回舊版時，先停 serve、備份 `$NEXUS_AGENT_HOME/turn-topics.json`，再把它改成舊版讀得懂的樣子：拿掉 `addedVersion`；有 `disabled` 或 `mergedInto` 的主題整個拿掉（留著也可以，但要拿掉那兩格，它在舊版會變回使用中）；剩下的最多 100 個。拿掉的主題，舊的題目就對不到名稱。
