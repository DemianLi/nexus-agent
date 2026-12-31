# 每輪標籤查閱表

`turn-label-llm` 會替每一題貼上最多五個「主題」和一個「答了沒」，給統計用。出廠是關的。怎麼打開、怎麼補標，見[開每輪標籤](../operations/turn-labels.md)。

## 哪些題目會貼

- 一題是使用者的一句話，到那一輪結束。中間停下來等核准的，算同一題。
- 只有帶 `--live` 的 serve 會貼。
- 目標自動續行、子代理回報和其他代理傳來的訊息不貼。
- 標籤不會送給主模型，也不佔主模型的請求名額。
- 每一題會多一次模型請求。

## 送什麼

- 問題。
- 最終回答：那一題最後一則有文字的回覆，過程中說的話不送。停下來等核准再繼續的，整題只取最後那一則。
- 失敗、中止、被中斷，或停著時被下一題蓋掉的題目，回答是空的。

問題加回答超過 `maxInputBytes` 時：

- 先替回答保留四分之一（出廠 2,048 位元組，約 700 個中文字），其餘給問題。
- 問題用不完的給回答，回答用不完的給問題。
- 兩個都從結尾截。

## 標籤

| 標籤 | 可能的值 |
| --- | --- |
| 主題 | 主題清單裡使用中的 `id`，1 到 5 個。都不合是 `other`，不跟別的並存 |
| 答了沒 | `answered` 答了、`partial` 答了一部分、`unanswered` 沒答 |

這些情況不貼，留成未標記，之後可以補：

- 模型失敗、逾時，或回的內容讀不懂。
- 排隊超過 `timeoutMs`。補標時不算，會一直等。
- `maxInputBytes` 小到問題一個字都留不下。

原因會在伺服器日誌記一行，開頭是 `[每輪標籤]`。

## 設定

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `maxInputBytes` | 8,192 | 問題加回答的上限，主題清單不算。超過時的截法見[送什麼](#送什麼) |
| `timeoutMs` | 60,000 | 排隊的上限，也是一次分類的時限，兩段分開算 |
| `maxConcurrent` | 1 | 整台主機同時最多幾個分類請求，1 到 16 |
| `modelId` | 沒寫 | 用 `live-model` 的哪一個模型。沒寫就用它的預設模型 |
| `maxOutputTokens` | 沒寫 | 沒寫時，關不掉推理的模型是 1,024，其他是 512 |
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

- 使用中的主題 1 到 100 個，連停用和併掉的最多 1,000 個。`id` 不能重複。
- 使用中的 `id` 和名稱合起來最多 8,192 位元組。
- `id` 是小寫英文、數字和 `-`，開頭是小寫英文或數字，最長 64 字。`other` 不能用。
- 名稱最長 100 字。新的名稱不能跟現有的一樣，含停用和併掉的；全形半形和大小寫不分。也不能叫「其他」「未標記」。
- 改了之後，下一次分類就用新清單。
- 主題不能刪除。不要的加 `"disabled": true` 停用，或加 `"mergedInto": "<id>"` 併入另一個使用中的主題。兩格都拿掉就恢復。
- 有主題併進來的，要先解除合併，才能停用它或把它併出去。
- 改名不換 `id`。紀錄存的是原本的 `id`；併掉的算到併入的那一個，同一題只算一次，解除合併就回到原本的。
- `addedVersion` 是最後一次新增主題、或恢復停用主題時的版本，由伺服器填。

## 重貼

補標時，同時符合下面三件的題目會再送一次：

- 模型貼的是 `other`。
- 沒有人工更正。
- 貼完之後清單新增或恢復過主題。只改名、停用、合併、解除合併不算。

重貼只改主題，「答了沒」沿用原本的。送了但失敗的，下次還會送。

## 端點

給買方管理員和開發者管理員用，一般使用者回 `403`。都要帶 `content-type: application/json`。

| 方法與路徑 | 本文 | 作用 |
| --- | --- | --- |
| `GET /admin/turn-topics` | 無 | 回 `{ version, addedVersion?, topics: [{ id, label, disabled?, mergedInto? }] }` |
| `PUT /admin/turn-topics` | `{ ifVersion, topics }` | 送整份清單，要包含現有的每一個 `id`，版本加一 |
| `POST /admin/turn-topics` | `{ action, … }` | 只改一個主題，見[一次改一個](#一次改一個)。回整份清單 |
| `GET /admin/label-backfill` | 無 | 回 `{ enabled, job }`，`job` 是在做的或最後做的那一份 |
| `GET /admin/label-backfill/preview` | 無 | 參數 `askedBefore`（毫秒，必填）、`from`、`to`（`YYYY-MM-DD`，都含）。回要送幾題、哪些補不了 |
| `POST /admin/label-backfill` | `{ action: "start", from?, to?, askedBefore, expected }` 或 `{ action: "stop", id }` | 開始或停止[補標](#補標) |
| `POST /admin/turn-label-corrections` | `{ threadId, turnSeq, topics?, status? }` | 更正一題的標籤。`topics` 是 1 到 5 個。至少給一格，沒給的沿用現在的 |

`turnSeq` 是那一題的 `turn/start` 在會話日誌裡的 `seq`。統計以人工更正為準。

| 狀態碼 | `error` | 意思 |
| --- | --- | --- |
| `400` | `invalid` | 本文不合格式、主題不是使用中的，或清單少了現有的 `id` |
| `401` | 無 | 沒登入 |
| `403` | `forbidden` | 不是管理員 |
| `404` | `thread_not_found` | 沒有這條對話，或你不能改它 |
| `404` | `turn_not_found` | `turnSeq` 不是一題的開頭 |
| `409` | `version_conflict` | 清單或那個主題被別人改過，現在的內容在 `current` |
| `409` | `label_taken` | 名稱跟現有的看起來一樣、是保留的名稱，或沒有看得見的字 |
| `409` | `busy`、`not_running` | 已經有一份補標在做，或要停的那一份不在做了。現在的在 `status` |
| `409` | `changed`、`nothing`、`disabled` | 要送的比 `expected` 多、沒有要送的、每輪標籤關著。都沒有開始 |
| `409` | `label_missing` | 那一題還沒有標籤，兩格都要給 |
| `415` | 無 | 沒帶 `content-type: application/json` |
| `503` | `unavailable` | 稽核紀錄寫不進去，或連不到那條對話 |
| `503` | `not_ready` | 統計表還在整理或讀不到，補標沒有開始 |

誰能更正哪些對話：

| 角色 | 能更正的對話 |
| --- | --- |
| 開發者管理員 | 全部 |
| 買方管理員 | 一般使用者的，和自己的 |

### 一次改一個

`action` 是 `add`（`label`）、`rename`（`topic`、`label`）、`disable`、`restore`、`unmerge`（`topic`）、`merge`（`topic`、`into`）。`topic` 和 `into` 是你讀到的那一整格：跟現在的不同就回 `version_conflict`，別的主題被改過不影響。新增的 `id` 由伺服器產生。

## 補標

- 整台同時一份，網頁和命令列共用。只有題數，買方管理員讀不到的對話也算在裡面。
- 開始時定下是哪幾題和當時的 `addedVersion`。之後只會變少。
- 分叉出來的對話只算分叉之後的題目。還沒收尾的、已刪除的、日誌讀不了的不送。
- 新問的題目先貼：補標正在送的那一題會中止，之後重做，所以日誌裡同一題可能多一筆 `turn/label-request`。
- 對話暫時打不開（例如對話行程數到上限）就過一會再試。一條對話連續一小時沒有進展，剩下的記成失敗。
- 在這台再試也打不開的對話（例如換過 `--workspace`、日誌太大），當場記成失敗，接著做別條。它的題目還是未標記，下次補標會再算進去。
- 補標自己開的對話行程，做完就收掉。使用者講過話的照閒置時間收。

每一題的結果：

| 結果 | 意思 |
| --- | --- |
| `labeled` | 貼上了 |
| `skipped` | 輪到時已經不用貼，例如有人更正過 |
| `failed` | 模型沒回好，或對話一直打不開 |
| `deleted` | 輪到之前對話被刪除 |

## `nexus-label-backfill`

把還沒貼標籤的題目交給執行中的 serve 補標。已經有標籤的只有符合[重貼](#重貼)的會再送。

| 選項 | 說明 |
| --- | --- |
| `--from <時間>` | 必填，含這個時間 |
| `--to <時間>` | 必填，不含這個時間 |
| `--dry-run` | 只算要送幾個請求，不送 |
| `--timeout-ms <毫秒>` | 最多等多久，沒寫是 3,600,000（一小時） |

- 時間看那一題開始的時候。只寫日期是那天的 00:00，照執行中那個 serve 的[統計時區](plugins.md#turn-stats)，出廠是 `Asia/Taipei`。要用別的時區，寫完整時間，例如 `2026-12-01T00:00:00+00:00`。
- 交件之後才問的不算。已經有一份在做時不收，不排隊。
- 結束碼 0 是做完，1 是沒有 serve 在收件、做不了、被停止或等不到，2 是用法錯誤。

## 紀錄

| 位置 | 記什麼 |
| --- | --- |
| 會話日誌 `turn/label-request` | 送給模型的原文。被截過會有 `answerTruncated`、`questionTruncated` |
| 會話日誌 `turn/label` | 貼上的標籤。`topic` 是第一個，兩個以上時 `topics` 是全部。重貼會多一筆，以最後一筆為準 |
| 會話日誌 `turn/label-correction` | 人工更正 |
| `account-audit.jsonl` | `turn_topics_update`、`turn_label_correct`、`turn_label_backfill` |

`turn_label_backfill` 的 `action` 是 `start`、`stop`、`end` 或 `dry-run`，同一份的 `jobId` 一樣。命令列開的記 `byHostOwner`。開始記不進去就不開始；停止記不進去照樣停，之後補記，帶 `occurredAt`。

改清單和更正都先記稽核再改，記不進去就不改。記了之後沒改成時，稽核那一筆會留著。
