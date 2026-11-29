import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  foldTurn,
  foldTurns,
  initialTurnFold,
  isTurnCloser,
  latestTurnView,
  startsLogicalTurn,
  startsSegment,
  TURN_CLOSER_TYPES,
  turnTransitions,
  turnView,
} from './turn-fold.js';
import type { TurnFoldEvent, TurnTransition, TurnView, TurnViewOptions } from './turn-fold.js';

interface FixtureEvent extends TurnFoldEvent {
  readonly kind?: string;
  readonly reason?: unknown;
  readonly inherited?: boolean;
}

interface Shape {
  readonly name: string;
  readonly events: readonly FixtureEvent[];
  readonly transitions: readonly TurnTransition[];
  readonly views: readonly { readonly options: TurnViewOptions; readonly view: TurnView }[];
}

const table = JSON.parse(
  readFileSync(fileURLToPath(new URL('../fixtures/turn-shapes.json', import.meta.url)), 'utf8'),
) as { readonly version: number; readonly shapes: readonly Shape[] };

function toEvent(raw: FixtureEvent): TurnFoldEvent {
  const { type, ...data } = raw;
  return { type, data };
}

const TEN_SHAPES = [
  'completed',
  'aborted',
  'failed',
  'parked-then-resume',
  'crash-repaired-before-seed',
  'legacy-open-seed-then-repair',
  'open-seed-new-turn',
  'unclosed-then-start',
  'no-turns',
  'fork-inherited-prefix',
];

describe('輪的夾具表', () => {
  it('十種形狀都在，名字不重複', () => {
    expect(table.shapes.map((shape) => shape.name)).toEqual(TEN_SHAPES);
  });

  for (const shape of table.shapes) {
    describe(shape.name, () => {
      const events = shape.events.map(toEvent);

      it('每一顆事件的轉換', () => {
        expect(turnTransitions(events)).toEqual(shape.transitions);
      });

      for (const { options, view } of shape.views) {
        it(`看 ${JSON.stringify(options)}`, () => {
          expect(turnView(foldTurns(events), options)).toEqual(view);
        });
      }

      it('只折尾巴的答案跟折整份相同（這一段之內，每個前綴）', () => {
        for (let length = 0; length <= events.length; length += 1) {
          const prefix = events.slice(0, length);
          const whole = turnView(foldTurns(prefix));
          const { phase, start, closedBy, interruptRaised } = whole;
          expect(latestTurnView(prefix), `前 ${length} 顆`).toEqual({
            phase,
            start,
            closedBy,
            interruptRaised,
          });
        }
      });
    });
  }
});

describe('輪 fold 的規則', () => {
  const step = (events: readonly TurnFoldEvent[]) => foldTurns(events);

  it('收尾種類就是 turn/end 與 turn/failed', () => {
    expect([...TURN_CLOSER_TYPES]).toEqual(['turn/end', 'turn/failed']);
  });

  it('turn/failed 在 failedCloses=false 時不收，turn/end 照收', () => {
    const failed = step([
      { type: 'turn/start', data: { kind: 'message' } },
      { type: 'turn/failed' },
    ]);
    expect(turnView(failed, { failedCloses: false }).phase).toBe('open');
    const ended = step([{ type: 'turn/start', data: { kind: 'message' } }, { type: 'turn/end' }]);
    expect(turnView(ended, { failedCloses: false }).phase).toBe('closed');
  });

  it('兩種收尾都來時，closedBy 是先落下的那一種', () => {
    const head: TurnFoldEvent = { type: 'turn/start', data: { kind: 'message' } };
    expect(turnView(step([head, { type: 'turn/failed' }, { type: 'turn/end' }])).closedBy).toBe(
      'failed',
    );
    expect(turnView(step([head, { type: 'turn/end' }, { type: 'turn/failed' }])).closedBy).toBe(
      'end',
    );
  });

  it('一輪收了之後再來的收尾與沒有輪時的收尾，都不是轉換', () => {
    const head: TurnFoldEvent = { type: 'turn/start', data: { kind: 'message' } };
    expect(turnTransitions([{ type: 'turn/end' }])).toEqual([{ kind: 'none' }]);
    expect(turnTransitions([head, { type: 'turn/end' }, { type: 'turn/end' }])[2]).toEqual({
      kind: 'none',
    });
  });

  it('interrupt/raised 在沒有輪的時候不記，新的一輪開始就清掉', () => {
    const head: TurnFoldEvent = { type: 'turn/start', data: { kind: 'message' } };
    expect(turnView(step([{ type: 'interrupt/raised' }])).interruptRaised).toBe(false);
    expect(turnView(step([head, { type: 'interrupt/raised' }])).interruptRaised).toBe(true);
    expect(turnView(step([head, { type: 'interrupt/raised' }, head])).interruptRaised).toBe(false);
  });

  it('startsLogicalTurn：turn/start 而且不是 resume', () => {
    expect(startsLogicalTurn({ type: 'turn/start', data: { kind: 'message' } })).toBe(true);
    expect(startsLogicalTurn({ type: 'turn/start', data: { kind: 'goal' } })).toBe(true);
    expect(startsLogicalTurn({ type: 'turn/start', data: { kind: 'resume' } })).toBe(false);
    expect(startsLogicalTurn({ type: 'turn/end', data: {} })).toBe(false);
  });

  it('foldTurn 吃一顆回新狀態，不改舊的', () => {
    const before = initialTurnFold();
    const after = foldTurn(before, { type: 'turn/start', data: { kind: 'message' } });
    expect(before.start).toBe(-1);
    expect(after.start).toBe(0);
    expect(after.nextIndex).toBe(1);
  });

  it('closer：每一顆收輪事件都答它是哪一種，不管有沒有真的收掉一輪', () => {
    const head: TurnFoldEvent = { type: 'turn/start', data: { kind: 'message' } };
    const closers = (events: readonly TurnFoldEvent[]) => {
      const out: (string | null)[] = [];
      let state = initialTurnFold();
      for (const event of events) {
        state = foldTurn(state, event);
        out.push(state.closer);
      }
      return out;
    };
    expect(closers([{ type: 'turn/end' }, { type: 'turn/failed' }])).toEqual(['end', 'failed']);
    expect(
      closers([head, { type: 'turn/end' }, { type: 'turn/end' }, { type: 'turn/failed' }]),
    ).toEqual([null, 'end', 'end', 'failed']);
    expect(closers([head, { type: 'model/start' }, { type: 'session/end-seed' }])).toEqual([
      null,
      null,
      null,
    ]);
  });

  it('isTurnCloser 與 startsSegment 是逐顆的述詞', () => {
    expect(isTurnCloser({ type: 'turn/end' })).toBe(true);
    expect(isTurnCloser({ type: 'turn/failed' })).toBe(true);
    expect(isTurnCloser({ type: 'turn/start', data: { kind: 'message' } })).toBe(false);
    expect(isTurnCloser({ type: 'session/end-seed' })).toBe(false);
    expect(startsSegment({ type: 'session/end-seed' })).toBe(true);
    expect(startsSegment({ type: 'turn/end' })).toBe(false);
  });
});
