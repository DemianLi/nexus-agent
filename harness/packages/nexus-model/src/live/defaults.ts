/**
 * 真實供應商那一列的出廠預設值：端點、模型 id、金鑰的名字、兩格逾時、預設那顆在型錄裡的那一筆。
 *
 * 它們是 `live-model` 那一列（`config.ts`）的 schema 預設。**測量與理由留在各常數的說明**——部署要改其中一個之前，該讀的就是那一段。
 * 用這些值的實作（`createLiveModel`、閒置逾時、上下文溢出的判別）在宿主的 `live-model.ts`。
 *
 * @module
 */

import type { ModelEntry } from './catalog.js';

export const DEFAULT_LIVE_BASE_URL = 'https://integrate.api.nvidia.com/v1';

/**
 * NVIDIA 閘道上的預設模型 id。
 *
 * ## 這顆是指定的，不是盤點選出來的
 *
 * 不走盤點與決選：`nvidia/nemotron-3-super-120b-a12b` 已下架，這把 key 回 `404 Not found for account`。
 *
 * 它在 2026-09-04 的決選（七題 × 3 次）裡是這一行：
 *
 * | | 難題 arg | 七題 arg | 多叫 | token | 秒 | 評到分 |
 * | --- | --- | --- | --- | --- | --- | --- |
 * | `google/gemma-4-31b-it` | 0.93 | 0.97 | 0.57 | 7639 | 17.5 | 21/21 |
 * | **這一個** | 0.93 | 0.97 | 1.33 | 13530 | 38.4 | 21/21 |
 * | `nvidia/nemotron-3-super-120b-a12b` | 0.98 | 0.99 | 0.29 | 10661 | 8.0 | 21/21 |
 * | `openai/gpt-oss-20b` | 0.92 | 0.96 | 0.45 | 7076 | 17.1 | 20/21 |
 *
 * **它比 `nemotron-3-super-120b-a12b` 慢，也比較會多叫**。逾時與摘要門檻對這顆的量測（2026-11-02）：
 *
 * | 串流請求 | 首事件 | 段間最大間隔 | 全程 |
 * | --- | --- | --- | --- |
 * | 32 token 的中文問答 | 0.4 秒 | 1.0 秒 | 9.6 秒 |
 * | 100,029 token（摘要門檻的大小） | 4.1 秒 | 0.5 秒 | 16.2 秒 |
 *
 * - {@link DEFAULT_LIVE_TIMEOUT_MS} 180 秒、{@link DEFAULT_LIVE_STREAM_IDLE_TIMEOUT_MS} 90 秒都遠大於上表。
 * - `turn-timeout` 30 分鐘：32 token 那題非串流量到過 58.2 秒，乘上 serve 一輪最多 23 次模型呼叫約 22 分鐘，蓋得過；這只是單次量到的最慢值。
 * - 摘要門檻是絕對值 `tokens: 100_000`，約佔這顆窗口 1/8，塞得下。
 *
 * ## 窗口是量到的，而且大得離譜
 *
 * **≥ 784,369 token**（2026-11-02）。判準不是「沒回錯」——那分不出截斷：把一個唯一暗號放在提示詞**最前面**、再塞 400 萬
 * 個字元、最後要求它唸回來，推理裡唸對了，`usage.prompt_tokens` 從 392,212 線性到 784,369，連同 `max_tokens` 16384
 * 都收。所以**不是截斷，是真的讀到了**。那兩次答案都只在推理裡、正文是空的；`serve` 實跑與一般問答正文都有。
 * 端點自己講的上限是 100 萬（1,098,060 token 回 `400 maximum context length is 1000000 tokens`），這段沒有唸回來量過，型錄記的是唸得回來的下限。
 *
 * 對照組 `openai/gpt-oss-20b` 在 2026-09-04 量到的是 **131,007**（128K 扣掉約 65 個 template
 * overhead），做法是反解那個導出來的負 `max_tokens`（見 宿主的 `isDerivedContextOverflow`）。
 * 同一個端點上兩顆模型差五倍以上——**窗口不能從端點推得，只能逐顆量**。
 *
 * **直接後果**：這一顆身上**逼不出上下文溢出**。`DEFAULT_SUMMARIZATION` 的 `tokens: 100_000`
 * 在這個窗口上約 1/8，摘要會遠遠早於任何溢出發生。宿主的 `isDerivedContextOverflow` 因此
 * 對**預設路徑**是備而不用的——它仍然要留著，因為 eval 會把 `gpt-oss-20b` 那一階逐一傳進
 * 宿主的 `createLiveModel`，而那一顆 131,007 就滿了。
 *
 * ## 邊界
 *
 * **候選集合綁在帳號上，也綁在時間上**：`GET /models` 列得出來不代表叫得動，同一把 key 幾輪盤點成員就換過。
 *
 * 這是**預設**的 id：`cli:live` / `serve:live` 走 `live-model` 那一列（出貨值與它相同），
 * eval 直接吃 schema 預設，尺寸比較則把各道階梯的 id 逐一傳進 宿主的 `createLiveModel`。
 *
 * **換它之前**：新的那顆要先量過吃得下 {@link DEFAULT_LIVE_MAX_OUTPUT_TOKENS}，
 * 兩個是綁著的（`config.ts` 的檔頭）。
 */
export const DEFAULT_LIVE_MODEL_ID = 'nvidia/nemotron-3.5-lightning-30b-a3b';

/** 環境變數名。刻意不叫 `OPENAI_API_KEY`（`openai` SDK 的預設），免得這把 key 是誰的變模糊。 */
export const LIVE_API_KEY_ENV = 'NVIDIA_API_KEY';

/**
 * 「連線到第一則事件」的逾時上限（SDK 的 `timeout`）。
 *
 * **這不是調校，是止血。** 這個端點的失敗模式是**永遠不回來**，
 * 而尺寸比較是一連串請求 —— 沒有上限的話，中間掛住一次換來的是整輪比較沒有結果，
 * 而不是「那一格失敗」。
 *
 * **為什麼是 180 秒**：視覺模型吐第一則事件前會先吃圖，`meta/llama-3.2-90b-vision-instruct` 實測首事件 133 秒。
 * 兩段的性質不同——首事件前的等待含排隊與預處理（吃圖），本來就長；吐字之後的停頓才是「掛住」的訊號——
 * 所以兩段各自有各自的值。
 *
 * **範圍**：連線到第一則事件，由 SDK 的計時器管；逾時算 `TIMEOUT`，由 `@nexus/core` 的 `stream-retry.ts` 整次重打
 * （政策在 `config.ts` 的 `retryPolicy`）。
 * 第一則事件**之後**每一段的閒置歸 {@link DEFAULT_LIVE_STREAM_IDLE_TIMEOUT_MS} 與宿主的 `withStreamIdleTimeout`，
 * 逾時同樣整次重打，兩段共用同一份預算。
 *
 * **最壞情況是它乘上重試次數**：開了線卻不吐位元組，每一次都等滿，180 秒 × (6 + 1) = 1260 秒，再加上
 * 退避的約 25.5 秒（`config.ts` 的偏離二）。
 */
export const DEFAULT_LIVE_TIMEOUT_MS = 180_000;

/**
 * 串流的閒置逾時：第一則事件之後，兩段位元組之間最多等多久（毫秒）。
 *
 * 90 秒照段間停頓量：最慢的成功回應 43 秒，掛住的請求到 90 秒仍是零位元組。
 */
export const DEFAULT_LIVE_STREAM_IDLE_TIMEOUT_MS = 90_000;

/**
 * 我們送出去的輸出上限。
 *
 * **它是正數，而那是 宿主的 `isDerivedContextOverflow` 唯一的前提。** 抽成常數不是為了
 * 好改，是為了讓那個前提在型別旁邊看得見：改成會產生負值或零的東西，那個判別式當場失效。
 * 守住這個前提的是 `live-model` 那一列 schema 的下限 1。
 */
export const DEFAULT_LIVE_MAX_OUTPUT_TOKENS = 16_384;

/**
 * 預設那顆模型在型錄裡的那一筆：出廠型錄只放這一筆。要加一筆先過入場量測：吃得下 {@link DEFAULT_LIVE_MAX_OUTPUT_TOKENS}，窗口不小於量過最小那顆的
 * 131,007。
 *
 * - `contextWindow`：見 {@link DEFAULT_LIVE_MODEL_ID} 的「窗口是量到的」，記的是量過的**下限**。
 * - `maxTokens`：{@link DEFAULT_LIVE_MAX_OUTPUT_TOKENS}，這顆每一次請求送出去的 `max_tokens`。
 * - `input`：只有文字。這顆收不收圖沒有量過，不宣告收圖。
 * - `reasoningEfforts` 與 `compat`：關推理的寫法。**只宣告 `off` 與 `default`
 *   兩級**：這顆開著推理時有沒有分級沒在實際端點量過，`default` 是「不送任何東西、用模型自己的預設」，沒有線上的寫法要送。
 *   `enable_thinking` 那一格寫成 `thinking.enabled` 的佔位符，`off` 那一級把它解成 `false`。寫法的出處見下面
 *   「關推理的寫法是量出來的」。
 * - `tokenizer`：數字逐位切詞，量法見下面。
 *
 * ## 關推理的寫法是量出來的
 *
 * 2026-11-02，這顆、NVIDIA 閘道、非串流，標題形狀的請求（`maxOutputTokens: 64`）：
 *
 * - **不帶**：0/1。`finish_reason: length`、64 個 token 全是推理、正文空。
 * - **帶這一份**：2/2。`stop`、推理 0、輸出 9～10 個 token。
 *
 * 這格的寫法出自 `nemotron-3-super-120b-a12b` 的 model card（「Reasoning OFF」那段），那顆量到不帶 0/6、帶 6/6。
 *
 * ## 數字逐位切詞是量出來的
 *
 * 2026-11-02：6000 位隨機數字的 `prompt_tokens` 是 6019，比 `say ok` 的 18 多 6001，一位一個 token，所以條目宣告
 * `tokenizer.digits: 'single'`。
 *
 * ## 它跟這一筆的 id 是綁著的
 *
 * 關推理的寫法是各家模型自己的（chat template 的參數），不是 OpenAI 協定的一部分。**換模型時要一起換**：新模型
 * 不認得這一格的話，可能回 400，也可能照樣推理；兩種都讓標題一律失敗，而退回標題會把失敗蓋住。所以它住在型錄的
 * 條目裡，跟 id 同一筆。
 *
 * ## 不選等級時只有標題會帶
 *
 * 這一筆不寫 `defaultEffort`，所以主請求不帶 `chat_template_kwargs`，`default` 用模型自己的預設；這顆不帶時會推理（上面「不帶」那組）。
 * 明送 `enable_thinking: true` 跟不送**這顆等不等價沒有量過**，別顆量到不等價——見 `catalog.ts` 檔頭。
 */
export const DEFAULT_LIVE_MODEL_ENTRY: ModelEntry = Object.freeze({
  id: DEFAULT_LIVE_MODEL_ID,
  contextWindow: 784_369,
  maxTokens: DEFAULT_LIVE_MAX_OUTPUT_TOKENS,
  input: Object.freeze(['text' as const]) as ModelEntry['input'],
  reasoningEfforts: Object.freeze({ off: null, default: 'default' }),
  tokenizer: Object.freeze({ digits: 'single' as const }),
  compat: Object.freeze({
    chatTemplateKwargs: Object.freeze({
      enable_thinking: Object.freeze({ $var: 'thinking.enabled' as const }),
    }),
  }),
});
