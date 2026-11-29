/**
 * 待辦快照的配套入口對輪形狀夾具表的行為（#3367）：每個形狀裡每一輪起頭後記一顆 `todo/write`，整段之後再記一顆，
 * 看哪幾顆被報成「落在任何開著的輪之外」。期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { shapeEvents, TURN_SHAPES } from '@nexus/core/src/turn-shapes.fixture.js';
import type { ExtraEvent, TurnShape } from '@nexus/core/src/turn-shapes.fixture.js';
import { createInvariantRunner, SessionLog } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { TODO_INVARIANT_PACKAGE, todoSnapshotInvariant } from './invariant.js';

const write: ExtraEvent = {
  type: 'todo/write',
  data: { todos: [{ content: '一件事', status: 'pending' }] },
};

function violationsOfEvents(events: readonly ExtraEvent[]): string[] {
  const log = new SessionLog('todo-shape');
  const found: string[] = [];
  createInvariantRunner({
    log,
    companions: [
      {
        packageName: TODO_INVARIANT_PACKAGE,
        installer: todoSnapshotInvariant,
        origin: { id: 'todo-invariant#0', name: 'todo-invariant' },
      },
    ],
    onViolation: (error) => found.push(error.message),
    warn: () => undefined,
  });
  for (const event of events) {
    try {
      log.append(event.type as never, event.data as never);
    } catch {
      continue;
    }
  }
  return found.map((message) => message.replace(/seq \d+/u, 'seq N'));
}

function violationsOf(shape: TurnShape): string[] {
  return violationsOfEvents(
    shapeEvents(shape, { afterTurnStart: () => [write], tail: () => [write] }),
  );
}

const EXPECTED: Record<string, string[]> = {
  completed: [
    'invariant violated by "@nexus/plugin-todo": todo/write（seq N）落在任何開著的輪之外',
  ],
  aborted: ['invariant violated by "@nexus/plugin-todo": todo/write（seq N）落在任何開著的輪之外'],
  failed: ['invariant violated by "@nexus/plugin-todo": todo/write（seq N）落在任何開著的輪之外'],
  'parked-then-resume': [],
  'crash-repaired-before-seed': [
    'invariant violated by "@nexus/plugin-todo": todo/write（seq N）落在任何開著的輪之外',
  ],
  'legacy-open-seed-then-repair': [
    'invariant violated by "@nexus/plugin-todo": todo/write（seq N）落在任何開著的輪之外',
  ],
  'open-seed-new-turn': [],
  'unclosed-then-start': [],
  'no-turns': ['invariant violated by "@nexus/plugin-todo": todo/write（seq N）的 todos 不是陣列'],
  'fork-inherited-prefix': [],
};

describe('todo 配套入口對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(violationsOf(shape)).toEqual(EXPECTED[shape.name]);
    });
  }
});

describe('todo 配套入口的輪邊角', () => {
  const run = (...types: readonly string[]): string[] =>
    violationsOfEvents(
      types.map((type): ExtraEvent => {
        if (type === 'todo/write') return write;
        if (type === 'start:message')
          return { type: 'turn/start', data: { kind: 'message', text: '問' } };
        if (type === 'start:resume') return { type: 'turn/start', data: { kind: 'resume' } };
        return { type, data: {} };
      }),
    );
  const outside = '落在任何開著的輪之外';

  it('輪收了之後的 todo/write 在輪外', () => {
    expect(run('start:message', 'turn/end', 'todo/write')).toEqual([
      expect.stringContaining(outside),
    ]);
  });

  it('turn/failed 也算收', () => {
    expect(run('start:message', 'turn/failed', 'todo/write')).toEqual([
      expect.stringContaining(outside),
    ]);
  });

  it('輪開著的時候碰到 session/end-seed：那一輪屬於上一個行程，之後的 todo/write 在輪外', () => {
    expect(run('start:message', 'session/end-seed', 'todo/write')).toEqual([
      expect.stringContaining(outside),
    ]);
  });

  it('end-seed 之後的 resume 重新開了輪：todo/write 回到輪內', () => {
    expect(run('start:message', 'session/end-seed', 'start:resume', 'todo/write')).toEqual([]);
  });

  it('收了的輪之後碰到 session/end-seed：這份日誌仍見過輪，todo/write 在輪外', () => {
    expect(run('start:message', 'turn/end', 'session/end-seed', 'todo/write')).toEqual([
      expect.stringContaining(outside),
    ]);
  });

  it('沒見過輪的日誌（前景子代理）：todo/write 不報', () => {
    expect(run('todo/write', 'session/end-seed', 'todo/write')).toEqual([]);
  });
});
