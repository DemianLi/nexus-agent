import { describe, expect, it } from 'vitest';

import { checkContextTools } from './context-tools-check.js';
import { INTERACTION_TOOLS, withheldTools, WRITE_TOOLS } from './context-tools.js';

const human = (content: string) => ({ type: 'human', content });
const calledMessage = (name: string) => ({ type: 'ai', content: '', tool_calls: [{ name }] });

describe('--context-tools 實驗 (b)', () => {
  it('25 題：判分器期望的工具第一次請求都有送；唯讀題的寫組沒送', async () => {
    const rows = await checkContextTools();
    expect(rows).toHaveLength(25);
    expect(rows.filter((row) => row.missing.length > 0)).toEqual([]);
    const ls = rows.find((row) => row.caseId === 'cap-ls')!;
    expect(ls.offered).toContain('read_file');
    expect(ls.offered.filter((name) => WRITE_TOOLS.includes(name))).toEqual([]);
  }, 60_000);

  it('呼叫過的工具之後保留；呼叫過任一寫工具整組寫組都送', () => {
    const asked = human('看一下 /a.md。');
    const injected = {
      ...human('改寫刪'),
      additional_kwargs: { nexus_source: { kind: 'plugin' } },
    };
    expect([...withheldTools([asked, injected])]).toEqual([...WRITE_TOOLS, ...INTERACTION_TOOLS]);
    expect([...withheldTools([asked])]).toEqual([...WRITE_TOOLS, ...INTERACTION_TOOLS]);
    expect([...withheldTools([asked, calledMessage('edit_file')])]).toEqual([...INTERACTION_TOOLS]);
    expect(withheldTools([asked, calledMessage('todo_write')]).has('todo_write')).toBe(false);
  });
});
