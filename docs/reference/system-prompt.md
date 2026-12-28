# 系統提示詞查閱表

`system-prompt` 這一列決定模型的身分、核心規則和組織規則。怎麼改，見[改 persona 和組織規則](../operations/plugins.md#改-persona-和組織規則)。

## 設定

| 欄位 | 出廠值 | 沒寫時 | 說明 |
| --- | --- | --- | --- |
| `core` | `true` | `false` | 放上核心規則，身分寫在它的第一段 |
| `includeHarnessIdentity` | `false` | `true` | 開頭多一句 `You are an AI agent powered by nexus-agent.`。`core` 開著時不放 |
| `agentName` | 沒寫 | `the internal chatbot assistant` | 核心規則裡的助理名稱 |
| `organizationName` | 沒寫 | `an enterprise` | 核心規則裡的組織名稱 |
| `domainPack` | 沒寫 | 空字串 | 行業規則的原文，建議 1,500 token 以內 |
| `tenantConfig` | 沒寫 | 空字串 | 組織自己的規則，例如門檻值、作業流程、聯絡人 |
| `personaPrefix` | 空字串 | 空字串 | 放在 plugin 指引之前的一段 |
| `personaSuffix` | 空字串 | 空字串 | 整份提示詞的最後一段 |

- 改設定是整份換掉。只想改一格，也要把 `core: true` 和其他要留的格子一起寫。
- 改了之後，新對話生效。
- 子代理拿到同樣的內容。

## 順序

送給模型的順序是：身分句、核心規則、`domainPack`、`tenantConfig`、`personaPrefix`、各 plugin 的指引、`personaSuffix`。空的那一段不出現。

`core` 開著時，身分已經在核心規則裡，`personaPrefix` 不用再寫。

## 可以用的變數

`domainPack`、`tenantConfig`、`personaPrefix` 和 `personaSuffix` 可以用這兩個變數：

| 變數 | 值 |
| --- | --- |
| `{{model}}` | 這次請求用的模型 |
| `{{cwd}}` | 固定是 `/`，也就是工作區的根 |

- 寫了別的名字就算設定寫錯。`single` 和 CLI 起不來。組合模式的 serve 起得來，但每條新對話都開不起來，原因記在伺服器日誌。
- `core` 開著時，`agentName` 和 `organizationName` 不能含 `{{`。

## 長度上限

`personaSuffix` 最多 16,384 個 UTF-8 位元組，其餘幾段合起來也是 16,384。超過時，新對話開不起來。其他來源的上限見[各注入源的用量](session-log.md#各注入源的用量)。

## 原稿

| 檔案 | 內容 |
| --- | --- |
| [`core.en.md`](../../harness/packages/nexus-plugin-system-prompt/core/core.en.md) | 核心規則，送給模型的就是這一份 |
| [`core.zh.md`](../../harness/packages/nexus-plugin-system-prompt/core/core.zh.md) | 核心規則的中文對照，不在安裝包裡 |
| [`judgment-method/SKILL.md`](../../harness/packages/nexus-plugin-system-prompt/skills/judgment-method/SKILL.md) | 完整的判斷方法，是一份技能 |
| [`judgment-method.zh.md`](../../harness/packages/nexus-plugin-system-prompt/core/judgment-method.zh.md) | 判斷方法的中文對照，不在安裝包裡 |

判斷方法不會自己掛上。要用，見[加上判斷方法](../operations/plugins.md#加上判斷方法)。
