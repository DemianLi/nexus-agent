/**
 * 工具的一列一句（[#3020](https://github.com/DemianLi/nexus-agent/issues/3020)）：執行中「正在…」、做完「已…」、一段收起來的
 * 「…了 N …」。字在 `tools.ts` 那張表的 `phrase`；表上沒有的（MCP、頁面工具）退回「使用」加 `toolTitle`。
 * 時態就是狀態字（`docs/web-ui.md` §8），這幾列因此不另掛狀態 Badge。
 */

import { rowOf, titleOf, type ToolPhrase } from '@/features/tool/tools';

function phraseOf(name: string): ToolPhrase {
  const known = rowOf(name).phrase;
  if (known !== undefined) return known;
  const use = `使用${titleOf(name)}`;
  return {
    verb: use,
    bare: use,
    counted: (count) => `使用了${titleOf(name)}${count > 1 ? ` ${count} 次` : ''}`,
  };
}

/** 單一工具那一列。`summary` 是收合摘要挑出來的關鍵參數（`toolSummary`）；空字串或 `{}` 就只寫整句。 */
export function toolSentence(name: string, tense: 'running' | 'done', summary: string): string {
  const { verb, bare, ownSentence } = phraseOf(name);
  const body =
    summary === '' || summary === '{}'
      ? bare
      : ownSentence !== undefined && summary.startsWith(ownSentence)
        ? summary
        : `${verb} ${summary}`;
  return tense === 'running' ? `正在${body}…` : `已${body}`;
}

/** 一段收起來那一列：同一句的併起來數，照第一次出現的順序，例如「讀取了 7 個檔案、寫入了 1 個檔案」。 */
export function runSentence(names: readonly string[]): string {
  const groups = new Map<string, { phrase: ToolPhrase; count: number }>();
  for (const name of names) {
    const phrase = phraseOf(name);
    const key = phrase.counted(0);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { phrase, count: 1 });
    else group.count += 1;
  }
  return [...groups.values()].map(({ phrase, count }) => phrase.counted(count)).join('、');
}
