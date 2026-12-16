import type { AiEntry } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { reasoningMs } from '@/shared/blocks/reasoning-view';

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

describe('reasoningMs', () => {
  it('只想沒說話的那一步：起訖相減（毫秒）', () => {
    expect(reasoningMs(thought())).toBe(4400);
    expect(reasoningMs(thought({ text: '\n\n' }))).toBe(4400);
  });

  it('不到一秒照實給毫秒（#3926）', () => {
    expect(reasoningMs(thought({ settledAt: 10_200 }))).toBe(200);
  });

  it.each([
    ['有正文（時長含寫答案的時間）', { text: '答案' }],
    ['還在串流', { streaming: true }],
    ['起訖相同（舊日誌）', { settledAt: 10_000 }],
  ] as const)('算不出思考時間就不給：%s', (_, over) => {
    expect(reasoningMs(thought(over))).toBeUndefined();
  });

  it('缺起點或終點不給', () => {
    const { startedAt: _started, ...noStart } = thought();
    const { settledAt: _settled, ...noEnd } = thought();
    expect(reasoningMs(noStart)).toBeUndefined();
    expect(reasoningMs(noEnd)).toBeUndefined();
  });
});
