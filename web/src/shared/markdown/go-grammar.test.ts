/**
 * Go 文法那條回溯爆炸的規則（#3552）：struct 裡一行帶大括號的註解，沒修的文法要比對幾秒到幾分鐘，行長上限與 shiki
 * 的每行時限都擋不住（時間花在單一次 regex 比對裡）。
 */

import { describe, expect, it } from 'vitest';

import { highlightToHtml, subscribeGrammarLoaded } from './highlight';

/** 沒修時約 2 秒的長度：再長一個字就是幾十秒，突變時測試要跑得完。 */
const SOURCE = 'type R struct {\n\t// docs: {id} explains the ordinary field\n\tID int\n}\n';

async function loadGo(): Promise<void> {
  const loaded = new Promise<void>((resolve) => {
    const unsubscribe = subscribeGrammarLoaded(() => {
      unsubscribe();
      resolve();
    });
  });
  if (highlightToHtml('package a', 'go') !== undefined) return;
  await loaded;
}

describe('Go 高亮', () => {
  it('struct 裡帶大括號的註解不會卡住畫面', async () => {
    await loadGo();
    const started = performance.now();
    const html = highlightToHtml(SOURCE, 'go');
    expect(performance.now() - started).toBeLessThan(700);
    expect(html).toContain('var(--shiki-token-comment)');
  }, 30_000);
});
