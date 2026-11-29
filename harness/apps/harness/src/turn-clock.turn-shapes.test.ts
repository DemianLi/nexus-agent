/**
 * 時鐘到點時「這一輪還沒落定的工具」對輪形狀夾具表的行為（#3366）：每個形狀裡每一輪起頭後開一顆工具呼叫 `a<n>`，
 * 整段之後再開一顆 `tail`、並落定 `a2`。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { ExtraEvent, TurnShape } from '@nexus/core/src/turn-shapes.fixture.js';
import { describe, expect, it } from 'vitest';

import { unsettledToolNames } from './turn-clock.js';

const open = (id: string): ExtraEvent => ({
  type: 'tool/call',
  data: { callId: id, name: id, arguments: '{}' },
});

const EXTRA_SHAPES: readonly TurnShape[] = [
  {
    name: 'two-turns-then-seed',
    note: '第二輪起頭之後 session/end-seed、再沒有 turn/start 就有呼叫：往回走只到第二輪的起頭',
    events: [
      { type: 'turn/start', kind: 'message' },
      { type: 'turn/end' },
      { type: 'turn/start', kind: 'message' },
      { type: 'session/end-seed' },
    ],
  },
  {
    name: 'seed-then-no-start',
    note: '輪收了、session/end-seed 之後沒有 turn/start 就有呼叫',
    events: [
      { type: 'turn/start', kind: 'message' },
      { type: 'turn/end' },
      { type: 'session/end-seed' },
    ],
  },
];

const ALL_SHAPES: readonly TurnShape[] = [...TURN_SHAPES, ...EXTRA_SHAPES];

function observe(name: string): string[] {
  const shape = ALL_SHAPES.find((candidate) => candidate.name === name)!;
  const events = shapeEvents(shape, {
    afterTurnStart: (starts) => [open(`a${starts}`)],
    tail: () => [open('tail'), { type: 'tool/result', data: { callId: 'a2', isError: false } }],
  });
  return unsettledToolNames(events);
}

const EXPECTED: Record<string, string[]> = {
  completed: ['a1', 'tail'],
  aborted: ['a1', 'tail'],
  failed: ['a1', 'tail'],
  'parked-then-resume': ['tail'],
  'crash-repaired-before-seed': ['a1', 'tail'],
  'legacy-open-seed-then-repair': ['a1', 'tail'],
  'open-seed-new-turn': ['tail'],
  'unclosed-then-start': ['tail'],
  'no-turns': ['tail'],
  'fork-inherited-prefix': ['tail'],
  'seed-then-no-start': ['a1', 'tail'],
  'two-turns-then-seed': ['tail'],
};

describe('時鐘到點的未落定工具：輪形狀夾具表', () => {
  for (const shape of ALL_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape.name)).toEqual(EXPECTED[shape.name]);
    });
  }
});
