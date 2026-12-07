/**
 * eval 的會話日誌只在行程內、不落盤（理由在 `runner.ts` 檔頭）。這支絆索盯 `assembly.ts` 與 `runner.ts` 的 import，
 * 出現落盤的接線（`attachSessionPersistence`）或盤上的 store（`jsonl-session-store.ts`）就紅。
 *
 * **為什麼只看 import**：兩個檔的檔頭要講得出它不接的是什麼，掃全檔的話那段說明自己就會踩到自己。
 * import 照整個敘述算（prettier 會把長的 import 拆成多行，名字落在不以 `import` 開頭的那幾行），
 * 動態的 `import('…')` 也算。看不到的：經由別的模組轉手接上的落盤。
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const FORBIDDEN = [
  'attachSessionPersistence',
  'createJsonlSessionStore',
  'openJsonlSessionStore',
  'jsonl-session-store',
] as const;

const FILES = [
  ['assembly.ts', 'createCordisRoot'],
  ['runner.ts', 'openBenchmarkAgent'],
] as const;

const STATIC_IMPORT = /^import\b[^;]*?;/gms;
const DYNAMIC_IMPORT = /\bimport\(\s*['"`][^'"`]+['"`]\s*\)/g;

async function importsOf(file: string): Promise<readonly string[]> {
  const source = await readFile(fileURLToPath(new URL(`./${file}`, import.meta.url)), 'utf8');
  return [...source.matchAll(STATIC_IMPORT), ...source.matchAll(DYNAMIC_IMPORT)].map(
    ([statement]) => statement,
  );
}

describe('eval 的會話日誌不落盤', () => {
  it.each(FILES)('%s 的 import 掃得到，而且不是空的', async (file, anchor) => {
    const imports = await importsOf(file);
    // 這一條在擋「gate 掃到空的所以永遠綠」：下面那條的價值全靠這裡成立。
    expect(imports.length).toBeGreaterThan(3);
    expect(imports.join('\n')).toContain(anchor);
  });

  it.each(FILES.flatMap(([file]) => FORBIDDEN.map((symbol) => [file, symbol] as const)))(
    '%s 沒有 import %s',
    async (file, symbol) => {
      const offending = (await importsOf(file)).filter((statement) => statement.includes(symbol));
      expect(
        offending,
        `eval 現在接了落盤（${file} 的 \`${symbol}\`）。那不是壞事，但它帶著一個沒答的問題：` +
          `這條路的日誌要不要落盤、落在哪、誰收？三個入口今天各有各的答案（#174），所以要嘛把` +
          `「為什麼現在要落盤」寫進 runner.ts 的檔頭，要嘛拿掉這條接線——然後改掉這條測試。`,
      ).toEqual([]);
    },
  );
});
