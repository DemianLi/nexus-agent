/**
 * 續行排程器的「上一輪收了沒、為什麼收」對輪形狀夾具表的行為（#3366）：形狀本身一次，收尾改成撞輸出上限一次，形狀後面
 * 接一顆授權（`goal/change` 的 `create`）一次。沒有目標，所以答的是 `turnClosed` 那一關：排不出一輪的原因。
 * 期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import type { SessionEvent } from '@nexus/core';
import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { TurnShape } from '@nexus/core/src/turn-shapes.fixture.js';
import { describe, expect, it } from 'vitest';

import { decideGoalRound } from './goal-driver.js';

const EXTRA_SHAPES: readonly TurnShape[] = [
  {
    name: 'parked-at-tail',
    note: '停在等待點收尾，中斷還掛著',
    events: [
      { type: 'turn/start', kind: 'message' },
      { type: 'interrupt/raised' },
      { type: 'turn/end' },
    ],
  },
  {
    name: 'max-tokens',
    note: '撞輸出上限收',
    events: [
      { type: 'turn/start', kind: 'message' },
      { type: 'turn/end', reason: { kind: 'max-tokens' } },
    ],
  },
  {
    name: 'failed-after-end',
    note: '收了之後又來一顆 turn/failed：看第一顆',
    events: [
      { type: 'turn/start', kind: 'message' },
      { type: 'turn/end' },
      { type: 'turn/failed' },
    ],
  },
  {
    name: 'aborted-then-failed',
    note: '中止收了之後又來一顆 turn/failed：看第一顆',
    events: [
      { type: 'turn/start', kind: 'message' },
      { type: 'turn/end', reason: { kind: 'aborted' } },
      { type: 'turn/failed' },
    ],
  },
  {
    name: 'seed-after-closed',
    note: '輪收了之後一顆 session/end-seed：上一個行程的輪不算',
    events: [
      { type: 'turn/start', kind: 'message' },
      { type: 'turn/failed' },
      { type: 'session/end-seed' },
    ],
  },
];

const ALL_SHAPES: readonly TurnShape[] = [...TURN_SHAPES, ...EXTRA_SHAPES];

const create = (seq: number): SessionEvent =>
  ({ type: 'goal/change', seq, time: seq * 10, data: { operation: 'create' } }) as SessionEvent;

function reasonOf(name: string, reauthorized: boolean): string {
  const shape = ALL_SHAPES.find((candidate) => candidate.name === name)!;
  const events = shapeEvents(shape);
  const all = reauthorized ? [...events, create(events.length)] : events;
  const decision = decideGoalRound(all, undefined);
  return decision.kind === 'idle' ? decision.reason : decision.kind;
}

const EXPECTED: Record<string, { plain: string; reauthorized: string }> = {
  completed: { plain: 'no-goal', reauthorized: 'no-goal' },
  aborted: { plain: 'turn-aborted', reauthorized: 'no-goal' },
  failed: { plain: 'turn-failed', reauthorized: 'no-goal' },
  'parked-then-resume': { plain: 'turn-open', reauthorized: 'turn-open' },
  'crash-repaired-before-seed': { plain: 'no-goal', reauthorized: 'no-goal' },
  'legacy-open-seed-then-repair': { plain: 'no-goal', reauthorized: 'no-goal' },
  'open-seed-new-turn': { plain: 'turn-open', reauthorized: 'turn-open' },
  'unclosed-then-start': { plain: 'turn-open', reauthorized: 'turn-open' },
  'no-turns': { plain: 'no-goal', reauthorized: 'no-goal' },
  'fork-inherited-prefix': { plain: 'turn-open', reauthorized: 'turn-open' },
  'parked-at-tail': { plain: 'interrupt-pending', reauthorized: 'interrupt-pending' },
  'max-tokens': { plain: 'turn-max-tokens', reauthorized: 'no-goal' },
  'failed-after-end': { plain: 'no-goal', reauthorized: 'no-goal' },
  'aborted-then-failed': { plain: 'turn-aborted', reauthorized: 'no-goal' },
  'seed-after-closed': { plain: 'no-goal', reauthorized: 'no-goal' },
};

describe('續行排程器：輪形狀夾具表', () => {
  for (const shape of ALL_SHAPES) {
    it(shape.name, () => {
      expect({
        plain: reasonOf(shape.name, false),
        reauthorized: reasonOf(shape.name, true),
      }).toEqual(EXPECTED[shape.name]);
    });
  }
});
