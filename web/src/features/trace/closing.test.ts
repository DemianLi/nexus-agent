import type { ConversationState, PendingInput } from '@nexus/wire';
import { emptyConversation } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { waitingOf } from '@/features/trace/closing';
import type { TurnHead } from '@/features/trace/model';

const head = { end: 'completed' } as TurnHead;

const state = (...kinds: PendingInput['kind'][]): ConversationState => ({
  ...emptyConversation(),
  pendings: kinds.map((kind) => ({ kind }) as PendingInput),
});

describe('waitingOf', () => {
  it('核准 ＞ 結果不明 ＞ 提問', () => {
    expect(waitingOf(state('question', 'unknown_outcome', 'approval'), head)).toBe('approval');
    expect(waitingOf(state('question', 'unknown_outcome'), head)).toBe('unknown-outcome');
    expect(waitingOf(state('question'), head)).toBe('question');
    expect(waitingOf(state(), head)).toBeUndefined();
  });
});
