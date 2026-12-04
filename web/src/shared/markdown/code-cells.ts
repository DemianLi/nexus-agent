/**
 * 表格格子裡代碼類的短值（設備編號 `AHU-07`、日期、料號），#3568。
 *
 * 瀏覽器可以在 `-` 後面換行，窄欄裡就把 `AHU-07` 拆成兩行。`render.tsx` 掛 `md-code-short`；要不要整格不斷行由版面決定，
 * 目前只有嵌入版的窄框套（`app/embed/layout.ts`）。
 *
 * @module
 */

/** 幾個字元以內算短值。 */
export const CODE_SHORT_MAX = 20;

/** 沒有空白、用 `-` 串起來的英數段。 */
const CODE = /^[A-Za-z0-9_.#/]+(?:-[A-Za-z0-9_.#/]+)+$/u;

export function isShortCodeCell(text: string): boolean {
  const value = text.trim();
  return value.length <= CODE_SHORT_MAX && CODE.test(value);
}
