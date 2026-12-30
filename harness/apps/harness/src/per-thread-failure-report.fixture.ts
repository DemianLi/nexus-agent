/**
 * per-thread 測試失敗時印的內容：serve 日誌的尾段與監督行程的稽核檔，key 與登入憑證先遮掉。
 * CI 的日誌是公開的，所以遮兩層：這條測試手上知道的值（含編碼過的樣子）逐一遮，不知道的照形狀遮。
 */

import { createRedactor } from '@nexus/mcp-pool';
import { parse } from 'yaml';

/** 日誌與稽核檔各印最後這麼多字。 */
export const REPORT_TAIL_CHARS = 20_000;

/** 認得出來的憑證形狀；第一組是留著的前綴。 */
const CREDENTIAL_SHAPES: readonly RegExp[] = [
  /((?:Bearer|Basic) )[^\s"]+/gu,
  /(\b)(?:nvapi|sk)-[\w-]+/gu,
  /(:\/\/)[^/\s]+(?=@)/gu,
  /((?:token|secret|password|api_key|authorization|cookie)"?[=:] ?"?)[^\s"&]+/giu,
];

/** 受管憑證檔裡的每個字串值；解不開就是 `undefined`，那時不知道要遮什麼。 */
export function credentialValuesIn(text: string): string[] | undefined {
  try {
    const refs = (parse(text) as { refs?: Record<string, unknown> } | null)?.refs ?? {};
    return Object.values(refs).filter((value) => typeof value === 'string');
  } catch {
    return undefined;
  }
}

export function redactReport(text: string, secrets: Iterable<string>): string {
  const known = createRedactor(secrets).scrubText(text);
  return CREDENTIAL_SHAPES.reduce(
    (scrubbed, shape) => scrubbed.replace(shape, '$1[redacted]'),
    known,
  );
}

/** 先遮再截：截斷點落在憑證中間時，剩下的半截就認不出來了。 */
export function renderFailureReport(input: {
  readonly logs: readonly string[];
  /** 每個 home 一份；`undefined` 是沒讀到。 */
  readonly audits: readonly (string | undefined)[];
  /** `undefined` 是有憑證檔解不開：不知道要遮什麼，就什麼都不印。 */
  readonly secrets: ReadonlySet<string> | undefined;
}): string {
  const { secrets } = input;
  if (secrets === undefined) return '憑證檔解不開，serve 日誌與稽核檔不印';
  const section = (title: string, text: string): string =>
    `── ${title} ──\n${redactReport(text, secrets).slice(-REPORT_TAIL_CHARS)}`;
  return [
    ...input.logs.map((log, i) => section(`第 ${String(i + 1)} 台 serve 的日誌尾段`, log)),
    ...input.audits.map((audit) => section('監督行程的稽核檔', audit ?? '（沒讀到）')),
  ].join('\n');
}
