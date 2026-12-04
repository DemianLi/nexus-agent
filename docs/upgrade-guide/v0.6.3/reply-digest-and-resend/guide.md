---
kind: upgrade-guide
description: wire 的 root 回覆 `message-finish` 多一格 `digest`；下行重接時補送的回覆可能不只一則。
---

# 回覆收尾帶指紋、重接可能補送多則

## 變更

- **舊行為：** root 回覆的 `message-finish` 不帶任何可對帳的資料。下行接上時，還沒落盤的回覆最多補送一則（最後開頭的那一則）。
- **新行為**（[#3572](https://github.com/DemianLi/nexus-agent/issues/3572)）：即時的 root 回覆 `message-finish` 的 `data` 多一格
  `digest: { text, reasoning }`，兩格各是 `<長度>:<FNV-1a 32 位元的十六進位>`，以 UTF-16 code unit 算（型別 `ReplyDigest`、
  算法 `replyDigest`，都在 `@nexus/wire`）。歷史與子代理的 `message-finish` 不帶。下行接上時，這一輪**所有**還沒落盤的 root
  回覆照開頭的先後一則一則補送。

**受影響的是：** 自己讀下行的非 web 客戶端：把 `message-finish` 的欄位當成固定清單驗的，或假設接上時最多補送一則回覆的。

## 遷移

1. 容許 `message-finish` 的 `data` 有 `digest`。要對帳的話，用 `replyDigest(正文, 推理)` 算自己拼出來的那份，不一樣就拿歷史裡
   同一個訊息 id（`message-start` 的 `id`）的那則換掉。`message-finish` 可能比那則落進日誌還早，當下的歷史可能還沒有它；
   拿不到就晚一點再拿，例如下一顆 frame 進來或這一輪收尾之後。
2. 補送的回覆照 `message-start` 的 `id` 與歷史去重，不要假設只有一則。
3. 確認：開一段會跑工具的對話，回覆途中重開下行，每則回覆各只出現一次、內容完整。
