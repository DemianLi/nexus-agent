import type { PairMessage } from '@nexus/host-bridge';
import { describe, expect, it } from 'vitest';

import { FAKE_CHUNK, answerCall, summarizeHop } from './model-stream-hop.js';

function line(arm: 'direct' | 'hop', firstUs: number, gapsUs: number[]): string {
  return JSON.stringify({ arm, run: 0, firstUs, gapsUs });
}

function call(method: string): Extract<PairMessage, { type: 'call' }> {
  return {
    type: 'call',
    side: 'm',
    id: 7,
    parent: null,
    method,
    payload: { chunks: 3, intervalUs: 0 },
  };
}

describe('summarizeHop', () => {
  it('多出來的量是兩臂中位數的差，都在門檻內才算過', () => {
    const summary = summarizeHop([
      line('direct', 10, [1, 2]),
      line('direct', 20, [3]),
      line('direct', 30, [4]),
      line('hop', 110, [11, 12]),
      line('hop', 120, [13]),
      line('hop', 130, [14]),
      '',
    ]);
    expect(summary.direct.firstUs.p50).toBe(20);
    expect(summary.hop.firstUs.p50).toBe(120);
    expect(summary.extraFirstUsP50).toBe(100);
    expect(summary.direct.gapUs).toEqual({ p50: 2, p95: 4, n: 4 });
    expect(summary.extraGapUsP50).toBe(10);
    expect(summary.withinBudget).toBe(true);
  });

  it('首字延遲多超過 5 ms 不算過', () => {
    const summary = summarizeHop([line('direct', 0, [0]), line('hop', 5_001, [0])]);
    expect(summary.withinBudget).toBe(false);
  });

  it('首字延遲剛好多 5 ms 算過', () => {
    const summary = summarizeHop([line('direct', 0, [0]), line('hop', 5_000, [0])]);
    expect(summary.withinBudget).toBe(true);
  });

  it('chunk 間隔多超過 1 ms 不算過', () => {
    const summary = summarizeHop([line('direct', 0, [0]), line('hop', 0, [1_001])]);
    expect(summary.withinBudget).toBe(false);
  });

  it('chunk 間隔剛好多 1 ms 算過', () => {
    const summary = summarizeHop([line('direct', 0, [0]), line('hop', 0, [1_000])]);
    expect(summary.withinBudget).toBe(true);
  });

  it('有一臂沒有資料不算過', () => {
    expect(summarizeHop([line('direct', 0, [0])]).withinBudget).toBe(false);
  });
});

describe('answerCall', () => {
  it('model_stream：每塊一個 chunk 框，seq 從 0 起，最後一個 result', async () => {
    const sent: PairMessage[] = [];
    await answerCall(call('model_stream'), (message) => sent.push(message));
    expect(sent).toEqual([
      { type: 'chunk', side: 'm', id: 7, seq: 0, payload: FAKE_CHUNK },
      { type: 'chunk', side: 'm', id: 7, seq: 1, payload: FAKE_CHUNK },
      { type: 'chunk', side: 'm', id: 7, seq: 2, payload: FAKE_CHUNK },
      { type: 'result', side: 'm', id: 7, ok: null },
    ]);
  });

  it('model_stream_direct：不送 chunk，result 帶首字延遲與每兩塊的間隔', async () => {
    const sent: PairMessage[] = [];
    await answerCall(call('model_stream_direct'), (message) => sent.push(message));
    expect(sent).toHaveLength(1);
    const [only] = sent;
    expect(only).toMatchObject({ type: 'result', side: 'm', id: 7 });
    const ok = (only as unknown as { ok: { firstUs: number; gapsUs: number[] } }).ok;
    expect(ok.firstUs).toBeGreaterThanOrEqual(0);
    expect(ok.gapsUs).toHaveLength(2);
  });

  it('不認得的 method 丟錯', async () => {
    await expect(answerCall(call('other'), () => undefined)).rejects.toThrow('不認得的 method');
  });
});
