import type { WireContextMeasure } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { compact, contextMeterLabel, contextMeterView } from '@/shared/lib/context-meter-view';

/**
 * 用量表的算法。數字刻意不用出廠的 100000／60：寫死預設值的話這裡要紅；兩道門檻的比例也刻意不同，
 * `approxTokens` 與 `messageCount` 對調的話這裡要紅。
 */

function measure(
  approxTokens: number,
  messageCount: number,
  thresholds: WireContextMeasure['thresholds'],
  messagesCompactable?: boolean,
): WireContextMeasure {
  return {
    approxTokens,
    messageCount,
    thresholds,
    ...(messagesCompactable === undefined ? {} : { messagesCompactable }),
  };
}

/** 出廠形狀的兩道門檻，數字刻意不用 100000／60 以外的；則數那道排後面，同分時不會靠順序贏。 */
const BOTH = [
  { type: 'tokens', value: 100_000 },
  { type: 'messages', value: 60 },
] as const;

describe('contextMeterView', () => {
  it('沒有 measure 就不畫：null，或只有供應商報的 inputTokens（摘要被關掉）', () => {
    expect(contextMeterView(null)).toBeNull();
    expect(contextMeterView({ inputTokens: 7 })).toBeNull();
  });

  it('tokens 比 approxTokens、messages 比 messageCount，環取比例最高的那道', () => {
    // tokens：5/10 = 50%；messages：3/4 = 75%。兩個分子對調的話是 3/10 與 5/4，百分比與兩行的字都會變。
    const view = contextMeterView({
      measure: measure(5, 3, [
        { type: 'tokens', value: 10 },
        { type: 'messages', value: 4 },
      ]),
    });
    expect(view?.percent).toBe(75);
    expect(view?.ratio).toBe(0.75);
    expect(view?.rows.map((row) => [row.type, row.text, row.nearest])).toEqual([
      ['tokens', '約 5／10 token', false],
      ['messages', '3／4 則', true],
    ]);
  });

  it('tokens 那道比較近時由它量', () => {
    const view = contextMeterView({
      measure: measure(9, 1, [
        { type: 'tokens', value: 10 },
        { type: 'messages', value: 4 },
      ]),
    });
    expect(view?.percent).toBe(90);
    expect(view?.rows.map((row) => row.nearest)).toEqual([true, false]);
  });

  it('門檻有幾道就列幾道，照設定的順序；同一種也可以有兩道；同分取排前面的', () => {
    const view = contextMeterView({
      measure: measure(6, 2, [
        { type: 'messages', value: 8 },
        { type: 'tokens', value: 12 },
        { type: 'tokens', value: 30 },
        { type: 'messages', value: 4 },
      ]),
    });
    expect(view?.rows.map((row) => [row.text, row.nearest])).toEqual([
      ['2／8 則', false],
      ['約 6／12 token', true],
      ['約 6／30 token', false],
      ['2／4 則', false],
    ]);
  });

  it('百分比無條件捨去：差一點點到門檻不會顯示 100%', () => {
    const view = contextMeterView({
      measure: measure(999, 0, [{ type: 'tokens', value: 1000 }]),
    });
    expect(view?.percent).toBe(99);
  });

  it('超過門檻時環停在滿格、百分比停在 100', () => {
    const view = contextMeterView({ measure: measure(0, 7, [{ type: 'messages', value: 5 }]) });
    expect(view?.ratio).toBe(1);
    expect(view?.percent).toBe(100);
  });

  it('「目前大小」只在收過 model/usage 時才有，千分位', () => {
    const only = measure(1, 1, [{ type: 'messages', value: 4 }]);
    expect(contextMeterView({ measure: only })?.inputTokens).toBeUndefined();
    expect(contextMeterView({ measure: only, inputTokens: 12345 })?.inputTokens).toBe(
      '12,345 token',
    );
  });

  it('按鈕名稱原樣帶著畫面上的「約 N%」', () => {
    const view = contextMeterView({ measure: measure(0, 3, [{ type: 'messages', value: 7 }]) });
    expect(view && contextMeterLabel(view)).toBe('對話用量：約 42%，點開看明細');
  });
});

describe('contextMeterView：只算會真的觸發的門檻（#1444）', () => {
  const rows = (view: ReturnType<typeof contextMeterView>) =>
    view?.rows.map((row) => [row.type, row.text, row.nearest, row.dormant]);

  it('A. 70／60 則、旗標 false、token 30%：環 30%，則數那行標成不會觸發、不是最近', () => {
    const view = contextMeterView({ measure: measure(30_000, 70, BOTH, false) });
    expect(view?.percent).toBe(30);
    expect(view?.ratio).toBe(0.3);
    expect(rows(view)).toEqual([
      ['tokens', '約 30k／100k token', true, false],
      ['messages', '70／60 則', false, true],
    ]);
  });

  it('B. 旗標 true：環取兩道的最大值，跟沒有旗標以前一樣', () => {
    const view = contextMeterView({ measure: measure(30_000, 70, BOTH, true) });
    expect(view?.percent).toBe(100);
    expect(rows(view)).toEqual([
      ['tokens', '約 30k／100k token', false, false],
      ['messages', '70／60 則', true, false],
    ]);
  });

  it('C. 沒有這一格（舊日誌）：跟有旗標以前逐項相同，不當成 false', () => {
    const view = contextMeterView({ measure: measure(30_000, 70, BOTH), inputTokens: 31_000 });
    expect(view).toEqual({
      ratio: 1,
      percent: 100,
      inputTokens: '31,000 token',
      rows: [
        { type: 'tokens', text: '約 30k／100k token', nearest: false, dormant: false },
        { type: 'messages', text: '70／60 則', nearest: true, dormant: false },
      ],
    });
  });

  it('C2. 只有則數門檻、旗標 false：環 0%、沒有最近那道', () => {
    const view = contextMeterView({
      measure: measure(30_000, 70, [{ type: 'messages', value: 60 }], false),
    });
    expect(view).not.toBeNull();
    expect(view?.ratio).toBe(0);
    expect(view?.percent).toBe(0);
    expect(rows(view)).toEqual([['messages', '70／60 則', false, true]]);
  });

  it('C3. 59／60 則、旗標 true：還沒到門檻也照算（98%），不會在跨過門檻那一刻才跳', () => {
    const view = contextMeterView({ measure: measure(30_000, 59, BOTH, true) });
    expect(view?.percent).toBe(98);
    expect(rows(view)?.map((row) => row[2])).toEqual([false, true]);
  });

  it('旗標 false 只影響則數那道：同種的每一道都不算，tokens 那道照算', () => {
    const view = contextMeterView({
      measure: measure(
        9_000,
        50,
        [
          { type: 'messages', value: 40 },
          { type: 'tokens', value: 10_000 },
          { type: 'messages', value: 80 },
        ],
        false,
      ),
    });
    expect(view?.percent).toBe(90);
    expect(rows(view)?.map((row) => [row[2], row[3]])).toEqual([
      [false, true],
      [true, false],
      [false, true],
    ]);
  });

  it('tokens 那道是 0 時，最近的還是它，不會落到不會觸發的那道', () => {
    const view = contextMeterView({ measure: measure(0, 70, BOTH, false) });
    expect(view?.percent).toBe(0);
    expect(rows(view)?.map((row) => row[2])).toEqual([true, false]);
  });
});

describe('contextMeterView：比例條的「剩下的」', () => {
  const breakdown = { systemTokens: 3, toolsTokens: 2, messageTokens: 1 };
  const free = (approxTokens: number, thresholds: WireContextMeasure['thresholds']) =>
    contextMeterView({ measure: { ...measure(approxTokens, 3, thresholds), breakdown } })?.free;

  it('最近那道是 tokens：門檻減三格，超過就是 0', () => {
    expect(free(6, [{ type: 'tokens', value: 10 }])).toBe(4);
    expect(free(6, [{ type: 'tokens', value: 5 }])).toBe(0);
  });

  it('沒有組成、最近那道是 tokens：沒有這一格', () => {
    const view = contextMeterView({ measure: measure(30, 3, [{ type: 'tokens', value: 100 }]) });
    expect(view?.free).toBeUndefined();
  });

  it('最近那道是則數、組成超過總數、沒有會觸發的門檻：沒有這一格', () => {
    expect(free(6, [{ type: 'messages', value: 4 }])).toBeUndefined();
    expect(free(4, [{ type: 'tokens', value: 10 }])).toBeUndefined();
    const dormant = measure(6, 3, [{ type: 'messages', value: 4 }], false);
    expect(contextMeterView({ measure: { ...dormant, breakdown } })?.free).toBeUndefined();
  });
});

describe('compact', () => {
  it.each([
    [950, '950'],
    [1000, '1k'],
    [8123, '8.1k'],
    [9960, '10k'],
    [42123, '42k'],
    [100000, '100k'],
    [999499, '999k'],
    [999999, '1M'],
    [1000000, '1M'],
    [1500000, '1.5M'],
    [25000000, '25M'],
  ])('%d → %s', (count, text) => {
    expect(compact(count)).toBe(text);
  });
});
