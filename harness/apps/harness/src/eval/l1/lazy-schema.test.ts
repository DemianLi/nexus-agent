import { describe, expect, it } from 'vitest';

import { shippedServePlugins } from '../../fixtures.js';
import { ScriptedChatModel } from '../../scripted-model.js';
import { L1_CASES } from './cases.js';
import { CompositionProbe } from './composition.js';
import { createLazySchemaEntry, LOAD_TOOLS_NAME, loadedText } from './lazy-schema.js';
import { runBenchmarkCase } from '../runner.js';
import type { ModelCallRecord } from '../runner.js';
import { runL1Trial } from './run.js';

const editCase = L1_CASES.find((entry) => entry.id === 'cap-edit-exact')!;
const plugins = async () => [...(await shippedServePlugins()), createLazySchemaEntry()];

const turns = (loaded: readonly string[]) => [
  { content: '先載入。', toolCalls: [{ name: LOAD_TOOLS_NAME, args: { names: loaded } }] },
  { content: '讀。', toolCalls: [{ name: 'read_file', args: { file_path: '/notes.md' } }] },
  {
    content: '改。',
    toolCalls: [
      {
        name: 'edit_file',
        args: { file_path: '/notes.md', old_string: '第一版', new_string: '第二版' },
      },
    ],
  },
  { content: '好了。' },
];

describe('--lazy-schema 實驗 (a)', () => {
  it('第一輪每支工具只有名稱加一行、參數是空的；載入後那幾支換回完整定義', async () => {
    const calls: ModelCallRecord[] = [];
    const trialProbe = new CompositionProbe();
    await runBenchmarkCase(
      { id: editCase.id, prompt: editCase.prompt, expected: { toolCalls: [] } },
      {
        model: new ScriptedChatModel({ turns: turns(['read_file', 'edit_file']) }),
        plugins: await plugins(),
        calls,
        callbacks: [trialProbe],
        seedFiles: editCase.seedFiles,
      },
    );
    const hashes = (record: ModelCallRecord) => new Map(record.tools.map((t) => [t.name, t.hash]));
    const first = hashes(calls[0]!);
    const last = hashes(calls[calls.length - 1]!);
    expect(first.has(LOAD_TOOLS_NAME)).toBe(true);
    expect(last.get('edit_file')).not.toBe(first.get('edit_file'));
    expect(last.get('read_file')).not.toBe(first.get('read_file'));
    expect(last.get('ls')).toBe(first.get('ls'));
    expect(last.get(LOAD_TOOLS_NAME)).toBe(first.get(LOAD_TOOLS_NAME));
    expect(trialProbe.first!.toolsArrayBytes).toBeLessThan(8000);
    expect(JSON.stringify(trialProbe.first!.tools)).not.toContain('old_string');
  });

  it('載入後照常能判過；載入工具回的是完整定義（拿掉完整定義這條會紅）', async () => {
    const trial = await runL1Trial(editCase, {
      createModel: () => new ScriptedChatModel({ turns: turns(['read_file', 'edit_file']) }),
      plugins,
    });
    expect(trial.status).toBe('graded');
    expect(trial.pass).toBe(true);
    expect(trial.observation?.toolCalls.map((call) => call.name)).toEqual([
      LOAD_TOOLS_NAME,
      'read_file',
      'edit_file',
    ]);
  });

  it('load_tools 回完整定義：描述與參數都在，未知的名字另列；沒有完整定義就紅', () => {
    const full = [
      {
        name: 'edit_file',
        type: 'function',
        function: {
          name: 'edit_file',
          description: 'Performs exact string replacements.',
          parameters: { type: 'object', properties: { old_string: { type: 'string' } } },
        },
      },
    ];
    const loaded = new Set<string>();
    const text = loadedText(full, ['edit_file', 'nope'], loaded);
    expect(text).toContain('Performs exact string replacements.');
    expect(text).toContain('old_string');
    expect(text).toContain('Unknown tool names: nope');
    expect([...loaded]).toEqual(['edit_file']);
  });
});
