/**
 * 文字寬度估算與斷行。
 *
 * 伺服器端沒有字型，量不出真實寬度，所以按字元類別估一個**偏寬**的值：CJK 與全形一個字寬、
 * 大寫與數字略寬於小寫、空白與標點窄。偏寬的代價是框多留一點邊；偏窄會讓字超出框。
 */

const CJK = /[ᄀ-ᇿ⺀-鿿ꥠ-꥿가-퟿豈-﫿︰-﹯＀-￯\u{20000}-\u{2fa1f}]/u;
const WIDE_SYMBOL = /[←-⯿\u{1f000}-\u{1faff}]/u;

/** 一個字元的寬度，單位是字級的倍數。 */
export function charEm(char: string): number {
  if (CJK.test(char) || WIDE_SYMBOL.test(char)) return 1.02;
  if (char === ' ') return 0.32;
  if (/[A-Z]/.test(char)) return 0.7;
  if (/[a-z]/.test(char)) return 0.56;
  if (/[0-9]/.test(char)) return 0.6;
  if (/[.,;:'"!|il`]/.test(char)) return 0.34;
  if (/[mwMW@%]/.test(char)) return 0.9;
  return 0.6;
}

/** 一行文字的寬度（像素）。 */
export function textWidth(text: string, fontSize: number): number {
  let em = 0;
  for (const char of text) em += charEm(char);
  return em * fontSize;
}

/**
 * 依最大寬度斷行：優先在空白後斷，CJK 任意字之間可斷，其餘硬切。換行符號照原樣斷。
 * 不截斷、不加刪節號：每個字都留著，行數由寬度決定。
 */
export function wrapText(text: string, fontSize: number, maxWidth: number): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    let current = '';
    let width = 0;
    let lastBreak = -1;
    const chars = [...paragraph];
    for (let index = 0; index < chars.length; index += 1) {
      const char = chars[index]!;
      const w = charEm(char) * fontSize;
      if (width + w > maxWidth && current.length > 0) {
        if (lastBreak > 0 && lastBreak < [...current].length && !CJK.test(char)) {
          const head = [...current].slice(0, lastBreak).join('').trimEnd();
          const rest = [...current].slice(lastBreak).join('');
          lines.push(head);
          current = rest;
          width = textWidth(current, fontSize);
        } else {
          lines.push(current.trimEnd());
          current = '';
          width = 0;
        }
        lastBreak = -1;
      }
      current += char;
      width += w;
      if (char === ' ' || CJK.test(char)) lastBreak = [...current].length;
    }
    lines.push(current.trimEnd());
  }
  return lines.length === 0 ? [''] : lines;
}

/** 多行中最寬的那一行。 */
export function maxLineWidth(lines: readonly string[], fontSize: number): number {
  let widest = 0;
  for (const line of lines) widest = Math.max(widest, textWidth(line, fontSize));
  return widest;
}
