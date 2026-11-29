/**
 * 分叉切點對輪形狀夾具表的行為（#3365）：每個形狀裡每一輪起頭後放一則回覆 `m<n>`，整段之後再放一則 `tail`，
 * 各自換算切點。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { AIMessage } from '@langchain/core/messages';
import { describe, expect, it } from 'vitest';

import { forkBoundaryOf } from './fork-boundary.js';
import { toLoggedMessage } from './logged-message.js';
import { shapeEvents, TURN_SHAPES } from './turn-shapes.fixture.js';

const reply = (id: string) => ({ message: toLoggedMessage(new AIMessage({ content: '好', id })) });

function observe(name: string): Record<string, number | null> {
  const shape = TURN_SHAPES.find((candidate) => candidate.name === name)!;
  const events = shapeEvents(shape, {
    afterTurnStart: (starts) => [{ type: 'assistant/message', data: reply(`m${starts}`) }],
    tail: () => [{ type: 'assistant/message', data: reply('tail') }],
  });
  const ids = ['tail'];
  const starts = shape.events.filter((event) => event.type === 'turn/start').length;
  for (let n = 1; n <= starts; n += 1) ids.push(`m${n}`);
  return Object.fromEntries(ids.map((id) => [id, forkBoundaryOf(events, id) ?? null]));
}

const EXPECTED: Record<string, Record<string, number | null>> = {
  completed: {
    tail: null,
    m1: 2,
  },
  aborted: {
    tail: null,
    m1: 3,
  },
  failed: {
    tail: null,
    m1: null,
  },
  'parked-then-resume': {
    tail: null,
    m1: null,
    m2: null,
  },
  'crash-repaired-before-seed': {
    tail: null,
    m1: 3,
  },
  'legacy-open-seed-then-repair': {
    tail: null,
    m1: 4,
  },
  'open-seed-new-turn': {
    tail: null,
    m1: null,
    m2: null,
  },
  'unclosed-then-start': {
    tail: null,
    m1: null,
    m2: null,
  },
  'no-turns': {
    tail: null,
  },
  'fork-inherited-prefix': {
    tail: null,
    m1: null,
    m2: null,
  },
};

describe('forkBoundaryOf 對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape.name)).toEqual(EXPECTED[shape.name]);
    });
  }
});

describe('forkBoundaryOf 跨過 end-seed（#3344 沒有說明的差異第 3 條）', () => {
  const parked = (tail: readonly { type: string; data: unknown }[]) =>
    shapeEvents(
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
        afterTurnStart: (starts) =>
          starts === 1 ? [{ type: 'assistant/message', data: reply('m1') }] : [],
        tail: () => tail,
      },
    );

  it('重啟之後 resume 還沒收：那一輪沒收尾，分不出去', () => {
    expect(forkBoundaryOf(parked([]), 'm1')).toBeUndefined();
  });

  it('重啟之後 resume 收了：換算到 resume 那一段的 turn/end', () => {
    expect(forkBoundaryOf(parked([{ type: 'turn/end', data: {} }]), 'm1')).toBe(6);
  });
});
