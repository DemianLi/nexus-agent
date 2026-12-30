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
  /(\b(?:Bearer|Basic)\s+)[^\s"',\\]+/giu,
  /(\b)(?:nvapi|sk)-[\w-]+/gu,
  /(:\/\/)[^/\s:@]+:[^/\s@]+(?=@)/gu,
  /((?:\b|_)(?:token|secret|password|api[_-]?key|authorization|cookie)["']?\s*[=:]\s*["']?)(?!(?:Bearer|Basic)\s)[^\s"'&,;}\\]+/giu,
];

/** 受管憑證檔裡的每個值；解不開（測試故意寫壞的）就把每一行冒號後面的字當成值。 */
export function credentialValuesIn(text: string): string[] {
  try {
    const refs = (parse(text) as { refs?: Record<string, unknown> } | null)?.refs ?? {};
    return Object.values(refs).filter((value) => typeof value === 'string');
  } catch {
    return [...text.matchAll(/:[ \t]+(\S.*)$/gmu)].map((match) => match[1]!.trim());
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
  /** 每個 home 一份；`undefined` 是沒有那個檔。 */
  readonly audits: readonly (string | undefined)[];
  readonly secrets: Iterable<string>;
}): string {
  const secrets = [...input.secrets];
  const section = (title: string, text: string): string =>
    `── ${title} ──\n${redactReport(text, secrets).slice(-REPORT_TAIL_CHARS)}`;
  return [
    ...input.logs.map((log, i) => section(`第 ${String(i + 1)} 台 serve 的日誌尾段`, log)),
    ...input.audits.map((audit) => section('監督行程的稽核檔', audit ?? '（沒有這個檔）')),
  ].join('\n');
}
