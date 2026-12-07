/**
 * 模型型錄：每顆模型的窗口、輸出上限、收哪些種類的輸入、推理等級，以及怎麼關推理。
 *
 * **型錄的來源是設定，不去問端點有哪些模型**；每一筆帶 `id`、`contextWindow`、`maxTokens`（設了就是這顆每次請求的預設輸出上限）、
 * `input`、`reasoningEfforts` 與 `compat`；`models` 整份取代型錄，不是逐筆合併。
 * 只有查詢與解析在這裡，不裝功能；設定的邊界在 `config.ts`。
 *
 * ## 欄位的設計
 *
 * - **有一格 `tokenizer`。** 我們的估算以 o200k 為底，而出廠預設模型把數字逐位切詞，數字為主的內容
 *   會少估到一半，所以記在條目上、跟 id 同一筆（理由同下面的 `compat`：換模型時要一起換）。
 * - **有一格 `imageBudget`。** 端點的收圖上限是**每顆模型各自的**（`meta/llama-3.2-90b-vision-instruct` 每次請求最多一張），
 *   所以跟 id 同一筆、換模型時一起換。
 * - **`compat` 收 `chatTemplateKwargs` 與 `supportsFinishReason`。** chat template 參數的值認兩個佔位符：
 *   `{ $var: 'thinking.enabled' }` 在 `off` 解成 `false`、其他送得出去的等級解成 `true`；`{ $var: 'thinking.effort' }` 解成那一級在
 *   `reasoningEfforts` 裡的值（`off` 的值是 `null` 時整格不送）。
 * - **`reasoningEfforts` 的鍵是給人選的等級名字，值是線上的寫法。** `off` 是「不推理」，`default` 是保留名：等於沒指定等級，送這一筆的
 *   `defaultEffort`，沒寫 `defaultEffort` 就什麼都不送、用模型自己的預設；它的值不會被送出去。其餘等級的值經 `thinking.effort` 送出去（{@link effortBody}）。
 * - **`reasoningEfforts` 的驗證。** 空 dict（含 YAML 寫了 `reasoningEfforts:` 卻沒給值的 `null`，兩者併成一則）、`off` 以外的等級沒有線上的寫法、
 *   值是空字串、宣告了 `off` 與 `default` 以外的等級卻沒有 `thinking.effort` 佔位符（選得到卻送不出去），都在載入時拒收，
 *   訊息指名是哪一顆模型的哪一級。這裡是 zod 的 `superRefine`，收集**所有**問題一次報完（一筆裡好幾個等級寫壞時不必改一個、重跑一次）。
 *   不要求「`off` 以外至少一級」（`{ off: null }` 是有意義的宣告：這顆會推理、可以關掉、預設照模型自己的），
 *   鍵也不限制名字（出廠那一筆的鍵是 `off` 與 `default`）。
 * - **`defaultEffort` 是沒指定等級時，對話請求送的等級。** 沒寫就什麼都不送，出廠那一筆不寫。主請求都不送時，`default` 是模型自己的預設，
 *   **開不開推理各顆不同**：`nvidia/nemotron-3.5-bolt-e4b` 35 則回覆的推理 token 全是 0，
 *   `nvidia/nemotron-3.5-super-vl-120b-a12b` 24 則全部大於 0。明著送 `enable_thinking: true` 跟不送不等價：Bolt 這時才推理，
 *   同一份請求（時間讀數排在問題之後）8 次裡有 6 次不呼叫工具（量測：2026-10-30，NVIDIA 閘道），所以送不送由型錄逐顆決定，不預設送。
 *
 * @module
 */

import { z } from 'zod';

import { declareSubmitChecks } from './submit-checks.js';

/** 保留的等級名：等於沒指定等級。見檔頭。 */
export const DEFAULT_EFFORT = 'default';

/** 一筆模型的輸入種類。 */
const inputKinds = ['text', 'image'] as const;

const templateVars = ['thinking.enabled', 'thinking.effort'] as const;

const chatTemplateValue = z.union([
  z.strictObject({ $var: z.enum(templateVars) }),
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
]);

/** 一筆型錄條目的欄位，見檔頭。`strictObject`：多寫一個欄位是打錯字。跨欄位的檢查在下面的 {@link modelEntrySchema}。 */
const modelEntryFields = z.strictObject({
  /** 送給端點的模型 id。 */
  id: z.string().min(1),
  /** 請求加回應合起來的上限（token），記量過的下限。 */
  contextWindow: z.number().int().positive(),
  /**
   * 這顆每一次請求送出去的 `max_tokens`。**下限 1 是承重的**：`live-model.ts` 的 `isDerivedContextOverflow`
   * 唯一的前提是我們送出去的輸出上限恆為正數（那樣伺服器回來的負值才只可能是它自己導出來的）。
   */
  maxTokens: z.number().int().positive(),
  /**
   * 收哪些種類的輸入。**這是對端點的宣告，不是檢查**：宣告收圖、端點卻不收，會在請求當下被供應商拒絕。
   * 沒寫就是「沒宣告」，不當成收圖，見 {@link acceptsImages}。
   */
  input: z.array(z.enum(inputKinds)).optional(),
  /**
   * 一次請求收得下的圖有多少。
   * 單位是**張數與位元組**（圖片 base64 的總長度），不是 token。**沒寫就是沒宣告＝不檢查**：
   * 超額時最舊的圖被換成佔位字並記一筆 `image/offload`，之後每次請求都沿用。只有量過端點的才宣告，量法與數字寫在條目旁的註解。
   */
  imageBudget: z
    .strictObject({
      maxImages: z.number().int().positive().optional(),
      maxBytes: z.number().int().positive().optional(),
    })
    .optional(),
  /**
   * 可選的推理等級：鍵是給人選的名字，值是線上的寫法，`null` 是沒有線上寫法（`off:`）；`false` 是這顆不推理。
   * 沒寫就是沒宣告。
   */
  reasoningEfforts: z
    .union([
      z.literal(false),
      z.record(z.string(), z.string().nullable()),
      // YAML 寫了 `reasoningEfforts:` 卻沒給值會是 `null`。它跟 `{}` 併成同一則訊息；這裡讓它過了欄位這一層，
      // 由下面的 `superRefine` 帶 id 拒收（欄位層的 union 錯誤只有 `Invalid input`，沒有指名是哪一顆）。拒收之後不會有 `null` 流到消費者，
      // 所以輸出型別是 `never`。不用 `.transform` 改型別：表單帶不出轉換（設定表單一致性格），這裡只在型別上收窄。
      z.null() as unknown as z.ZodType<never, null>,
    ])
    .optional(),
  /**
   * 沒指定等級時，對話請求送的推理等級：`reasoningEfforts` 裡宣告過的一級（不能是 `default`）。沒寫就什麼都不送，見檔頭。
   */
  defaultEffort: z.string().min(1).optional(),
  /**
   * 這顆模型的 tokenizer 跟 o200k 不一樣的地方，給 token 估算用。
   * 今天只有一格：`digits: 'single'` 是這顆把數字逐位切成一個 token 一位（o200k 是最多三位一組）。**沒寫就是照
   * o200k 估**。只有量過的才宣告：`nemotron-3-super-120b-a12b` 量到數字為主的內容（CSV）真實是 o200k 的 1.88 倍，
   * 按位數計之後差 0.0%。
   */
  tokenizer: z.strictObject({ digits: z.enum(['grouped', 'single']) }).optional(),
  /** 線上相容開關，見檔頭「欄位的設計」。 */
  compat: z
    .strictObject({
      /** 送成 `chat_template_kwargs` 的參數。 */
      chatTemplateKwargs: z.record(z.string(), chatTemplateValue).optional(),
      /**
       * 這個端點的串流會不會送 `finish_reason`。
       * **沒寫就是 `true`**：串流在收到結束原因之前結束算斷線、陌生的結束原因算失敗。內網自架端點（vLLM 之類）不送時設 `false`，
       * 兩項檢查都關掉，行為同沒有這一層。
       */
      supportsFinishReason: z.boolean().optional(),
    })
    .optional(),
});

/**
 * 一筆型錄條目，見檔頭。
 *
 * `reasoningEfforts` 做三條檢查：
 * 空 dict 拒收、`off` 以外的等級不能留空（沒有線上的寫法）、值不能是空字串。放在條目這一層，因為 record 那一支拿不到 `id`，訊息要指名是哪一顆。
 */
export const modelEntrySchema = modelEntryFields
  .superRefine((entry, context) => {
    const efforts = entry.reasoningEfforts;
    if (entry.defaultEffort !== undefined) {
      const declared = efforts !== undefined && efforts !== false && (efforts as unknown) !== null;
      if (entry.defaultEffort === DEFAULT_EFFORT) {
        context.addIssue({
          code: 'custom',
          path: ['defaultEffort'],
          message: `模型 "${entry.id}" 的 defaultEffort 不能是 default：要用模型自己的預設，整格不寫`,
        });
      } else if (!declared || !Object.hasOwn(efforts, entry.defaultEffort)) {
        context.addIssue({
          code: 'custom',
          path: ['defaultEffort'],
          message: `模型 "${entry.id}" 的 defaultEffort "${entry.defaultEffort}" 不在 reasoningEfforts 宣告的等級裡`,
        });
      }
    }
    if (efforts === undefined || efforts === false) return;
    // 欄位型別排除了 `null`（見 `reasoningEfforts` 那一格），所以比較要先放寬。
    if ((efforts as unknown) === null || Object.keys(efforts).length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['reasoningEfforts'],
        message: `模型 "${entry.id}" 的 reasoningEfforts 是空的：列出提供的等級，非推理模型寫 false，或整格不寫`,
      });
      return;
    }
    const sendsEffort = templateUses(entry, 'thinking.effort');
    for (const [level, wire] of Object.entries(efforts)) {
      if (wire === null) {
        if (level !== 'off') {
          context.addIssue({
            code: 'custom',
            path: ['reasoningEfforts', level],
            message: `模型 "${entry.id}" 的 reasoningEfforts.${level} 沒有線上的寫法：要寫送給端點的值，只有 off 可以留空`,
          });
        }
      } else if (wire === '') {
        context.addIssue({
          code: 'custom',
          path: ['reasoningEfforts', level],
          message: `模型 "${entry.id}" 的 reasoningEfforts.${level} 不能是空字串`,
        });
      } else if (level !== 'off' && level !== DEFAULT_EFFORT && !sendsEffort) {
        context.addIssue({
          code: 'custom',
          path: ['reasoningEfforts', level],
          message:
            `模型 "${entry.id}" 的 reasoningEfforts.${level} 送不出去：` +
            'compat.chatTemplateKwargs 要有一格寫成 { $var: thinking.effort }',
        });
      }
    }
  })
  .meta(
    declareSubmitChecks(
      '`defaultEffort` 是 `reasoningEfforts` 宣告過的一級；`reasoningEfforts` 不是空的，`off` 以外的等級有線上的寫法，而且送得出去',
    ),
  );

type ModelEntryFieldsType = z.infer<typeof modelEntryFields>;

/** 驗過的一筆條目。 */
export type ModelEntry = z.infer<typeof modelEntrySchema>;

/** 型錄：一串條目，`id` 不重複。 */
export const modelCatalogSchema = z
  .array(modelEntrySchema)
  .superRefine((entries, context) => {
    const seen = new Set<string>();
    for (const [index, entry] of entries.entries()) {
      if (seen.has(entry.id)) {
        context.addIssue({
          code: 'custom',
          path: [index, 'id'],
          message: `型錄裡 "${entry.id}" 出現了不只一次`,
        });
      }
      seen.add(entry.id);
    }
  })
  .meta(declareSubmitChecks('型錄裡的 `id` 不重複'));

/**
 * 依模型 id 查那一筆。
 *
 * @returns 那一筆；型錄沒有就 `undefined`。
 */
export function findModelEntry(catalog: readonly ModelEntry[], id: string): ModelEntry | undefined {
  return catalog.find((entry) => entry.id === id);
}

/**
 * 依模型 id 取那一筆，型錄沒有就拋。
 *
 * @returns 那一筆。
 */
export function requireModelEntry(catalog: readonly ModelEntry[], id: string): ModelEntry {
  const entry = findModelEntry(catalog, id);
  if (entry === undefined) {
    const known = catalog.map((each) => each.id).join('、');
    throw new Error(`型錄裡沒有模型 "${id}"（型錄有：${known === '' ? '（空的）' : known}）`);
  }
  return entry;
}

/**
 * 型錄裡把數字逐位切詞的模型 id，給 {@link TokenAnchorBook} 的建構子。
 *
 * @returns 宣告了 `tokenizer.digits: 'single'` 的那幾顆的 id。
 */
export function singleDigitModelIds(catalog: readonly ModelEntry[]): string[] {
  return catalog.filter((entry) => entry.tokenizer?.digits === 'single').map((entry) => entry.id);
}

/** 收不收圖的三種答案。 */
export type ImageSupport = 'accepts' | 'rejects' | 'undeclared';

/**
 * 這一筆收不收圖。**沒宣告 `input` 就回 `'undeclared'`，不當成收圖**。
 *
 * @returns `'accepts'`（宣告了 `image`）、`'rejects'`（宣告了 `input` 但沒有 `image`）、`'undeclared'`（沒宣告）。
 */
export function acceptsImages(entry: ModelEntry): ImageSupport {
  if (entry.input === undefined) return 'undeclared';
  return entry.input.includes('image') ? 'accepts' : 'rejects';
}

/**
 * 這一筆**宣告了** `off` 那一級（`reasoningEfforts` 有 `off` 這個鍵）。看宣告，不看值：`off: null` 的意思是「支援，但什麼都不送」。
 * {@link titleEffort} 用它決定標題關不關推理；標題送的與記的都出自 `titleEffort`。
 *
 * @returns 宣告了就 `true`；沒宣告、`reasoningEfforts` 是 `false`（不推理）或沒寫，都是 `false`。
 */
export function declaresOffEffort(entry: ModelEntry): boolean {
  const efforts = entry.reasoningEfforts;
  return efforts !== undefined && efforts !== false && Object.hasOwn(efforts, 'off');
}

function templateUses(entry: ModelEntryFieldsType, name: (typeof templateVars)[number]): boolean {
  const template = entry.compat?.chatTemplateKwargs;
  return (
    template !== undefined &&
    Object.values(template).some(
      (value) => typeof value === 'object' && value !== null && value.$var === name,
    )
  );
}

export function declaredEfforts(entry: ModelEntry): string[] {
  const efforts = entry.reasoningEfforts;
  return efforts === undefined || efforts === false ? [] : Object.keys(efforts);
}

/**
 * 某一級要加進請求 body 的東西。沒給等級或給 `default`：空物件（什麼都不加）。`off`：沒宣告 `off` 或沒有 chat template 參數也是空物件。
 * 其餘等級：把 `compat.chatTemplateKwargs` 的佔位符解開（`thinking.enabled` 解成 `true`、`thinking.effort` 解成那一級的值）。
 *
 * @returns 要疊進請求 body 的頂層欄位。
 * @throws 給的等級（`off`、`default` 以外）這顆沒有宣告：呼叫端該先驗過。
 */
export function effortBody(entry: ModelEntry, effort: string | undefined): Record<string, unknown> {
  if (effort === undefined || effort === DEFAULT_EFFORT) return {};
  const efforts = entry.reasoningEfforts;
  const declared = efforts !== undefined && efforts !== false && Object.hasOwn(efforts, effort);
  if (effort === 'off') {
    if (!declared) return {};
  } else if (!declared) {
    throw new Error(`模型 "${entry.id}" 沒有宣告推理等級 "${effort}"`);
  }
  const template = entry.compat?.chatTemplateKwargs;
  if (template === undefined) return {};
  const wire = (efforts as Record<string, string | null>)[effort] ?? null;
  const resolved: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(template)) {
    if (typeof value !== 'object' || value === null) {
      resolved[name] = value;
    } else if (value.$var === 'thinking.enabled') {
      resolved[name] = effort !== 'off';
    } else if (wire !== null) {
      resolved[name] = wire;
    }
  }
  return { chat_template_kwargs: resolved };
}

/**
 * 這顆**關不掉推理**：宣告了推理等級，卻沒有 `off`。沒宣告 `reasoningEfforts` 或寫 `false` 都不算（不知道、或不推理）。
 */
export function reasoningCannotBeOff(entry: ModelEntry): boolean {
  const efforts = entry.reasoningEfforts;
  return efforts !== undefined && efforts !== false && !Object.hasOwn(efforts, 'off');
}

/**
 * 標題請求用哪一級：宣告了 `off` 就關推理；否則用標題那一列設定的等級（這顆有宣告、而且不是 `default` 才用），再沒有就用這顆的 `defaultEffort`。
 * 標題請求送的（`assembly-root.ts` 的 `titleRequestOf`；`createLiveModel` 沒給 effort 時也用它）與 `session/title-llm-request` 記的出自這一處。
 *
 * @param configured - `thread-title-llm` 那一列的 `reasoningEffort`。
 * @returns 那一級的名字；`undefined` 是什麼都不送。
 */
export function titleEffort(entry: ModelEntry, configured: string | undefined): string | undefined {
  if (declaresOffEffort(entry)) return 'off';
  if (
    configured !== undefined &&
    configured !== DEFAULT_EFFORT &&
    declaredEfforts(entry).includes(configured)
  ) {
    return configured;
  }
  return entry.defaultEffort;
}
