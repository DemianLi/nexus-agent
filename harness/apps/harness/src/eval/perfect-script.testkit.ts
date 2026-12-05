import type { ScriptedTurn } from '../scripted-model.js';
import { BENCHMARK_FILE } from './dataset.js';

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
