/**
 * 金額的 `$` 照字面（#3552）：後面緊接數字的 `$` 不當行內公式的起點。
 *
 * `math()` 只要同一段裡有兩個 `$` 就配成公式，「從 $5 到 $10」整段中間會畫成 KaTeX。回答多半是一般敘述，兩種
 * 讀法都通的時候照原文：代價是 `$2x$` 這類數字開頭的公式也照字面顯示（`$$…$$`、`\(…\)` 不受影響）。只看開頭的
 * `$`，所以 `$x^2$` 照舊。
 */

import { asciiDigit } from 'micromark-util-character';
import { codes, types } from 'micromark-util-symbol';
import type { Code, Extension, Previous, State, Tokenizer } from 'micromark-util-types';

/**
 * 跟 `math()` 行內公式同一個起點條件。micromark 只要清單裡有一個 construct 的 `previous` 過了就整串都試，
 * 這裡放寬的話，`$$` 的第二個 `$` 會被拿去配公式。
 */
const previousNotDollar: Previous = function (code) {
  if (code !== codes.dollarSign) return true;
  return this.events.at(-1)?.[1].type === types.characterEscape;
};

/** 認到「`$`＋數字」就把這個 `$` 當一般文字吃掉，`math()` 在這個位置就沒有機會。 */
const tokenizeDollarAmount: Tokenizer = function (effects, ok, nok) {
  return start;

  function start(code: Code): State | undefined {
    effects.enter(types.data);
    effects.consume(code);
    return after;
  }

  function after(code: Code): State | undefined {
    if (!asciiDigit(code)) return nok(code);
    effects.exit(types.data);
    return ok(code);
  }
};

export function literalDollarAmounts(): Extension {
  return {
    text: {
      [codes.dollarSign]: {
        name: 'literalDollarAmount',
        previous: previousNotDollar,
        tokenize: tokenizeDollarAmount,
      },
    },
  };
}
