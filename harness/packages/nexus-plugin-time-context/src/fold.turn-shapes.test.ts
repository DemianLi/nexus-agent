/**
 * time-context 對輪形狀夾具表的行為（#3367）：每個形狀裡每一輪起頭後記一顆本插件的讀數（`user/message`）與一顆
 * `model/start`，整段之後再記一顆 `model/start`。`seq` 是 0 起連號、`time` 是 `seq * 10`。
 * 期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { ExtraEvent, TurnShape } from '@nexus/core/src/turn-shapes.fixture.js';
import type { SessionEvent } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { foldTimeContext, TIME_CONTEXT_MIDDLEWARE_NAME } from './index.js';

const injection: ExtraEvent = {
  type: 'user/message',
  data: { source: { kind: 'plugin', plugin: TIME_CONTEXT_MIDDLEWARE_NAME } },
};
const modelStart: ExtraEvent = { type: 'model/start', data: {} };

function observe(shape: TurnShape): string {
  const facts = foldTimeContext(
    shapeEvents(shape, {
      afterTurnStart: () => [injection, modelStart],
      tail: () => [modelStart],
    }),
  );
  return [
    `turn=${facts.turn}`,
    `step=${facts.step}`,
    `last=${String(facts.lastInjectionTime)}`,
    `lastTurn=${String(facts.lastTurnInjectionTime)}`,
    `baseline=${String(facts.baselineBeforeTurn)}`,
    `browser=${facts.browser.kind}`,
  ].join(' ');
}

const EXPECTED: Record<string, string> = {
  completed: 'turn=1 step=3 last=10 lastTurn=null baseline=null browser=missing',
  aborted: 'turn=1 step=4 last=10 lastTurn=null baseline=null browser=missing',
  failed: 'turn=1 step=3 last=10 lastTurn=10 baseline=null browser=missing',
  'parked-then-resume': 'turn=1 step=4 last=60 lastTurn=60 baseline=null browser=missing',
  'crash-repaired-before-seed': 'turn=1 step=4 last=10 lastTurn=null baseline=null browser=missing',
  'legacy-open-seed-then-repair':
    'turn=1 step=4 last=10 lastTurn=null baseline=null browser=missing',
  'open-seed-new-turn': 'turn=2 step=3 last=60 lastTurn=60 baseline=10 browser=missing',
  'unclosed-then-start': 'turn=2 step=3 last=40 lastTurn=40 baseline=10 browser=missing',
  'no-turns': 'turn=1 step=3 last=null lastTurn=null baseline=null browser=missing',
  'fork-inherited-prefix': 'turn=1 step=4 last=60 lastTurn=60 baseline=null browser=missing',
};

describe('time-context 對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape)).toEqual(EXPECTED[shape.name]);
    });
  }
});

describe('time-context 的輪邊角', () => {
  const log = (...drafts: readonly (readonly [string, unknown])[]): SessionEvent[] =>
    drafts.map(
      ([type, data], seq) => ({ type, seq, time: seq * 10, data }) as unknown as SessionEvent,
    );
  const start = { kind: 'message', text: '問' };

  it('turn/failed 不清「這一輪注入過的時間」；下一顆 turn/start 才清', () => {
    const failed = foldTimeContext(
      log(['turn/start', start], ['user/message', injection.data], ['turn/failed', {}]),
    );
    expect(failed.lastTurnInjectionTime).toBe(10);
    const next = foldTimeContext(
      log(
        ['turn/start', start],
        ['user/message', injection.data],
        ['turn/failed', {}],
        ['turn/start', start],
      ),
    );
    expect(next.lastTurnInjectionTime).toBeNull();
    expect(next.lastInjectionTime).toBe(10);
  });

  it('resume 也清「這一輪注入過的時間」，輪數與步數照邏輯輪算（停在核准點的 turn/end 本來就清過了）', () => {
    const parked = foldTimeContext(
      log(
        ['turn/start', start],
        ['user/message', injection.data],
        ['turn/end', {}],
        ['turn/start', { kind: 'resume' }],
        ['model/start', {}],
      ),
    );
    expect(parked).toMatchObject({ turn: 1, step: 2, lastTurnInjectionTime: null });
  });

  it('重啟之後的 resume（輪沒收、seed 之後直接 resume）：清「這一輪注入過的時間」，輪數與步數仍接著重啟前那一輪', () => {
    const carried = foldTimeContext(
      log(
        ['turn/start', start],
        ['user/message', injection.data],
        ['model/start', {}],
        ['session/end-seed', {}],
        ['turn/start', { kind: 'resume' }],
        ['model/start', {}],
      ),
    );
    expect(carried).toMatchObject({
      turn: 1,
      step: 3,
      lastInjectionTime: 10,
      lastTurnInjectionTime: null,
    });
  });

  it('瀏覽器時區取最後一個邏輯輪起的事件，resume 與 session/end-seed 不截斷', () => {
    const zoned = foldTimeContext(
      log(
        ['turn/start', { kind: 'message', text: '舊', clientTimeZone: 'Europe/Paris' }],
        ['turn/end', {}],
        ['turn/start', { kind: 'message', text: '新', clientTimeZone: 'Asia/Taipei' }],
        ['interrupt/raised', {}],
        ['turn/end', {}],
        ['session/end-seed', {}],
        ['turn/start', { kind: 'resume' }],
      ),
    );
    expect(zoned.browser).toEqual({ kind: 'resolved', timeZone: 'Asia/Taipei' });
    expect(zoned.turn).toBe(2);
  });

  it('基線取最後一個邏輯輪之前最後一則模型看得到的事件，resume 的 turn/start 不算', () => {
    const facts = foldTimeContext(
      log(
        ['turn/start', start],
        ['turn/end', {}],
        ['turn/start', { kind: 'resume' }],
        ['turn/end', {}],
        ['turn/start', start],
      ),
    );
    expect(facts.baselineBeforeTurn).toBe(0);
  });
});
