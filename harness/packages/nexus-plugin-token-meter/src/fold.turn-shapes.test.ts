/**
 * 用量投影對輪形狀夾具表的行為（#3367）：每個形狀裡每一輪起頭後記一次完整的模型呼叫（`model/start`、`model/usage`、`model/end`），
 * 整段之後再記一次沒有 `model/end` 的呼叫。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { ExtraEvent, TurnShape } from '@nexus/core/src/turn-shapes.fixture.js';
import type { TokenMeterView } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { applyTokenMeter, initialTokenMeter, viewTokenMeter } from './index.js';

const call: readonly ExtraEvent[] = [
  { type: 'model/start', data: {} },
  { type: 'model/usage', data: { inputTokens: 10, outputTokens: 1 } },
  { type: 'model/end', data: {} },
];

function summarize(view: TokenMeterView): string[] {
  return [
    `outside steps=${view.outside.steps} total=${view.totalTurns}`,
    ...view.turns.map(
      (turn) =>
        `#${turn.index} ${turn.kind} end=${turn.end ?? '-'} steps=${turn.steps} failed=${turn.failedSteps} proven=${String(turn.tokensProven)} wait=${turn.waitMs} wall=${String(turn.wallMs)}`,
    ),
  ];
}

function observe(shape: TurnShape): string[] {
  const events = shapeEvents(shape, {
    afterTurnStart: () => call,
    tail: () => [{ type: 'model/start', data: {} }],
  });
  let state = initialTokenMeter();
  for (const event of events) state = applyTokenMeter(state, event);
  return summarize(viewTokenMeter(state));
}

const EXPECTED: Record<string, string[]> = {
  completed: [
    'outside steps=0 total=1',
    '#0 message end=completed steps=1 failed=0 proven=true wait=0 wall=40',
  ],
  aborted: [
    'outside steps=0 total=1',
    '#0 message end=aborted steps=2 failed=1 proven=false wait=0 wall=50',
  ],
  failed: [
    'outside steps=0 total=1',
    '#0 message end=failed steps=1 failed=0 proven=true wait=0 wall=40',
  ],
  'parked-then-resume': [
    'outside steps=0 total=1',
    '#0 message end=- steps=2 failed=0 proven=undefined wait=10 wall=undefined',
  ],
  'crash-repaired-before-seed': [
    'outside steps=0 total=1',
    '#0 message end=interrupted steps=2 failed=1 proven=false wait=0 wall=50',
  ],
  'legacy-open-seed-then-repair': [
    'outside steps=0 total=1',
    '#0 message end=interrupted steps=2 failed=1 proven=false wait=0 wall=60',
  ],
  'open-seed-new-turn': [
    'outside steps=0 total=2',
    '#0 message end=- steps=2 failed=1 proven=undefined wait=0 wall=undefined',
    '#1 message end=- steps=1 failed=0 proven=undefined wait=0 wall=undefined',
  ],
  'unclosed-then-start': [
    'outside steps=0 total=2',
    '#0 message end=- steps=1 failed=0 proven=undefined wait=0 wall=undefined',
    '#1 message end=- steps=1 failed=0 proven=undefined wait=0 wall=undefined',
  ],
  'no-turns': ['outside steps=0 total=0'],
  'fork-inherited-prefix': [
    'outside steps=0 total=1',
    '#0 message end=- steps=2 failed=0 proven=undefined wait=20 wall=undefined',
  ],
};

describe('token-meter 對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape)).toEqual(EXPECTED[shape.name]);
    });
  }
});

describe('token-meter 的輪邊角', () => {
  const run = (...types: readonly string[]) => {
    const events = shapeEvents({
      name: 'edge',
      note: '',
      events: types.map((type) =>
        type.startsWith('start:') ? { type: 'turn/start', kind: type.slice(6) } : { type },
      ),
    });
    const states = [initialTokenMeter()];
    for (const event of events) states.push(applyTokenMeter(states.at(-1)!, event));
    return states;
  };

  it('停在核准點的 turn/end 收成 paused', () => {
    const states = run('start:message', 'interrupt/raised', 'turn/end');
    expect(viewTokenMeter(states.at(-1)!).turns.map((turn) => turn.end)).toEqual(['paused']);
  });

  it('輪已經收了，再來的 turn/end、turn/failed、interrupt/raised 都回同一個參照，收法不變', () => {
    const states = run('start:message', 'turn/end', 'turn/end', 'turn/failed', 'interrupt/raised');
    expect(states[3]).toBe(states[2]);
    expect(states[4]).toBe(states[2]);
    expect(states[5]).toBe(states[2]);
    expect(viewTokenMeter(states.at(-1)!).turns.map((turn) => turn.end)).toEqual(['completed']);
  });

  it('沒有輪的時候來的 turn/end 回同一個參照', () => {
    const states = run('turn/end');
    expect(states[1]).toBe(states[0]);
  });

  it('同一輪裡第二次 interrupt/raised 回同一個參照', () => {
    const states = run('start:message', 'interrupt/raised', 'interrupt/raised');
    expect(states[3]).toBe(states[2]);
  });

  it('沒有 turn/start 先來 resume：開成新的一輪', () => {
    const states = run('start:resume', 'turn/end');
    expect(viewTokenMeter(states.at(-1)!).turns.map((turn) => `${turn.kind}:${turn.end}`)).toEqual([
      'resume:completed',
    ]);
  });

  it('session/end-seed 之後的 resume 接回重啟前停在核准點的那一輪', () => {
    const states = run(
      'start:message',
      'interrupt/raised',
      'turn/end',
      'session/end-seed',
      'start:resume',
    );
    const turns = viewTokenMeter(states.at(-1)!).turns;
    expect(turns.map((turn) => `#${turn.index} ${turn.end ?? '-'}`)).toEqual(['#0 -']);
  });
});
