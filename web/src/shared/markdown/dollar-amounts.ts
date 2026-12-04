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

/** 後面緊接數字的 `$` 不當行內公式的起點，照字面顯示；`$$` 不受影響。 */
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
