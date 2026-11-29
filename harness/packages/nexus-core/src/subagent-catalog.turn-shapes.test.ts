/**
 * 子代理目錄對輪形狀夾具表的行為（#3365）：每個形狀裡每一輪起頭後記一顆 `tool/call c<n>` 與指它的 `subagent/catalog`，
 * 整段之後再記一顆指 `c1` 的 `late`。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { describe, expect, it } from 'vitest';

import { subagentLinks } from './subagent-catalog.js';
import { shapeEvents, TURN_SHAPES } from './turn-shapes.fixture.js';

function observe(name: string): Record<string, { turn: number | null; call: number | null }> {
  const shape = TURN_SHAPES.find((candidate) => candidate.name === name)!;
  const events = shapeEvents(shape, {
    afterTurnStart: (starts) => [
      { type: 'tool/call', data: { callId: `c${starts}`, name: 'task', arguments: '{}' } },
      {
        type: 'subagent/catalog',
        data: { childId: `child${starts}`, callId: `c${starts}`, mode: 'one-shot' },
      },
    ],
    tail: () => [
      { type: 'subagent/catalog', data: { childId: 'late', callId: 'c1', mode: 'continuable' } },
    ],
  });
  return Object.fromEntries(
    subagentLinks(events).map((link) => [
      link.childId,
      { turn: link.turnSeq ?? null, call: link.callSeq ?? null },
    ]),
  );
}

const EXPECTED: Record<string, Record<string, { turn: number | null; call: number | null }>> = {
  completed: {
    child1: {
      turn: 0,
      call: 1,
    },
    late: {
      turn: 0,
      call: 1,
    },
  },
  aborted: {
    child1: {
      turn: 0,
      call: 1,
    },
    late: {
      turn: 0,
      call: 1,
    },
  },
  failed: {
    child1: {
      turn: 0,
      call: 1,
    },
    late: {
      turn: 0,
      call: 1,
    },
  },
  'parked-then-resume': {
    child1: {
      turn: 0,
      call: 1,
    },
    child2: {
      turn: 0,
      call: 6,
    },
    late: {
      turn: 0,
      call: 1,
    },
  },
  'crash-repaired-before-seed': {
    child1: {
      turn: 0,
      call: 1,
    },
    late: {
      turn: 0,
      call: 1,
    },
  },
  'legacy-open-seed-then-repair': {
    child1: {
      turn: 0,
      call: 1,
    },
    late: {
      turn: 0,
      call: 1,
    },
  },
  'open-seed-new-turn': {
    child1: {
      turn: 0,
      call: 1,
    },
    child2: {
      turn: 5,
      call: 6,
    },
    late: {
      turn: 5,
      call: null,
    },
  },
  'unclosed-then-start': {
    child1: {
      turn: 0,
      call: 1,
    },
    child2: {
      turn: 3,
      call: 4,
    },
    late: {
      turn: 3,
      call: null,
    },
  },
  'no-turns': {
    late: {
      turn: null,
      call: null,
    },
  },
  'fork-inherited-prefix': {
    child1: {
      turn: 0,
      call: 1,
    },
    child2: {
      turn: 0,
      call: 6,
    },
    late: {
      turn: 0,
      call: 1,
    },
  },
};

describe('subagentLinks 對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape.name)).toEqual(EXPECTED[shape.name]);
    });
  }
});

describe('subagentLinks 跨過 end-seed（#3344 沒有說明的差異第 5 條）', () => {
  it('停在核准點、重啟之後 resume：重啟後派出的子代理仍記在重啟前那一輪', () => {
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
        afterTurnStart: (starts) => [
          { type: 'tool/call', data: { callId: `c${starts}`, name: 'task', arguments: '{}' } },
          {
            type: 'subagent/catalog',
            data: { childId: `child${starts}`, callId: `c${starts}`, mode: 'one-shot' },
          },
        ],
      },
    );
    expect(subagentLinks(events).map((link) => [link.childId, link.turnSeq, link.callSeq])).toEqual(
      [
        ['child1', 0, 1],
        ['child2', 0, 7],
      ],
    );
  });
});
