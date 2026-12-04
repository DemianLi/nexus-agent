import type { AiEntry } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { reasoningSeconds } from '@/shared/blocks/reasoning-view';

const thought = (over: Partial<AiEntry> = {}): AiEntry => ({
  kind: 'ai',
  id: 'r1',
  text: '',
  reasoning: '看一下',
  streaming: false,
  attribution: { kind: 'root' },
  startedAt: 10_000,
  settledAt: 14_400,
  ...over,
});

describe('reasoningSeconds', () => {
  it('只想沒說話的那一步：起訖相減、四捨五入', () => {
    expect(reasoningSeconds(thought())).toBe(4);
    expect(reasoningSeconds(thought({ text: '\n\n' }))).toBe(4);
  });

  it('不到一秒寫 1', () => {
    expect(reasoningSeconds(thought({ settledAt: 10_200 }))).toBe(1);
  });

  it.each([
    ['有正文（時長含寫答案的時間）', { text: '答案' }],
    ['還在串流', { streaming: true }],
    ['起訖相同（舊日誌）', { settledAt: 10_000 }],
  ] as const)('算不出思考時間就不給：%s', (_, over) => {
    expect(reasoningSeconds(thought(over))).toBeUndefined();
  });

  it('缺起點或終點不給', () => {
    const { startedAt: _started, ...noStart } = thought();
    const { settledAt: _settled, ...noEnd } = thought();
    expect(reasoningSeconds(noStart)).toBeUndefined();
    expect(reasoningSeconds(noEnd)).toBeUndefined();
  });
});
