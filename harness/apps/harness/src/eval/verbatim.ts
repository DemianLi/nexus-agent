/** 嵌入版兩支量測的 rubric 共用的照抄判定。 */

/** 照抄的門檻：回答裡出現固定的字連續這麼多字就算。 */
const VERBATIM_RUN = 12;

/** `answer` 裡有沒有連續照抄任一段固定字。 */
export function quotesVerbatim(answer: string, pieces: readonly string[]): boolean {
  return pieces.some((piece) => {
    for (let start = 0; start + VERBATIM_RUN <= piece.length; start += 1) {
      if (answer.includes(piece.slice(start, start + VERBATIM_RUN))) return true;
    }
    return false;
  });
}
