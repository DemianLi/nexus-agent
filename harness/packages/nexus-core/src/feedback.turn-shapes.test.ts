/**
 * 評分歸輪對輪形狀夾具表的行為（#3365）：每個形狀裡每一輪起頭後放一則回覆 `m<n>`，整段之後再放一則 `tail`，
 * 最後對每一則評一次，看它歸到哪一輪（起頭那顆 `turn/start` 的 `seq`）。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { AIMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';

import { currentMessageFeedback } from './feedback.js';
import { toLoggedMessage } from './logged-message.js';
import { shapeEvents, TURN_SHAPES } from './turn-shapes.fixture.js';
import type { ExtraEvent } from './turn-shapes.fixture.js';

const reply = (id: string): ExtraEvent => ({
  type: 'assistant/message',
  data: { message: toLoggedMessage(new AIMessage({ content: '好', id })) },
});

const put = (messageId: string): ExtraEvent => ({
  type: 'feedback/message-put',
  data: {
    item: { messageId, rating: 'negative', version: `v-${messageId}`, createdAt: 1, updatedAt: 1 },
  },
});

function observe(name: string): Record<string, number> {
  const shape = TURN_SHAPES.find((candidate) => candidate.name === name)!;
  const events = shapeEvents(shape, {
    afterTurnStart: (starts) => [reply(`m${starts}`)],
    tail: (starts) => [
      reply('tail'),
      ...Array.from({ length: starts }, (_, index) => put(`m${index + 1}`)),
      put('tail'),
    ],
  });
  return Object.fromEntries(
    currentMessageFeedback(events).map(({ item, turn }) => [
      'messageId' in item ? item.messageId : '?',
      turn,
    ]),
  );
}

const EXPECTED: Record<string, Record<string, number>> = {
  completed: {
    m1: 0,
    tail: 0,
  },
  aborted: {
    m1: 0,
    tail: 0,
  },
  failed: {
    m1: 0,
    tail: 0,
  },
  'parked-then-resume': {
    m1: 0,
    m2: 0,
    tail: 0,
  },
  'crash-repaired-before-seed': {
    m1: 0,
    tail: 0,
  },
  'legacy-open-seed-then-repair': {
    m1: 0,
    tail: 0,
  },
  'open-seed-new-turn': {
    m1: 0,
    m2: 4,
    tail: 4,
  },
  'unclosed-then-start': {
    m1: 0,
    m2: 2,
    tail: 2,
  },
  'no-turns': {},
  'fork-inherited-prefix': {
    m1: 0,
    m2: 0,
    tail: 0,
  },
};

describe('currentMessageFeedback 對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape.name)).toEqual(EXPECTED[shape.name]);
    });
  }
});

describe('currentMessageFeedback 跨過 end-seed（#3344 沒有說明的差異第 7 條）', () => {
  it('停在核准點、重啟之後 resume：重啟後的回覆仍屬於重啟前那一輪', () => {
    const events = shapeEvents(
      {
        name: 'parked-across-restart',
        note: '',
        events: [
          { type: 'turn/start', kind: 'message' },
          { type: 'interrupt/raised' },
          { type: 'turn/end' },
          { type: 'session/end-seed' },
          { type: 'turn/start', kind: 'resume' },
        ],
      },
      {
        afterTurnStart: (starts) => [reply(`m${starts}`)],
        tail: () => [put('m1'), put('m2')],
      },
    );
    expect(
      Object.fromEntries(
        currentMessageFeedback(events).map(({ item, turn }) => [
          'messageId' in item ? item.messageId : '?',
          turn,
        ]),
      ),
    ).toEqual({ m1: 0, m2: 0 });
  });
});
