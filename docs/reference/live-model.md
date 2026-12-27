# 模型連線查閱表

`live-model` 這一列決定帶 `--live` 時連哪個端點、用哪些模型、失敗怎麼重試。改了要重啟 serve。設定寫錯或關掉這一列，帶 `--live` 就起不來。

怎麼改設定，見[改一列的設定](../operations/plugins.md#改一列的設定)。

## 設定

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `baseUrl` | `https://integrate.api.nvidia.com/v1` | 端點。要是 `http:` 或 `https:`，不能帶帳號密碼、`?` 或 `#`。用 `http:` 時，金鑰會以明文送出 |
| `apiKeyEnv` | `NVIDIA_API_KEY` | 金鑰的名字，不是金鑰本身。只能用英文、數字和底線，開頭不能是數字。金鑰放哪裡見[金鑰放哪裡](../operations.md#金鑰放哪裡) |
| `modelId` | `nvidia/nemotron-3.5-lightning-30b-a3b` | 預設用哪個模型，一定要在 `models` 裡 |
| `models` | 三個模型 | 可以用的模型，見[模型](#模型)。沒寫時只有預設那一個 |
| `timeoutMs` | 180,000 | 從送出到收到第一段回覆，最多等幾毫秒 |
| `streamIdleTimeoutMs` | 90,000 | 開始回覆之後，兩段之間最多等幾毫秒 |
| `retryPolicy` | 見[重試](#重試) | 失敗怎麼重試 |
| `maxConcurrentRequests` | 沒寫 | 整台 serve 同時最多幾個模型請求。沒寫就不限 |
| `maxWaitMs` | 60,000 | 請求數到上限時，最多排隊幾毫秒 |

- 兩個逾時各管各的，只改一個不會動到另一個。
- `meta/llama-3.2-90b-vision-instruct` 量到最久 133 秒才有第一段回覆，`timeoutMs` 不要低於 133,000。
- 端點接了連線卻完全不回時，照出廠值大約 21.5 分鐘後才失敗。要更快失敗，調低 `timeoutMs` 或 `retryPolicy.maxRetries`。
- 評測不看這一列，一律用出廠的設定。

## 模型

出廠的三個模型：

| `id` | `contextWindow` | `maxTokens` | 收圖 |
| --- | --- | --- | --- |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | 784,369 | 16,384 | 不收 |
| `meta/llama-3.2-11b-vision-instruct` | 131,072 | 4,096 | 不收 |
| `meta/llama-3.2-90b-vision-instruct` | 32,768 | 4,096 | 收，每次請求最多一張 |

`models` 每一筆的欄位：

| 欄位 | 必填 | 說明 |
| --- | --- | --- |
| `id` | 是 | 送給端點的模型名稱，不能重複 |
| `contextWindow` | 是 | 輸入加輸出最多幾個 token |
| `maxTokens` | 是 | 每次請求的輸出上限 |
| `input` | 否 | `[text]` 或 `[text, image]`。沒寫就不當成收圖 |
| `imageBudget` | 否 | 一次請求收得下多少圖，`maxImages` 是張數，`maxBytes` 是位元組。沒寫就不檢查 |
| `reasoningEfforts` | 否 | 可以選的推理等級，見[推理等級](#推理等級) |
| `defaultEffort` | 否 | 沒選等級時送哪一級。不能寫 `default` |
| `tokenizer.digits` | 否 | `single` 是這個模型把每個數字算一個 token，只影響 token 估算 |
| `compat.chatTemplateKwargs` | 否 | 隨請求送出的 `chat_template_kwargs` |
| `compat.supportsFinishReason` | 否 | 端點的串流不送 `finish_reason` 時寫 `false` |

- `models` 是整份換掉。只想改一筆，也要把其他筆和那一筆的全部欄位一起寫。
- 新增一筆之前，先確認那個模型收得下你寫的 `maxTokens`。收不下的話，每一次呼叫都會失敗。
- `input` 是你對端點的宣告，程式不會去問端點。寫了收圖而端點不收，送出時才會失敗。
- `meta/llama-3.2-11b-vision-instruct` 其實看得懂圖，但新對話的第一句就帶圖時會失敗，所以寫成不收。

### 推理等級

`reasoningEfforts` 的左邊是給人選的名字，右邊是送給端點的值：

```yaml
reasoningEfforts:
  off:
  default: default
  high: high
compat:
  chatTemplateKwargs:
    enable_thinking: { $var: thinking.enabled }
    reasoning_effort: { $var: thinking.effort }
```

- `off` 是不推理，右邊可以留空。其他等級的右邊一定要有值。
- `default` 等於沒選：送 `defaultEffort`，沒寫就什麼都不送。
- `{ $var: thinking.enabled }` 在 `off` 時送 `false`，其他等級送 `true`。
- `{ $var: thinking.effort }` 送那一級右邊的值。
- 有 `off` 和 `default` 以外的等級時，`chatTemplateKwargs` 一定要有一格寫 `{ $var: thinking.effort }`。
- 不會推理的模型寫 `reasoningEfforts: false`，或整格不寫。
- 沒選等級時，模型推不推理看它自己的預設。
- 沒有 `compat.chatTemplateKwargs` 時，選了 `off` 也什麼都不送，推理不會因此關掉。
- 換一顆不認得 `chat_template_kwargs` 的模型時，那一筆不要寫 `compat`（`reasoningEfforts` 只留 `off`、`default`，或寫 `false`），或另外量它自己的寫法。不認得的參數可能讓請求整個 400，也可能靜靜沒效果。
- `defaultEffort` 要逐顆量過才寫。量過有模型開了推理之後，大多不呼叫工具。
- 換模型之後，看回覆的推理 token 確認推理有沒有照你寫的開關。

## 重試

```yaml
retryPolicy:
  mode: normal
  maxRetries: 6
  retryableCodes: [EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT]
  backoff:
    initialDelayMs: 500
    maxDelayMs: 10000
    jitterRatio: 0.1
```

上面就是出廠值。整個 `retryPolicy` 不寫也是這一組。

| 欄位 | 說明 |
| --- | --- |
| `mode` | 寫了 `retryPolicy` 就必填，只能是 `normal` |
| `maxRetries` | 最多重試幾次，不含第一次。0 是不重試 |
| `retryableCodes` | 哪些錯誤碼才重試。不能是空的，不能重複 |
| `initialDelayMs` | 第一次重試前等多久，之後每次加倍。不能大於 `maxDelayMs` |
| `maxDelayMs` | 每次最多等多久 |
| `jitterRatio` | 等待時間隨機增減的比例，0 到 1 |

- 回覆開始前和回覆到一半的失敗，共用同一個次數。
- 每次重試都重付整個回覆的費用。
- 端點用 `retry-after` 要求等待時，不超過 `maxDelayMs` 就照它等，超過就不重試。
- 頂層的 `maxRetries` 和 `streamRetry` 不收，寫了就起不來。

### 錯誤碼

| 錯誤碼 | 意思 | 出廠會重試 |
| --- | --- | --- |
| `RATE_LIMIT` | 429，請求太頻繁 | 會 |
| `SERVER` | 500 以上，或端點在回覆中途報錯 | 會 |
| `TIMEOUT` | 等太久 | 會 |
| `TRANSPORT` | 連不上、斷線、回覆沒有正常結束，或模型一直重複同一個字 | 會 |
| `EMPTY_RESPONSE` | 模型說完成了，卻什麼都沒有 | 會 |
| `AUTH` | 401 或 403，金鑰不對 | 不會 |
| `QUOTA` | 402，或額度用完 | 不會 |
| `INVALID_REQUEST` | 400 或 413 | 不會 |
| `CONTEXT_WINDOW_EXCEEDED` | 對話超過模型窗口 | 不會 |
| `HTTP_<狀態碼>` | 其他 4xx，例如 `HTTP_404` | 不會 |
| `LOCAL_CAPACITY` | 請求數到上限，排隊太久，沒有送出 | 不會 |
| `NESTING_TOO_DEEP` | 內容的層數太多，記不進日誌 | 不會 |
| `STORAGE_FULL` | 主機空間滿了 | 不會 |
| `UNKNOWN` | 回覆看不懂，或其他錯誤 | 不會 |

- 要多重試一種，把它的錯誤碼加進 `retryableCodes`。
- 只有推理、沒有答案的回覆不算失敗，也不重試。
- 每一輪都是 `TRANSPORT`，而且端點收到 `maxRetries + 1` 個請求，多半是端點不送 `finish_reason`。在那個模型寫 `compat: { supportsFinishReason: false }`。
- 同一個字連續 256 次就中斷，這一條關不掉。空白、標點、數字和表情符號不算。標題和每輪標籤不受這一條管。

## 同時請求數

- 對話、背景子代理、標題和摘要都算。每輪標籤另外算，CLI 和評測不算。
- `per-thread` 時也是全部對話加起來算。
- 到上限後，新請求先來先排。按停止會立刻離開隊伍。
- 重試前的等待不佔名額。
- 排隊超過 `maxWaitMs` 就以 `LOCAL_CAPACITY` 失敗，伺服器日誌會記一行。
- 啟動時會印 `模型請求並行上限：…`。`per-thread` 時，看開頭是 `[nexus-supervisor]` 的那一行。
- 只限同時幾個，不限每分鐘幾次，也不分使用者。

## 使用者換模型

- 使用者可以替自己的對話選 `models` 裡的任何一個模型和推理等級，下一步開始生效。
- 選擇跟著那條對話，不會變成個人預設。新對話一律用 `modelId`。
- 選過的模型不在 `models` 裡了，會改用 `modelId`。加回來之後又會用它。
- 選了沒有的模型或等級，會回 `model_unavailable`，原本的選擇不變。
- 沒指定模型的子代理跟著對話的選擇走。

## 標題

`thread-title-llm` 這一列在帶 `--live` 時，替每條新對話多送一次請求來產生標題。關掉它，標題就用第一句話截出來的那一段。

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `targetWords` | 5 | 英文這類語言的標題，目標幾個詞 |
| `targetCjkCharacters` | 10 | 中日韓文的標題，目標幾個字 |
| `maxInputBytes` | 4,096 | 第一句話超過這個大小就不產生標題 |
| `timeoutMs` | 60,000 | 整段時限，含重試 |
| `modelId` | 沒寫 | 用 `models` 的哪一個。沒寫就跟對話用同一個 |
| `maxOutputTokens` | 沒寫 | 沒寫時，關不掉推理的模型是 1,024，其他是 64 |
| `reasoningEffort` | 沒寫 | 推理等級，只給關不掉推理的模型用。沒寫就用那個模型的 `defaultEffort` |

- 改了要重啟 serve。
- `modelId` 不在 `models` 裡，或 `reasoningEffort` 不是那個模型有的等級，帶 `--live` 就起不來。
- 有 `off` 等級的模型，產生標題時一律關掉推理。
- 換標題的模型之前，先試幾次。推理佔滿輸出上限時，標題會產生不出來。
- 只看第一句打了字的話。只放附件的，標題先用第一個附件的檔名。
- 失敗時留著截出來的標題，不再試。伺服器日誌會記一行，開頭是 `[標題]`。
- 標題的用量不算進用量表。
- CLI 跑一次就結束時，多半等不到模型產生的標題。
- 標題的長度上限在 [`thread-title`](plugins.md#thread-title)。
