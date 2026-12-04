/**
 * 瀏覽器可以在 `-` 後面換行，窄欄裡就把 `AHU-07` 拆成兩行。
 *
 * @module
 */

export const CODE_SHORT_MAX = 20;

const CODE = /^[A-Za-z0-9_.#/]+(?:-[A-Za-z0-9_.#/]+)+$/u;

export function isShortCodeCell(text: string): boolean {
  const value = text.trim();
  return value.length <= CODE_SHORT_MAX && CODE.test(value);
}
