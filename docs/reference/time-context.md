# 時間讀數查閱表

模型沒有時鐘。`time-context` 這一列會在 agent 開始工作時，加一則時間讀數給它看。

## 內容

```text
Time sampled while preparing turn 3, step 1: 2026-10-18T09:15:00+08:00[Asia/Taipei]
Browser time zone for this request: Asia/Taipei. Interpret otherwise-unqualified dates and times in this zone.
Elapsed since the preceding model-visible message: 15m 0s.
When the user gives a date without a year, infer the year from the timestamp above and choose the closest matching date.
```

第二行看這一輪的訊息帶了什麼時區：

| 這一輪的訊息 | 第二行 | 第一行的時鐘 |
| --- | --- | --- |
| 都是同一個時區 | 那個時區，並請模型照它解讀日期 | 用那個時區 |
| 有不同的時區 | `mixed ["America/New_York","Asia/Tokyo"]`，並請模型向使用者確認 | 用設定的時區 |
| 都沒帶 | `unavailable`，並請模型向使用者確認 | 用設定的時區 |

- 網頁會帶瀏覽器的時區。CLI 和目標自動續行的輪次不帶。
- 第一行用設定的時區時，不代表使用者在那個時區。
- 第四行擋不住所有的日期錯誤。小模型仍可能算錯跨年的日期和「下週三」這種說法，重要的日期要另外確認。

## 設定

| 欄位 | 沒寫時 | 說明 |
| --- | --- | --- |
| `timeZone` | serve 行程的 `TZ` | 時區名稱，例如 `Asia/Taipei`。容器裡常常是 UTC |
| `refreshIntervalMs` | 600,000（10 分鐘） | 同一條對話多久內不重複。0 是每次都加，不是關掉 |

- 出廠兩格都沒寫。
- 改了之後，新對話生效。
- 設定寫錯時，這一列不掛，其他照常。
- 要關掉，停用這一列。serve 和 CLI 會一起關。

## 會出現在哪裡

- 讀數放在請求的最後，不改系統提示詞。
- 讀數記在會話日誌裡，接續對話時照原文送給模型。
- 網頁的對話畫面不顯示讀數。
- 這一列每次會用掉一步執行上限，見[執行上限](../operations.md#執行上限)。
