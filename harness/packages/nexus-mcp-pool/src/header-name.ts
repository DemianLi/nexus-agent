/**
 * `connection.headers` 的名稱合不合法，與不合法時的訊息：只寫第幾個與原因，不印名稱。
 *
 * 規則與 Rust 宿主（`host/src/mcp/config.rs` 的 `header_names`）相同，兩邊跑同一份樣本 `credentials-vectors.json` 的 `headerNames`。
 *
 * @module
 */

import { z } from 'zod';

/** HTTP 的 token；長度上限同宿主的 `HeaderName`。 */
const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,65535}$/u;

/** JavaScript 的物件把陣列索引形狀的鍵（`0` 到 2^32−2，沒有前導零）由小到大排在最前面，設定檔裡的順序在解析時就沒了。 */
const isIndexKey = (name: string): boolean =>
  /^(?:0|[1-9][0-9]*)$/u.test(name) && Number(name) < 2 ** 32 - 1;

/** 第 `index` 個名稱不合法怎麼講；`names` 裡有會被提到前面的，就把數法講出來。 */
function problemAt(names: readonly string[], index: number): string {
  const counting = names.some(isIndexKey) ? '（純數字的名稱由小到大算在最前面）' : '';
  return (
    `第 ${String(index + 1)} 個${counting}的名稱不合法：不能是空的，也不能有空格、冒號、換行或非 ASCII 字元` +
    "（只收英數字與 !#$%&'*+-.^_`|~，最長 65535 個字元）"
  );
}

/** `headers` 有不合法的名稱，再試也不會好。訊息沒有名稱，也沒有 `cause`。 */
export class McpHeaderNameError extends Error {
  override readonly name = 'McpHeaderNameError';
}

/**
 * 要在任何會印出名稱的檢查之前叫。
 *
 * @param owner - 訊息開頭指名哪一台的那一段。
 * @throws {McpHeaderNameError} 有名稱不合法；第幾個照 `headers` 的鍵序。
 */
export function assertHeaderNames(headers: Readonly<Record<string, unknown>>, owner = ''): void {
  const names = Object.keys(headers);
  const index = names.findIndex((name) => !HEADER_NAME_PATTERN.test(name));
  if (index >= 0) {
    throw new McpHeaderNameError(`${owner}connection.headers ${problemAt(names, index)}`);
  }
}

/**
 * 掛在 `headers` 那個 record 上：值驗不過、名稱又不合法的，issue 換成一則講第幾個的，路徑停在 `headers`，讀 `issue.path` 的地方因此印不出名稱。
 *
 * **只改寫已經有的 issue，不新增限制**：值沒問題就照收，名稱留到連線那一刻才擋，壞的只有那一台。種類因此不叫 `custom`，
 * `configToJsonSchema` 才不會把它當成 JSON Schema 帶不出來的限制。
 */
export const hideInvalidHeaderNames: z.core.$ZodCheck<Record<string, unknown>> =
  new z.core.$ZodCheck({ check: 'hide_invalid_header_names', when: () => true });
hideInvalidHeaderNames._zod.check = (payload) => {
  const hidden = new Set<string>();
  payload.issues = payload.issues.flatMap((issue) => {
    const name = issue.path?.[0];
    if (typeof name !== 'string' || HEADER_NAME_PATTERN.test(name)) return [issue];
    if (hidden.has(name)) return [];
    hidden.add(name);
    const names = Object.keys(payload.value);
    const message = problemAt(names, names.indexOf(name));
    return [{ code: 'custom', path: [], message, input: undefined }];
  });
};
