/**
 * 起草歸輪對輪形狀夾具表的行為（#3366）：每個形狀裡每一輪起頭後放一顆工具呼叫 `t<n>`，整段之後再放一顆 `tail` 呼叫與一顆
 * `turn/failed`，看每一輪收到哪些呼叫與失敗。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { SESSION_LOG_FORMAT_VERSION } from '@nexus/core';
import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { ExtraEvent } from '@nexus/core/src/turn-shapes.fixture.js';
import { describe, expect, it } from 'vitest';

import { draftSessionLog } from './session-draft.js';

const toolCall = (id: string): ExtraEvent => ({
  type: 'tool/call',
  data: { callId: id, name: id, arguments: '{}' },
});

interface Observed {
  readonly seq: number;
  readonly ordinal: number;
  readonly calls: readonly string[];
  readonly failures: readonly string[];
  readonly signals: readonly string[];
}

function observe(name: string): Observed[] {
  const shape = TURN_SHAPES.find((candidate) => candidate.name === name)!;
  const events = shapeEvents(shape, {
    afterTurnStart: (starts) => [toolCall(`t${starts}`)],
    tail: () => [toolCall('tail'), { type: 'turn/failed', data: { message: '尾' } }],
  });
  const drafts = draftSessionLog({
    file: '/logs/s.jsonl',
    header: { id: 's', version: SESSION_LOG_FORMAT_VERSION },
    events,
  });
  return drafts.turns.map((turn) => ({
    seq: turn.seq,
    ordinal: turn.ordinal,
    calls: turn.toolCalls.map((call) => call.name),
    failures: turn.failures,
    signals: turn.signals,
  }));
}

const EXPECTED: Record<string, Observed[]> = {
  completed: [{ seq: 0, ordinal: 1, calls: ['t1', 'tail'], failures: ['尾'], signals: ['failed'] }],
  aborted: [
    { seq: 0, ordinal: 1, calls: ['t1', 'tail'], failures: ['尾'], signals: ['aborted', 'failed'] },
  ],
  failed: [
    { seq: 0, ordinal: 1, calls: ['t1', 'tail'], failures: ['壞了', '尾'], signals: ['failed'] },
  ],
  'parked-then-resume': [
    { seq: 0, ordinal: 1, calls: ['t1', 't2', 'tail'], failures: ['尾'], signals: ['failed'] },
  ],
  'crash-repaired-before-seed': [{ seq: 0, ordinal: 1, calls: ['t1'], failures: [], signals: [] }],
  'legacy-open-seed-then-repair': [
    { seq: 0, ordinal: 1, calls: ['t1'], failures: [], signals: [] },
  ],
  'open-seed-new-turn': [
    { seq: 0, ordinal: 1, calls: ['t1'], failures: [], signals: [] },
    { seq: 4, ordinal: 2, calls: ['t2', 'tail'], failures: ['尾'], signals: ['failed'] },
  ],
  'unclosed-then-start': [
    { seq: 0, ordinal: 1, calls: ['t1'], failures: [], signals: [] },
    { seq: 2, ordinal: 2, calls: ['t2', 'tail'], failures: ['尾'], signals: ['failed'] },
  ],
  'no-turns': [],
  'fork-inherited-prefix': [],
};

describe('起草歸輪：輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape.name)).toEqual(EXPECTED[shape.name]);
    });
  }
});
