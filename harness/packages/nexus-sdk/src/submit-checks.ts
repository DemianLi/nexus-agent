/**
 * 設定裡 JSON Schema 講不出來、只能在提交時由伺服器查的限制，怎麼宣告。
 *
 * 在掛那幾條 `refine` 的節點上：`schema.refine(…).refine(…).meta(declareSubmitChecks(a, b))`，一條 `refine` 一句說明。
 * `@nexus/core` 的 `configToJsonSchema` 讀這個鍵，把宣告列在結果的 `submitChecks`；轉出的 JSON Schema 不帶它。
 *
 * @module
 */

const SUBMIT_CHECKS_META_KEY = 'nexusSubmitChecks';

/**
 * @param descriptions - 一條 `refine` 一句給人看的說明，空字串不算宣告。
 * @returns 給 `.meta` 的物件。
 */
export function declareSubmitChecks(
  ...descriptions: readonly string[]
): Record<string, readonly string[]> {
  return { [SUBMIT_CHECKS_META_KEY]: descriptions };
}
