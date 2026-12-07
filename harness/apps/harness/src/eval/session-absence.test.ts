/**
 * eval 的會話日誌只在行程內、**不落盤**，而那是一個決定——這個檔是那個決定的絆索。
 *
 * 三個入口對「會話日誌要不要落盤」給了三個不同的答案：CLI 選擇性落盤、`serve` 選擇性落盤、
 * eval 有日誌（`assembly.ts` 組完接上 `built.sessions`，模型歷史從它推）但**不落盤**。前兩個看得見
 * （旗標、披露行、`session-log-durability.test.ts` 與 `serve-session-log.test.ts`），第三個看不見——
 * **沒接落盤的檔案跟忘了接落盤的檔案長得一模一樣**。
 *
 * 所以斷言掛在 eval 這條路的兩個檔（組裝的 `assembly.ts`、跑者的 `runner.ts`）的 import 上：有人替 eval 接上
 * 落盤的那一刻，這條會紅，而紅的內容是一個問題（「那落盤呢」）不是一句禁令。落盤要兩樣東西，缺一樣接不起來：
 * 寫檔的接線 `attachSessionPersistence`，與一份盤上的 store（`jsonl-session-store.ts` 的建立或開啟）。
 * 只盯落盤，不盯 `SessionRegistry`／`attachSessions`：行程內的註冊表是 eval 現在就有的。
 *
 * **為什麼只看 import**：兩個檔的檔頭要講得出它不接的是什麼，掃全檔的話那段說明自己就會踩到自己。
 * import 照整個敘述算（prettier 會把長的 import 拆成多行，名字落在不以 `import` 開頭的那幾行），
 * 動態的 `import('…')` 也算。看不到的：經由別的模組轉手接上的落盤。
 *
 * **為什麼不是掃空也會綠**：先斷言每個檔讀得到、而且真的掃到了 import
 * （路徑打錯或檔案搬走時，掃描型的 gate 會永遠綠——那一條就是擋這個的）。
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** 出現在 import 裡就代表 eval 接了落盤：寫檔的接線、盤上 store 的建立與開啟、store 的模組本身。 */
const FORBIDDEN = [
  'attachSessionPersistence',
  'createJsonlSessionStore',
  'openJsonlSessionStore',
  'jsonl-session-store',
] as const;

/** eval 這條路的檔，各帶一個一定在它 import 裡的名字（掃到的不是空的）。 */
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
