import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { TurnShape } from '@nexus/core/src/turn-shapes.fixture.js';
import { describe, expect, it } from 'vitest';

import { TurnEdges } from './turn-edges.js';

const EXTRA_SHAPES: readonly TurnShape[] = [
  {
    name: 'end-then-end',
    note: '收了之後又來一顆 turn/end',
    events: [{ type: 'turn/start', kind: 'message' }, { type: 'turn/end' }, { type: 'turn/end' }],
  },
  {
    name: 'end-then-failed',
    note: '收了之後又來一顆 turn/failed',
    events: [
      { type: 'turn/start', kind: 'message' },
      { type: 'turn/end' },
      { type: 'turn/failed' },
    ],
  },
  {
    name: 'closer-first',
    note: '訂閱時輪已經開著：第一顆看到的是收尾',
    events: [{ type: 'turn/end' }, { type: 'turn/start', kind: 'resume' }],
  },
];

const ALL_SHAPES: readonly TurnShape[] = [...TURN_SHAPES, ...EXTRA_SHAPES];

const EXPECTED: Record<string, string[]> = {
  completed: ['begin', 'end'],
  aborted: ['begin', '-', 'end'],
  failed: ['begin', 'failed'],
  'parked-then-resume': ['begin', '-', 'end', 'begin'],
  'crash-repaired-before-seed': ['begin', '-', 'end', '-'],
  'legacy-open-seed-then-repair': ['begin', '-', '-', 'end'],
  'open-seed-new-turn': ['begin', '-', '-', 'begin'],
  'unclosed-then-start': ['begin', 'begin'],
  'no-turns': ['-', '-'],
  'fork-inherited-prefix': ['begin', 'end', '-', 'begin'],
  'end-then-end': ['begin', 'end', 'end'],
  'end-then-failed': ['begin', 'end', 'failed'],
  'closer-first': ['end', 'begin'],
};

describe('一輪的邊：輪形狀夾具表', () => {
  for (const shape of ALL_SHAPES) {
    it(shape.name, () => {
      const edges = new TurnEdges();
      const seen = shapeEvents(shape).map((event) => {
        const edge = edges.push(event);
        return edge.begin ? 'begin' : (edge.closer ?? '-');
      });
      expect(seen).toEqual(EXPECTED[shape.name]);
    });
  }
});
