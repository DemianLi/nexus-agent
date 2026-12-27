# 子代理查閱表

操作步驟見[限制背景子代理](../operations/limits.md#限制背景子代理)。運作方式見[子代理怎麼運作](../internals/subagents.md)。

## 模型看到的工具

| 工具 | 什麼時候有 | 作用 |
| --- | --- | --- |
| `subagent` | `serve`，而且 `backgroundMode` 是 `continuable` | 派一個子代理。預設在背景跑，馬上回編號。`run_in_background: false` 會等它跑完 |
| `list_agents` | 同上 | 列出背景子代理 |
| `send_message` | 同上 | 對一個子代理追加指示。子代理也用它寫話給主對話 |
| `interrupt_agent` | 同上 | 停掉一個子代理當下那一輪 |
| `list_subagent_models` | 同上，而且這條對話有選模型的政策 | 列出可以選的模型。帶 `model` 時列它的推理強度 |
| `task` | 其他情況，包括 CLI | 派一個子代理，等它跑完 |

嵌入版對話框的對話沒有子代理。

## `background-subagents`

改了要重啟。

| 欄位 | 出貨值 | 沒寫時 | 說明 |
| --- | --- | --- | --- |
| `backgroundMode` | `continuable` | `one-shot` | `one-shot` 時沒有背景子代理。只有 `serve` 讀 |
| `maxActiveSubagents` | 8 | 8 | 每條主對話同時最多幾個，至少 1。只有 `serve` 讀 |
| `toolFilter` | 無 | 無 | 每個子代理的工具清單。CLI 也讀 |

- patch 的 `config` 是整份取代。只寫 `toolFilter` 的話，`backgroundMode` 會變成 `one-shot`。
- 排著與正在接回的子代理也佔名額，做完的不佔。

### `toolFilter`

| 欄位 | 說明 |
| --- | --- |
| `deny` | 拿掉列出的工具 |
| `allow` | 只留列出的工具。`[]` 是一個都不留 |

- 兩邊都有同一個名字時，`deny` 優先。
- 前景與背景子代理都套用，主對話不套用。
- 能列的是全域工具、`task`，以及 `ls`、`read_file`、`write_file`、`edit_file`、`delete`、`glob`、`grep`、`execute`。子代理自己帶的工具不能列。
- 名字不存在，或 `allow` 與 `deny` 都沒寫，`serve` 與 CLI 都起不來。
- 只給主對話用的工具（`rootOnly`），列進 `deny` 會消失，列進 `allow` 仍會拒絕呼叫。
- 模型硬叫被拿掉的工具，會得到 `工具 "<名字>" 在這個子代理上被設定遮掉了，這次呼叫沒有生效。`

## `subagent-model-selection`

改了要重啟，只影響之後新開的對話。

| 欄位 | 出廠值 | 說明 |
| --- | --- | --- |
| `enabled` | `false` | 模型能不能替子代理選模型 |
| `allowedModels` | `[]` | 可以選的模型，填 `live-model` 型錄的 `id` |

| 寫錯的情形 | 結果 |
| --- | --- |
| 打開了，但清單是空的或有重複 | 印警告，這一列沒有掛上，功能是關的 |
| 有不在型錄裡的 `id` | `serve` 起不來 |

有政策的對話，`subagent` 工具多兩格：

| 參數 | 說明 |
| --- | --- |
| `model` | 型錄的 `id`，要在 `allowedModels` 裡 |
| `reasoning_effort` | 那個模型在型錄宣告過的推理強度，或 `default`。`default` 是用那個模型的預設，會蓋掉沿用的強度 |

- 只給 `reasoning_effort` 時，原本會用的那個模型也要在 `allowedModels` 裡。
- 兩格都只能用在背景子代理。配 `run_in_background: false` 會被拒絕。
- 沒有政策的對話帶這兩格，會被拒絕。
- 一個子代理的模型與強度從派出到結束都不變。

## 子代理定義的欄位

插件用 `registry.subagents.register()` 註冊子代理時，可以多給這三格。出廠沒有插件註冊子代理。

| 欄位 | 說明 |
| --- | --- |
| `model` | 型錄的 `id`，或模型實例 |
| `reasoningEffort` | 型錄宣告過的推理強度，或 `default`。沒給 `model` 時，套在主對話當下的模型上。不能跟模型實例一起給 |
| `maxTurns` | 最多叫幾次模型，正整數。到了就結束 |

註冊時就檢查。沒有連真的模型供應商時，字串的 `model` 與 `reasoningEffort` 一律拒絕。檢查不過時，訊息會寫出插件與子代理的名字，註冊它的那一列不會掛上。

## 子代理用哪個模型

由先到後，用第一個有的：

- 模型派工時選的
- 定義寫的
- 主對話當下選的
- 部署預設

前景子代理每次叫模型都重新看主對話的選擇。背景子代理在派出去的那一刻決定。`allowedModels` 只管模型自己選的。

## 點名子代理

使用者在輸入框打 `@` 可以點名一個子代理。點名是請求，模型可以不照做。

| 方法 | 說明 |
| --- | --- |
| `subagent.list` | 回可以點名的子代理與說明。沒有清單時回 `not_supported`，網頁就沒有這個入口 |
| `run.start` 的 `mention` | 選填，`{ kind: 'subagent', name }`。格式不對或名字不在清單上，回 `invalid_argument` |

## 對背景子代理的方法

| 方法 | 錯誤碼 | 意思 |
| --- | --- | --- |
| `subagent.send` | `subagent_not_found` | 沒有這個子代理，或它接不回來 |
| `subagent.send` | `subagent_at_capacity` | 名額滿了，等一個做完再送 |
| `subagent.send` | `subagent_closed` | 這條對話正在關閉 |
| `subagent.send` | `unknown_error` | 接回來時失敗。原因在伺服器日誌的 `[子代理] run <編號>：`，修好可以再送 |
| `subagent.send` | `invalid_argument` | 欄位不合格式 |
| `subagent.interrupt` | 無 | 編號不存在也回受理 |

把子代理的會話當成一般對話打開或取消，會回 `thread_is_subagent`。重試沒有用，要從主對話用 `subagent.send` 對它說話。

## 核准結果的代碼

| 代碼 | 意思 |
| --- | --- |
| `APPROVAL_REJECTED_BY_USER` | 人看過並拒絕 |
| `APPROVAL_POLICY_NEVER` | 沒有問人就拒絕。核准政策是 `never`、背景子代理，或一次性模式 |
| `APPROVAL_NO_CHANNEL` | 沒有可以問人的管道 |
| `APPROVAL_INVALID_REPLY` | 收到的答覆不合格式 |
