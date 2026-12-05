/** `compare.test.ts` 與 `result-file.test.ts` 共用的 `write-then-read` 標準解腳本。 */

import type { ScriptedTurn } from '../scripted-model.js';
import { BENCHMARK_FILE } from './dataset.js';

/** 照著做的腳本：叫對工具、參數對、有回報 usage。 */
export const PERFECT: readonly ScriptedTurn[] = [
  {
    content: '先寫。',
    toolCalls: [{ name: 'write_file', args: { file_path: BENCHMARK_FILE, content: '第二次' } }],
    usage: { inputTokens: 100, outputTokens: 10 },
  },
  {
    content: '再讀回來。',
    toolCalls: [{ name: 'read_file', args: { file_path: BENCHMARK_FILE } }],
    usage: { inputTokens: 120, outputTokens: 6 },
  },
  { content: '裡面是「第二次」。', usage: { inputTokens: 140, outputTokens: 6 } },
];
