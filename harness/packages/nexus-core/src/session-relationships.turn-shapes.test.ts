/**
 * 關係檢查器與補結對輪形狀夾具表的行為（#3368）：每個形狀裡每一輪起頭後記一顆請求快照、一顆 `model/start` 與 `tool/call c<n>`，
 * 整段之後補每一顆 `tool/result`、一顆 `approval/asked`、一顆 `interrupt/raised`。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { describe, expect, it } from 'vitest';

import { interruptedTurnClosers } from './interrupted-turn.js';
import { createSessionRelationshipChecker } from './session-relationships.js';
import { shapeEvents, TURN_SHAPES } from './turn-shapes.fixture.js';

function decorated(name: string) {
  const shape = TURN_SHAPES.find((candidate) => candidate.name === name)!;
  return shapeEvents(shape, {
    afterTurnStart: (starts) => [
      { type: 'request/system', data: {} },
      { type: 'model/start', data: {} },
      { type: 'tool/call', data: { callId: `c${starts}`, name: 'ls', arguments: '{}' } },
    ],
    tail: (starts) => [
      ...Array.from({ length: starts }, (_, index) => ({
        type: 'tool/result',
        data: { callId: `c${index + 1}`, isError: false },
      })),
      { type: 'approval/asked', data: {} },
      { type: 'interrupt/raised', data: { interruptId: 'i-2' } },
    ],
  });
}

function violations(name: string): string[] {
  const checker = createSessionRelationshipChecker();
  return decorated(name).map((event) => {
    const rules = checker.accept(event).map((violation) => violation.rule);
    return `${event.type}: [${rules.join(',')}]`;
  });
}

function closers(name: string): string {
  return interruptedTurnClosers(decorated(name))
    .map((event) => event.type)
    .join(',');
}

const EXPECTED_VIOLATIONS: Record<string, string[]> = {
  completed: [
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'turn/end: []',
    'tool/result: []',
    'approval/asked: [approval-outside-turn]',
    'interrupt/raised: [interrupt-outside-turn]',
  ],
  aborted: [
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'model/start: []',
    'turn/end: []',
    'tool/result: []',
    'approval/asked: [approval-outside-turn]',
    'interrupt/raised: [interrupt-outside-turn]',
  ],
  failed: [
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'turn/failed: []',
    'tool/result: []',
    'approval/asked: [approval-outside-turn]',
    'interrupt/raised: [interrupt-outside-turn]',
  ],
  'parked-then-resume': [
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'interrupt/raised: []',
    'turn/end: []',
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'tool/result: []',
    'tool/result: []',
    'approval/asked: []',
    'interrupt/raised: []',
  ],
  'crash-repaired-before-seed': [
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'model/start: []',
    'turn/end: []',
    'session/end-seed: []',
    'tool/result: [tool-result-without-call]',
    'approval/asked: [approval-outside-turn]',
    'interrupt/raised: [interrupt-outside-turn]',
  ],
  'legacy-open-seed-then-repair': [
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'model/start: []',
    'session/end-seed: []',
    'turn/end: []',
    'tool/result: []',
    'approval/asked: [approval-outside-turn]',
    'interrupt/raised: [interrupt-outside-turn]',
  ],
  'open-seed-new-turn': [
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'model/start: []',
    'session/end-seed: []',
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'tool/result: [tool-result-without-call]',
    'tool/result: []',
    'approval/asked: []',
    'interrupt/raised: []',
  ],
  'unclosed-then-start': [
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'turn/start: [turn-overlap]',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'tool/result: []',
    'tool/result: []',
    'approval/asked: []',
    'interrupt/raised: []',
  ],
  'no-turns': [
    'todo/write: []',
    'model/start: []',
    'approval/asked: []',
    'interrupt/raised: [interrupt-outside-turn]',
  ],
  'fork-inherited-prefix': [
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'turn/end: []',
    'session/end-seed: []',
    'turn/start: []',
    'request/system: []',
    'model/start: []',
    'tool/call: []',
    'tool/result: [tool-result-without-call]',
    'tool/result: []',
    'approval/asked: []',
    'interrupt/raised: []',
  ],
};
const EXPECTED_CLOSERS: Record<string, string> = {
  completed: '',
  aborted: '',
  failed: '',
  'parked-then-resume': 'model/end,turn/end',
  'crash-repaired-before-seed': '',
  'legacy-open-seed-then-repair': '',
  'open-seed-new-turn': 'model/end,turn/end',
  'unclosed-then-start': 'model/end,turn/end',
  'no-turns': '',
  'fork-inherited-prefix': 'model/end,turn/end',
};

describe('輪形狀夾具表', () => {
  it.each(TURN_SHAPES.map((shape) => shape.name))('關係檢查器 %s', (name) => {
    expect(violations(name)).toEqual(EXPECTED_VIOLATIONS[name]);
  });

  it.each(TURN_SHAPES.map((shape) => shape.name))('補結 %s', (name) => {
    expect(closers(name)).toBe(EXPECTED_CLOSERS[name]);
  });

  it('夾具表每一個形狀都有期望值', () => {
    const names = TURN_SHAPES.map((shape) => shape.name).sort();
    expect(Object.keys(EXPECTED_VIOLATIONS).sort()).toEqual(names);
    expect(Object.keys(EXPECTED_CLOSERS).sort()).toEqual(names);
  });
});
