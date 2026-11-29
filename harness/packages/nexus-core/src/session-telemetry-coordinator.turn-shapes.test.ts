/**
 * 遙測的 flush 提示對輪形狀夾具表的行為（#3365）：整形狀當 seed 接上，補送一遍，看 flush 與告警等級。
 * 期望值是搬進 fold 之前的行為，逐筆寫死的字面值。
 */

import { describe, expect, it } from 'vitest';

import { fakeSink } from './fixtures.js';
import { SessionLog } from './session-log.js';
import { SessionTelemetryCoordinator } from './session-telemetry-coordinator.js';
import { shapeEvents, TURN_SHAPES } from './turn-shapes.fixture.js';

function observe(name: string): { flushes: number; errors: number[] } {
  const shape = TURN_SHAPES.find((candidate) => candidate.name === name)!;
  const log = new SessionLog('t', { seed: shapeEvents(shape) });
  const sink = fakeSink();
  const coordinator = new SessionTelemetryCoordinator({ log, sink, capture: 'on-demand' });
  coordinator.captureNow();
  return {
    flushes: sink.flushes.count,
    errors: sink.records
      .filter((record) => record.severity === 'error')
      .map((record) => record.attributes['event.seq'] as number),
  };
}

const EXPECTED: Record<string, { flushes: number; errors: number[] }> = {
  completed: {
    flushes: 1,
    errors: [],
  },
  aborted: {
    flushes: 1,
    errors: [],
  },
  failed: {
    flushes: 1,
    errors: [1],
  },
  'parked-then-resume': {
    flushes: 1,
    errors: [],
  },
  'crash-repaired-before-seed': {
    flushes: 1,
    errors: [],
  },
  'legacy-open-seed-then-repair': {
    flushes: 1,
    errors: [],
  },
  'open-seed-new-turn': {
    flushes: 0,
    errors: [],
  },
  'unclosed-then-start': {
    flushes: 0,
    errors: [],
  },
  'no-turns': {
    flushes: 0,
    errors: [],
  },
  'fork-inherited-prefix': {
    flushes: 0,
    errors: [],
  },
};

describe('SessionTelemetryCoordinator 的 flush 對輪形狀夾具表', () => {
  for (const shape of TURN_SHAPES) {
    it(shape.name, () => {
      expect(observe(shape.name)).toEqual(EXPECTED[shape.name]);
    });
  }
});
