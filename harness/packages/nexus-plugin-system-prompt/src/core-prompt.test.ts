import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CORE_PROMPT_TEMPLATE, renderCorePrompt } from './core-prompt.js';

const read = (name: string): string =>
  readFileSync(new URL(`../core/${name}`, import.meta.url), 'utf8').replace(/\n$/u, '');

function blocks(text: string): readonly (readonly [string, number])[] {
  return [...text.matchAll(/<([a-z_]+)>\n([\s\S]*?)\n<\/\1>/gu)].map((match) => [
    match[1]!,
    match[2]!.split('\n').filter((line) => line.startsWith('- ')).length,
  ]);
}

const placeholders = (text: string): readonly string[] =>
  [...text.matchAll(/\{\{[a-z_]+\}\}/gu)].map((match) => match[0]).sort();

describe('核心系統提示詞', () => {
  it('出貨常數跟 core.en.md 逐位元組相同', () => {
    expect(CORE_PROMPT_TEMPLATE).toBe(read('core.en.md'));
  });

  it('常駐的就是這六塊，依這個順序', () => {
    expect(blocks(CORE_PROMPT_TEMPLATE).map(([tag]) => tag)).toEqual([
      'role',
      'precedence',
      'priorities',
      'hard_limits',
      'autonomy',
      'output',
    ]);
  });

  it('中文對照的塊、條列數與佔位跟英文版對得上', () => {
    const chinese = read('core.zh.md');
    expect(blocks(chinese)).toEqual(blocks(CORE_PROMPT_TEMPLATE));
    expect(placeholders(chinese)).toEqual(placeholders(CORE_PROMPT_TEMPLATE));
  });

  it('回覆語言的規則寫在 hard_limits（#3515）；模型有沒有照做另外打真端點看', () => {
    const limits = /<hard_limits>\n([\s\S]*?)\n<\/hard_limits>/u.exec(CORE_PROMPT_TEMPLATE)?.[1];
    expect(limits).toContain('in Traditional Chinese (zh-TW)');
    expect(limits).toContain('even when the user writes in another language');
    expect(limits).toContain('Use English only when the user explicitly asks for it.');
    expect(limits).toContain('Never use a third language.');
  });

  it('代入兩個名字，{{model}} 留給每次模型呼叫', () => {
    const text = renderCorePrompt('Ada $&', 'Acme');
    expect(text).toContain('You are Ada $& of Acme, powered by the {{model}} model.');
    expect(placeholders(text)).toEqual(['{{model}}']);
  });
});
