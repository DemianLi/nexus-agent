/**
 * 一般中文敘述不該變成 markdown 標記（#3552）：同一段字有兩種讀法時照原文顯示。
 * 串流中（{@link parseGfm}）與講完（{@link parseGfmWithMath}）兩套解析各跑一次。
 */

import type { Nodes } from 'mdast';
import type {} from 'mdast-util-math';
import { describe, expect, it } from 'vitest';

import { parseGfm, parseGfmWithMath } from './parse';

function nodeTypes(node: Nodes): string[] {
  return [node.type, ...('children' in node ? node.children.flatMap(nodeTypes) : [])];
}

const arms = [
  ['串流中', parseGfm],
  ['講完', parseGfmWithMath],
] as const;

describe.each(arms)('%s那套解析：一般敘述照原文', (_name, parse) => {
  const types = (text: string): string[] => nodeTypes(parse(text));

  it.each([
    '- 監視器：走道(1~3)、儲藏室(2)、電梯（C01~C14）',
    '實驗室(1~5)、編號 A01~A10',
    '~單一組波浪號~',
  ])('單一個 ~ 不是刪除線：%s', (text) => {
    expect(types(text)).not.toContain('delete');
  });

  it.each([
    '價格從 $5 到 $10 不等',
    '預算 $100、$200 兩案',
    '「$5」與「$10」',
    '- 第一案 $1,200，第二案 $3,400',
  ])('金額的 $ 不是公式：%s', (text) => {
    expect(types(text)).not.toContain('inlineMath');
    expect(types(text)).not.toContain('math');
  });

  it('識別字裡的 _ 不是斜體或粗體', () => {
    expect(types('請改 snake_case_name 與 a__b__c')).not.toContain('emphasis');
    expect(types('請改 snake_case_name 與 a__b__c')).not.toContain('strong');
  });

  it('沒有定義的 [^1] 不是腳註', () => {
    expect(types('見附註[^1]。')).not.toContain('footnoteReference');
  });

  it('成對的 ~~ 照舊是刪除線', () => {
    expect(types('這段 ~~刪掉~~ 了')).toContain('delete');
  });

  // 已知行為：CommonMark 的標準讀法，刻意不改（#3552）。
  it('2*3*4 照 CommonMark 解析成斜體', () => {
    expect(types('2*3*4')).toContain('emphasis');
  });
});

describe('講完那套解析：公式照舊', () => {
  const types = (text: string): string[] => nodeTypes(parseGfmWithMath(text));

  it.each(['$x$', '面積是 $x^2$。', '價格 $5，公式 $x^2$', '$a_1$ 到 $a_n$', '$\\frac{1}{2}$'])(
    '行內公式：%s',
    (text) => {
      expect(types(text)).toContain('inlineMath');
    },
  );

  it.each(['$$5x$$', '前面 $$5x$$ 後面', '$$\n5x\n$$'])('$$ 公式裡開頭是數字照舊：%s', (text) => {
    expect(types(text).some((type) => type === 'math' || type === 'inlineMath')).toBe(true);
  });

  it('串流那套沒有 TeX', () => {
    expect(nodeTypes(parseGfm('面積是 $x^2$。'))).not.toContain('inlineMath');
  });
});
