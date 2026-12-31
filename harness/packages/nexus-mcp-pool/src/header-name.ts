/**
 * `connection.headers` 的名稱合不合法，與不合法時的訊息：只寫欄位與原因，不印名稱，也不寫第幾個：
 * 設定送到對話行程時鍵的順序會變，數字對不上設定檔。
 *
 * 規則與 Rust 宿主（`host/src/mcp/config.rs` 的 `header_names`）相同，兩邊跑同一份樣本 `credentials-vectors.json` 的 `headerNames`。
 *
 * @module
 */

import { z } from 'zod';

/** HTTP 的 token；長度上限同宿主的 `HeaderName`。 */
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,65535}$/u;

const PROBLEM =
  '有不合法的名稱：不能是空的，也不能有空格、冒號、換行或非 ASCII 字元' +
  "（只收英數字與 !#$%&'*+-.^_`|~，最長 65535 個字元）";

/** `headers` 有不合法的名稱，再試也不會好。訊息沒有名稱，也沒有 `cause`。 */
export class McpHeaderNameError extends Error {
  override readonly name = 'McpHeaderNameError';
}

/**
 * 要在任何會印出名稱的檢查之前叫。
 *
 * @param owner - 訊息開頭指名哪一台的那一段。
 * @throws {McpHeaderNameError} 有名稱不合法。
 */
export function assertHeaderNames(headers: Readonly<Record<string, unknown>>, owner = ''): void {
  if (Object.keys(headers).some((name) => !HEADER_NAME_PATTERN.test(name))) {
    throw new McpHeaderNameError(`${owner}connection.headers ${PROBLEM}`);
  }
}

/**
 * 掛在 `headers` 那個 record 上：值驗不過、名稱又不合法的，issue 合成一則講原因的，路徑停在 `headers`，讀 `issue.path` 的地方因此印不出名稱。
 *
 * **只改寫已經有的 issue，不新增限制**：值沒問題就照收，名稱留到連線那一刻才擋，壞的只有那一台。種類因此不叫 `custom`，
 * `configToJsonSchema` 才不會把它當成 JSON Schema 帶不出來的限制。
 */
export const hideInvalidHeaderNames: z.core.$ZodCheck<Record<string, unknown>> =
  new z.core.$ZodCheck({ check: 'hide_invalid_header_names', when: () => true });
hideInvalidHeaderNames._zod.check = (payload) => {
  const shown = payload.issues.filter(({ path }) => {
    const name = path?.[0];
    return typeof name !== 'string' || HEADER_NAME_PATTERN.test(name);
  });
  if (shown.length === payload.issues.length) return;
  payload.issues = [...shown, { code: 'custom', path: [], message: PROBLEM, input: undefined }];
};
