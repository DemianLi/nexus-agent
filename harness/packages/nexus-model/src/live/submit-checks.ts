/**
 * 設定裡「提交時由伺服器查」的限制怎麼宣告：同 `@nexus/sdk/v2` 的 `declareSubmitChecks`，產生同一個 `.meta` 鍵。
 *
 * 這個套件不能依賴 `@nexus/sdk`（ADR 0010：宣告了會讓每個相依 `@nexus/core` 的套件在 `pnpm deploy --prod` 缺 peer），
 * 所以這裡寫一份。`@nexus/core` 的 `configToJsonSchema` 讀這個鍵；鍵一旦跟 core 對不上，宣告就不算數，
 * 宿主的 `live-model-plugin.test.ts`（設定表單一致性那條）會紅。
 *
 * @module
 */

const SUBMIT_CHECKS_META_KEY = 'nexusSubmitChecks';

/**
 * @param descriptions - 一條 `refine` 一句給人看的說明。
 * @returns 給 `.meta` 的物件。
 */
export function declareSubmitChecks(
  ...descriptions: readonly string[]
): Record<string, readonly string[]> {
  return { [SUBMIT_CHECKS_META_KEY]: descriptions };
}
