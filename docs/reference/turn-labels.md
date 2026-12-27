# 每輪標籤查閱表

`turn-label-llm` 會替每一題貼上「主題」和「答了沒」，給統計用。出廠是關的。怎麼打開、怎麼補標，見[開每輪標籤](../operations/plugins.md#開每輪標籤)。

## 哪些題目會貼

- 一題是使用者的一句話，到那一輪結束。中間停下來等核准的，算同一題。
- 只有帶 `--live` 的 serve 會貼。
- 目標自動續行、子代理回報和其他代理傳來的訊息不貼。
- 標籤不會送給主模型，也不佔主模型的請求名額。
- 每一題會多一次模型請求。

## 標籤

| 標籤 | 可能的值 |
| --- | --- |
| 主題 | 主題清單裡的一個 `id`，都不合是 `other` |
| 答了沒 | `answered` 答了、`partial` 答了一部分、`unanswered` 沒答 |

這些情況不貼，留成未標記，之後可以補：

- 模型失敗、逾時，或回的內容讀不懂。
- 排隊超過 `timeoutMs`。
- 主題清單加上問題就超過 `maxInputBytes`。

原因會在伺服器日誌記一行，開頭是 `[每輪標籤]`。

## 設定

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `maxInputBytes` | 8,192 | 送出去的內容上限。超過時先截掉回答的結尾 |
| `timeoutMs` | 60,000 | 排隊的上限，也是一次分類的時限，兩段分開算 |
| `maxConcurrent` | 1 | 整台主機同時最多幾個分類請求，1 到 16 |
| `modelId` | 沒寫 | 用 `live-model` 的哪一個模型。沒寫就用它的預設模型 |
| `maxOutputTokens` | 沒寫 | 沒寫時，關不掉推理的模型是 1,024，其他是 64 |
| `reasoningEffort` | 沒寫 | 推理等級，只給關不掉推理的模型用 |

- 改了要重啟 serve。
- `modelId` 不在 `live-model` 的 `models` 裡，或推理等級不是那個模型有的，serve 起不來。
- 重試次數用 `live-model` 的 `retryPolicy`。

## 主題清單

存在 `$NEXUS_AGENT_HOME/turn-topics.json`。沒有這個檔就用出廠的六個：

| `id` | 名稱 |
| --- | --- |
| `policy` | 法規與政策 |
| `procedure` | 申辦流程 |
| `it-support` | 資訊與系統操作 |
| `document` | 文書與公文 |
| `data` | 資料查詢與分析 |
| `general` | 一般知識 |

- 最多 100 個主題，至少 1 個，`id` 不能重複。
- `id` 是小寫英文、數字和 `-`，開頭是小寫英文或數字，最長 64 字。`other` 不能用。
- 名稱最長 100 字。
- 改了之後，下一次分類就用新清單。舊的標籤不會重貼。

## 端點

給買方管理員和開發者管理員用。都要帶 `content-type: application/json`。

| 方法與路徑 | 本文 | 作用 |
| --- | --- | --- |
| `GET /admin/turn-topics` | 無 | 回 `{ version, topics: [{ id, label }] }` |
| `PUT /admin/turn-topics` | `{ ifVersion, topics }` | 整份換掉，版本加一 |
| `POST /admin/turn-label-corrections` | `{ threadId, turnSeq, topic?, status? }` | 更正一題的標籤。至少給一格，沒給的沿用現在的 |

`turnSeq` 是那一題的 `turn/start` 在會話日誌裡的 `seq`。統計以人工更正為準。

| 狀態碼 | `error` | 意思 |
| --- | --- | --- |
| `400` | `invalid` | 本文不合格式，或主題不在清單上 |
| `401` | 無 | 沒登入 |
| `403` | `forbidden` | 不是管理員 |
| `404` | `thread_not_found` | 沒有這條對話，或你不能改它 |
| `404` | `turn_not_found` | `turnSeq` 不是一題的開頭 |
| `409` | `version_conflict` | 清單被別人改過，現在的內容在 `current` |
| `409` | `label_missing` | 那一題還沒有標籤，兩格都要給 |
| `415` | 無 | 沒帶 `content-type: application/json` |
| `503` | `unavailable` | 稽核紀錄寫不進去，或連不到那條對話 |

誰能更正哪些對話：

| 角色 | 能更正的對話 |
| --- | --- |
| 開發者管理員 | 全部 |
| 買方管理員 | 一般使用者的，和自己的 |

## `nexus-label-backfill`

把還沒貼標籤的題目交給執行中的 serve 補標。已經有標籤的不會重送。

| 選項 | 說明 |
| --- | --- |
| `--from <時間>` | 必填，含這個時間 |
| `--to <時間>` | 必填，不含這個時間 |
| `--dry-run` | 只算要送幾個請求，不送 |
| `--timeout-ms <毫秒>` | 最多等多久，沒寫是 3,600,000（一小時） |

- 時間看那一題開始的時候。只寫日期是那天的 00:00 UTC。要用別的時區，寫完整時間，例如 `2026-12-01T00:00:00+08:00`。
- 結束碼 0 是做完，1 是沒有 serve 在收件、做不了或等不到，2 是用法錯誤。

## 紀錄

| 位置 | 記什麼 |
| --- | --- |
| 會話日誌 `turn/label-request` | 送給模型的原文。回答被截過會有 `answerTruncated: true` |
| 會話日誌 `turn/label` | 貼上的標籤 |
| 會話日誌 `turn/label-correction` | 人工更正 |
| `account-audit.jsonl` | `turn_topics_update`、`turn_label_correct`、`turn_label_backfill` |

改清單和更正都先記稽核再改，記不進去就不改。記了之後沒改成時，稽核那一筆會留著。
