import type { ToolEntry } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { toolExecMs } from '@/features/tool/exec-time';

const tool = (over: Partial<ToolEntry> = {}): ToolEntry => ({
  kind: 'tool',
  id: 't1',
  callId: 'c1',
  name: 'read_file',
  input: '{}',
  status: 'done',
  attribution: { kind: 'root' },
  startedAt: 1000,
  settledAt: 1800,
  ...over,
});

describe('toolExecMs（#3926）', () => {
  it('沒經核准：開始到收尾', () => {
    expect(toolExecMs(tool())).toBe(800);
  });

  it('有核准：從核准通過算起，等人的那段不算', () => {
    expect(toolExecMs(tool({ approvedAt: 1500 }))).toBe(300);
  });

  it('缺收尾不給', () => {
    const { settledAt: _settled, ...running } = tool();
    expect(toolExecMs(running)).toBeUndefined();
  });

  it('缺開始也沒核准不給；起訖相同（沒帶時刻的 frame）不給', () => {
    const { startedAt: _started, ...noStart } = tool();
    expect(toolExecMs(noStart)).toBeUndefined();
    expect(toolExecMs(tool({ settledAt: 1000 }))).toBeUndefined();
  });
});
