/**
 * 子字串搜尋共用的兩支：截出命中附近的一段、跟 SQLite 的 `LIKE` 同一把尺的小寫。側欄搜尋（`thread-search.ts`）與統計表（`turn-stats/`）都用。
 *
 * @module
 */

/**
 * 截出命中附近的一段。給的是已經壓過空白的全文與命中的位置（code point）。
 *
 * @param text - 壓過空白的那一則。
 * @param matchStart - 第一個命中在第幾個 code point。
 * @param maxChars - 最多幾個 code point。
 */
export function makeSnippet(text: string, matchStart: number, maxChars: number): string {
  const characters = Array.from(text);
  if (characters.length <= maxChars) return text;
  if (maxChars === 1) return '…';
  const matchedIndex = Math.min(matchStart, characters.length - 1);
  let start = Math.max(0, matchedIndex - Math.floor(maxChars / 3));
  const prefix = start > 0 ? '…' : '';
  let suffix = '…';
  let contentLength = maxChars - prefix.length - suffix.length;
  if (contentLength < 1) {
    start = matchedIndex;
    suffix = '';
    contentLength = maxChars - prefix.length - suffix.length;
  } else if (matchedIndex >= start + contentLength) {
    start = matchedIndex - contentLength + 1;
  }
  let end = Math.min(characters.length, start + contentLength);
  if (end === characters.length) {
    suffix = '';
    contentLength = maxChars - prefix.length;
    start = Math.max(0, end - contentLength);
  }
  end = Math.min(characters.length, start + contentLength);
  return `${prefix}${characters.slice(start, end).join('')}${suffix}`;
}

/** 只折 ASCII 的小寫，跟 SQLite 的 `LIKE` 與 `lower()` 同一把尺。 */
export function asciiLower(text: string): string {
  return text.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());
}
