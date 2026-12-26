/**
 * `cli-composition.integration.test.ts` 的子行程：記下載過的模組，照 CLI 組合模式的走法跑一輪（`--composition`，起真的組合行程、
 * 讀出貨清單、把每一列 `v2` 掛上、組一個 agent、跑完一輪），最後把記錄寫到 stdout。
 *
 * argv[2] 是 `cordis` 時另外載入 Cordis 根：給測試證明記錄器抓得到。
 */

import { registerHooks } from 'node:module';
import { PassThrough } from 'node:stream';

const loaded: string[] = [];
registerHooks({
  resolve(specifier, context, nextResolve) {
    const resolved = nextResolve(specifier, context);
    loaded.push(`${specifier} -> ${resolved.url}`);
    return resolved;
  },
});

const { runCli } = await import('./cli.js');
const lines: string[] = [];
await runCli({
  argv: ['--composition', '說點什麼'],
  input: new PassThrough(),
  output: new PassThrough(),
  printer: { log: (line) => void lines.push(line), error: (line) => void lines.push(line) },
});

if (process.argv[2] === 'cordis') await import('./cordis-root.js');

process.stdout.write(`${JSON.stringify({ loaded, lines })}\n`, () => process.exit(0));
