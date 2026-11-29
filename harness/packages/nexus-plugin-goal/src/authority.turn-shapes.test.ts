/**
 * goal 的權限判準對輪形狀夾具表的行為（#3367）：每個形狀跑三種變體——輪都是人打的（`message`）、輪都是 goal 續行排的
 * （`kind: 'goal'`，每個開邏輯輪的 `turn/start` 一輪）、人打的輪裡第一輪起頭後插一則 user 來源的 `user/message`。
 * 對每一種問「往回追到人了嗎」與「現在這一輪正是目標的當前輪嗎」。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { TurnShape } from '@nexus/core/src/turn-shapes.fixture.js';
import type { SessionEvent } from '@nexus/core';
import type { GoalView } from '@nexus/goal';
import { describe, expect, it } from 'vitest';

import { hasDirectHumanTurn, isMatchingGoalRound } from './authority.js';

type Variant = 'message' | 'goal' | 'interject';

function eventsOf(shape: TurnShape, variant: Variant): { events: SessionEvent[]; rounds: number } {
  let rounds = 0;
  const events = shapeEvents(shape, {
    afterTurnStart: (starts) =>
      variant === 'interject' && starts === 1
        ? [{ type: 'user/message', data: { source: { kind: 'user' } } }]
        : [],
  }).map((event) => {
    if (variant !== 'goal' || event.type !== 'turn/start') return event;
    const data = event.data as { readonly kind: string };
    if (data.kind === 'resume') return event;
    rounds += 1;
    return {
      ...event,
      data: { kind: 'goal', text: '續行', goalId: 'g', revision: 1, round: rounds },
    } as unknown as SessionEvent;
  });
  return { events, rounds };
}

function observe(shape: TurnShape): string[] {
  return (['message', 'goal', 'interject'] as const).map((variant) => {
    const { events, rounds } = eventsOf(shape, variant);
    const goal = { id: 'g', revision: 1, roundsStarted: rounds } as unknown as GoalView;
    return `${variant}: human=${String(hasDirectHumanTurn(events))} matching=${String(isMatchingGoalRound(events, goal))}`;
  });
}

const EXPECTED: Record<string, string[]> = {
  completed: [
    'message: human=true matching=false',
    'goal: human=false matching=true',
    'interject: human=true matching=false',
  ],
  aborted: [
    'message: human=true matching=false',
    'goal: human=false matching=true',
    'interject: human=true matching=false',
  ],
  failed: [
    'message: human=true matching=false',
    'goal: human=false matching=true',
    'interject: human=true matching=false',
  ],
  'parked-then-resume': [
    'message: human=true matching=false',
    'goal: human=false matching=false',
    'interject: human=true matching=false',
  ],
  'crash-repaired-before-seed': [
    'message: human=true matching=false',
    'goal: human=false matching=false',
    'interject: human=true matching=false',
  ],
  'legacy-open-seed-then-repair': [
    'message: human=true matching=false',
    'goal: human=false matching=false',
    'interject: human=true matching=false',
  ],
  'open-seed-new-turn': [
    'message: human=true matching=false',
    'goal: human=false matching=true',
    'interject: human=true matching=false',
  ],
  'unclosed-then-start': [
    'message: human=true matching=false',
    'goal: human=false matching=true',
    'interject: human=true matching=false',
  ],
  'no-turns': [
    'message: human=false matching=false',
    'goal: human=false matching=false',
    'interject: human=false matching=false',
  ],
  'fork-inherited-prefix': [
    'message: human=true matching=false',
    'goal: human=false matching=false',
    'interject: human=true matching=false',
  ],
};

describe('goal 的權限判準對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape)).toEqual(EXPECTED[shape.name]);
    });
  }
});

describe('goal 的權限判準的輪邊角', () => {
  const log = (...drafts: readonly (readonly [string, unknown])[]): SessionEvent[] =>
    drafts.map(
      ([type, data], seq) => ({ type, seq, time: seq * 10, data }) as unknown as SessionEvent,
    );
  const message = ['turn/start', { kind: 'message', text: '問' }] as const;
  const resume = ['turn/start', { kind: 'resume' }] as const;
  const round = (n: number) =>
    ['turn/start', { kind: 'goal', text: '續行', goalId: 'g', revision: 1, round: n }] as const;
  const goal = { id: 'g', revision: 1, roundsStarted: 1 } as unknown as GoalView;

  it('停在核准點、重啟（session/end-seed）之後的 resume：往回追的鏈越過 seed，仍追到重啟前那則人類訊息', () => {
    const events = log(
      message,
      ['interrupt/raised', {}],
      ['turn/end', {}],
      ['session/end-seed', {}],
      resume,
    );
    expect(hasDirectHumanTurn(events)).toBe(true);
  });

  it('越過 session/end-seed 的只有 resume 的鏈：seed 之後開的邏輯輪由它自己的種類決定', () => {
    const events = log(message, ['turn/end', {}], ['session/end-seed', {}], round(1));
    expect(hasDirectHumanTurn(events)).toBe(false);
    expect(isMatchingGoalRound(events, goal)).toBe(true);
  });

  it('goal 輪停在核准點、重啟之後的 resume：沒有人類授權；當前輪的頭在 seed 之前，也不算當前輪', () => {
    const events = log(round(1), ['turn/end', {}], ['session/end-seed', {}], resume);
    expect(hasDirectHumanTurn(events)).toBe(false);
    expect(isMatchingGoalRound(events, goal)).toBe(false);
  });

  it('人類輪之後開的非 message 邏輯輪：追到它就停，更早的人類輪與插話都不算', () => {
    const events = log(
      message,
      ['user/message', { source: { kind: 'user' } }],
      ['turn/end', {}],
      ['turn/start', { kind: 'agent-message', text: '請求', senderSessionId: 's' }],
    );
    expect(hasDirectHumanTurn(events)).toBe(false);
  });

  it('外掛來源的 user/message 不是人；人插的話在鏈裡就算', () => {
    const plugin = log(round(1), ['user/message', { source: { kind: 'plugin', plugin: 'x' } }]);
    expect(hasDirectHumanTurn(plugin)).toBe(false);
    const human = log(round(1), ['user/message', { source: { kind: 'user' } }]);
    expect(hasDirectHumanTurn(human)).toBe(true);
  });

  it('沒有輪的日誌：沒有人類授權，也沒有當前輪', () => {
    const events = log(['model/start', {}]);
    expect(hasDirectHumanTurn(events)).toBe(false);
    expect(isMatchingGoalRound(events, goal)).toBe(false);
  });
});
