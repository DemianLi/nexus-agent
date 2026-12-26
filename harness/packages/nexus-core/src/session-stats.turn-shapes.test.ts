/**
 * 會話統計對輪形狀夾具表的行為：每個形狀裡每一輪起頭後記一顆 `model/start` 與 `tool/call c<n>`，整段之後補每一顆
 * `tool/result` 與一顆 `model/end`。逐顆事件記下「輪數、已算進輪、開著的模型呼叫、還沒落定的工具呼叫」。期望值是搬進 fold
 * 之前的行為，逐筆寫死的字面值。
 */

import { describe, expect, it } from 'vitest';

import { sessionStatsUnit } from './session-stats.js';
import { shapeEvents, TURN_SHAPES } from './turn-shapes.fixture.js';

function observe(name: string): string[] {
  const shape = TURN_SHAPES.find((candidate) => candidate.name === name)!;
  const events = shapeEvents(shape, {
    afterTurnStart: (starts) => [
      { type: 'model/start', data: {} },
      { type: 'tool/call', data: { callId: `c${starts}`, name: 'ls', arguments: '{}' } },
    ],
    tail: (starts) => [
      ...Array.from({ length: starts }, (_, index) => ({
        type: 'tool/result',
        data: { callId: `c${index + 1}`, isError: false },
      })),
      { type: 'model/end', data: {} },
    ],
  });
  let state = sessionStatsUnit.init();
  return events.map((event) => {
    state = sessionStatsUnit.apply(state, event);
    const pending = Object.keys(state.pendingCalls).join(',');
    return `${event.type}: turns=${state.turns} steps=${state.steps} toolMs=${state.toolMs} counted=${state.turnCounted} open=${state.openModelCall?.startedAt ?? null} pending=[${pending}]`;
  });
}

const EXPECTED: Record<string, string[]> = {
  completed: [
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[c1]',
    'turn/end: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'tool/result: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'model/end: turns=1 steps=1 toolMs=0 counted=true open=null pending=[]',
  ],
  aborted: [
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[c1]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=30 pending=[c1]',
    'turn/end: turns=0 steps=0 toolMs=0 counted=false open=30 pending=[]',
    'tool/result: turns=0 steps=0 toolMs=0 counted=false open=30 pending=[]',
    'model/end: turns=1 steps=1 toolMs=0 counted=true open=null pending=[]',
  ],
  failed: [
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[c1]',
    'turn/failed: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'tool/result: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'model/end: turns=1 steps=1 toolMs=0 counted=true open=null pending=[]',
  ],
  'parked-then-resume': [
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[c1]',
    'interrupt/raised: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[c1]',
    'turn/end: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=60 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=60 pending=[c2]',
    'tool/result: turns=0 steps=0 toolMs=0 counted=false open=60 pending=[c2]',
    'tool/result: turns=0 steps=0 toolMs=20 counted=false open=60 pending=[]',
    'model/end: turns=1 steps=1 toolMs=20 counted=true open=null pending=[]',
  ],
  'crash-repaired-before-seed': [
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[c1]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=30 pending=[c1]',
    'turn/end: turns=0 steps=0 toolMs=0 counted=false open=30 pending=[]',
    'session/end-seed: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'tool/result: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/end: turns=1 steps=1 toolMs=0 counted=true open=null pending=[]',
  ],
  'legacy-open-seed-then-repair': [
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[c1]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=30 pending=[c1]',
    'session/end-seed: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'turn/end: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'tool/result: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/end: turns=1 steps=1 toolMs=0 counted=true open=null pending=[]',
  ],
  'open-seed-new-turn': [
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[c1]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=30 pending=[c1]',
    'session/end-seed: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=60 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=60 pending=[c2]',
    'tool/result: turns=0 steps=0 toolMs=0 counted=false open=60 pending=[c2]',
    'tool/result: turns=0 steps=0 toolMs=20 counted=false open=60 pending=[]',
    'model/end: turns=1 steps=1 toolMs=20 counted=true open=null pending=[]',
  ],
  'unclosed-then-start': [
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[c1]',
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[c1]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=40 pending=[c1]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=40 pending=[c1,c2]',
    'tool/result: turns=0 steps=0 toolMs=40 counted=false open=40 pending=[c2]',
    'tool/result: turns=0 steps=0 toolMs=60 counted=false open=40 pending=[]',
    'model/end: turns=1 steps=1 toolMs=60 counted=true open=null pending=[]',
  ],
  'no-turns': [
    'todo/write: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'model/end: turns=1 steps=1 toolMs=0 counted=true open=null pending=[]',
  ],
  'fork-inherited-prefix': [
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[c1]',
    'turn/end: turns=0 steps=0 toolMs=0 counted=false open=10 pending=[]',
    'session/end-seed: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'turn/start: turns=0 steps=0 toolMs=0 counted=false open=null pending=[]',
    'model/start: turns=0 steps=0 toolMs=0 counted=false open=60 pending=[]',
    'tool/call: turns=0 steps=0 toolMs=0 counted=false open=60 pending=[c2]',
    'tool/result: turns=0 steps=0 toolMs=0 counted=false open=60 pending=[c2]',
    'tool/result: turns=0 steps=0 toolMs=20 counted=false open=60 pending=[]',
    'model/end: turns=1 steps=1 toolMs=20 counted=true open=null pending=[]',
  ],
};

describe('sessionStatsUnit 對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape.name)).toEqual(EXPECTED[shape.name]);
    });
  }
});
