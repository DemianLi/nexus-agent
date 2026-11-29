/**
 * 軌跡投影對輪形狀夾具表的行為（#3367）：每個形狀裡每一輪起頭後記一次模型呼叫（`model/start`），整段之後再記一次。
 * 逐筆記下每一輪的種類、是不是邏輯輪、怎麼收的、有幾次呼叫；再對每一個開邏輯輪的 `turn/start` 的 `seq` 拉一次細節，
 * 看歸到哪幾輪。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { TurnShape } from '@nexus/core/src/turn-shapes.fixture.js';
import { describe, expect, it } from 'vitest';

import {
  applyTrajectory,
  initialTrajectory,
  trajectoryTurnDetail,
  viewTrajectoryFull,
} from './trajectory.js';

function observe(shape: TurnShape): string[] {
  const events = shapeEvents(shape, {
    afterTurnStart: () => [{ type: 'model/start', data: {} }],
    tail: () => [{ type: 'model/start', data: {} }],
  });
  let state = initialTrajectory();
  for (const event of events) state = applyTrajectory(state, event);
  const full = viewTrajectoryFull(state);
  const lines = full.digests.map(
    (digest) =>
      `digest #${digest.index} ${digest.kind} logical=${String(digest.logical)} end=${digest.end ?? '-'}`,
  );
  lines.push(
    ...full.turns.map(
      (turn) =>
        `#${turn.index} ${turn.kind} logical=${String(turn.logical)} end=${turn.end ?? '-'} endTime=${String(turn.endTime)} calls=${turn.calls.length}`,
    ),
  );
  const starts = events
    .filter((event) => event.type === 'turn/start' && event.data.kind !== 'resume')
    .map((event) => event.seq);
  for (const seq of starts) {
    lines.push(
      `detail@${seq}: ${trajectoryTurnDetail(events, { seq })
        .turns.map((turn) => `#${turn.index}`)
        .join(',')}`,
    );
  }
  return lines;
}

const EXPECTED: Record<string, string[]> = {
  completed: ['#0 message logical=true end=completed endTime=20 calls=1', 'detail@0: #0'],
  aborted: ['#0 message logical=true end=aborted endTime=30 calls=2', 'detail@0: #0'],
  failed: ['#0 message logical=true end=failed endTime=20 calls=1', 'detail@0: #0'],
  'parked-then-resume': [
    'digest #0 message logical=true end=completed',
    '#1 resume logical=false end=- endTime=undefined calls=2',
    'detail@0: #0,#1',
  ],
  'crash-repaired-before-seed': [
    '#0 message logical=true end=interrupted endTime=30 calls=2',
    'detail@0: #0',
  ],
  'legacy-open-seed-then-repair': [
    '#0 message logical=true end=interrupted endTime=40 calls=2',
    'detail@0: #0',
  ],
  'open-seed-new-turn': [
    'digest #0 message logical=true end=-',
    '#1 message logical=true end=- endTime=undefined calls=2',
    'detail@0: #0',
    'detail@4: #1',
  ],
  'unclosed-then-start': [
    'digest #0 message logical=true end=-',
    '#1 message logical=true end=- endTime=undefined calls=2',
    'detail@0: #0',
    'detail@2: #1',
  ],
  'no-turns': ['#0 run logical=true end=- endTime=undefined calls=2'],
  'fork-inherited-prefix': [
    'digest #0 message logical=true end=completed',
    '#1 resume logical=false end=- endTime=undefined calls=2',
    'detail@0: #0,#1',
  ],
};

describe('trajectory 對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape)).toEqual(EXPECTED[shape.name]);
    });
  }
});

describe('trajectory 的輪邊角', () => {
  const run = (...types: readonly string[]) => {
    const events = shapeEvents({
      name: 'edge',
      note: '',
      events: types.map((type) =>
        type.startsWith('start:') ? { type: 'turn/start', kind: type.slice(6) } : { type },
      ),
    });
    const states = [initialTrajectory()];
    for (const event of events) states.push(applyTrajectory(states.at(-1)!, event));
    return states;
  };
  const ends = (state: ReturnType<typeof initialTrajectory>) =>
    viewTrajectoryFull(state).turns.map((turn) => `${turn.kind}:${turn.end ?? '-'}`);

  it('輪已經收了，再來的 turn/end、turn/failed 回同一個參照，收法不變', () => {
    const states = run('start:message', 'turn/end', 'turn/end', 'turn/failed');
    expect(states[3]).toBe(states[2]);
    expect(states[4]).toBe(states[2]);
    expect(ends(states.at(-1)!)).toEqual(['message:completed']);
  });

  it('沒有輪的時候來的 turn/end 回同一個參照', () => {
    const states = run('turn/end');
    expect(states[1]).toBe(states[0]);
  });

  it('沒有 turn/start、先有模型呼叫合成了一輪 run：之後的 turn/end 照樣收掉它', () => {
    const states = run('model/start', 'turn/end');
    expect(ends(states.at(-1)!)).toEqual(['run:completed']);
  });

  it('沒有 turn/start、沒有呼叫的 turn/end：沒有輪可收', () => {
    const states = run('turn/end', 'model/start');
    expect(ends(states.at(-1)!)).toEqual(['run:-']);
  });

  it('輪收了之後的 model/start 不記進任何一輪', () => {
    const states = run('start:message', 'turn/end', 'model/start');
    expect(viewTrajectoryFull(states.at(-1)!).turns.map((turn) => turn.calls.length)).toEqual([0]);
  });

  it('session/end-seed 之後的 resume 開出的輪不是邏輯輪，細節仍接回重啟前那一輪', () => {
    const events = shapeEvents({
      name: 'parked-across-restart',
      note: '',
      events: [
        { type: 'turn/start', kind: 'message' },
        { type: 'interrupt/raised' },
        { type: 'turn/end' },
        { type: 'session/end-seed' },
        { type: 'turn/start', kind: 'resume' },
      ],
    });
    let state = initialTrajectory();
    for (const event of events) state = applyTrajectory(state, event);
    expect(
      viewTrajectoryFull(state).turns.map((turn) => `${turn.kind}:${String(turn.logical)}`),
    ).toEqual(['resume:false']);
    expect(trajectoryTurnDetail(events, { seq: 4 }).turns.map((turn) => turn.index)).toEqual([
      0, 1,
    ]);
  });
});
