import { mkdtempSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PairFrameReader, decodePairMessage, encodePairMessage, frame } from '@nexus/host-bridge';
import type { PairMessage } from '@nexus/host-bridge';
import { afterEach, describe, expect, it } from 'vitest';

import {
  FAKE_CHUNK,
  answerCall,
  fakeModelStream,
  parseHopArgs,
  serveLeaf,
  summarizeHop,
} from './model-stream-hop.js';

function line(arm: 'direct' | 'hop', firstUs: number, gapsUs: number[]): string {
  return JSON.stringify({ arm, run: 0, firstUs, gapsUs });
}

function call(method: string, chunks = 3): Extract<PairMessage, { type: 'call' }> {
  return {
    type: 'call',
    side: 'm',
    id: 7,
    parent: null,
    method,
    payload: { chunks, intervalUs: 0 },
  };
}

async function drain(stream: AsyncIterable<string>): Promise<number> {
  let count = 0;
  for await (const _ of stream) count += 1;
  return count;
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

  it('model_stream_direct：零塊時首字延遲記 0、沒有間隔', async () => {
    const sent: PairMessage[] = [];
    await answerCall(call('model_stream_direct', 0), (message) => sent.push(message));
    expect(sent).toEqual([{ type: 'result', side: 'm', id: 7, ok: { firstUs: 0, gapsUs: [] } }]);
  });

  it('不認得的 method 丟錯', async () => {
    await expect(answerCall(call('other'), () => undefined)).rejects.toThrow('不認得的 method');
  });
});

describe('fakeModelStream', () => {
  it('間隔 0 只讓出事件迴圈，不睡', async () => {
    const started = performance.now();
    expect(await drain(fakeModelStream({ chunks: 200, intervalUs: 0 }))).toBe(200);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('間隔大於 0 每塊之前睡那麼久', async () => {
    const started = performance.now();
    expect(await drain(fakeModelStream({ chunks: 3, intervalUs: 20_000 }))).toBe(3);
    expect(performance.now() - started).toBeGreaterThanOrEqual(55);
  });
});

describe('parseHopArgs', () => {
  it('前五個參數齊了，原始輸出檔可省', () => {
    expect(parseHopArgs(['peer', '10', '2', '5', '0'])).toEqual({
      peer: 'peer',
      peerArgs: ['10', '2', '5', '0'],
      rawOut: undefined,
    });
    expect(parseHopArgs(['peer', '10', '2', '5', '0', 'raw.jsonl']).rawOut).toBe('raw.jsonl');
  });

  it('少一個參數就丟用法', () => {
    expect(() => parseHopArgs(['peer', '10', '2', '5'])).toThrow('用法');
    expect(() => parseHopArgs([])).toThrow('用法');
  });
});

describe('serveLeaf', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function exchange(first: PairMessage): Promise<{ got: PairMessage[]; closed: boolean }> {
    dir = mkdtempSync(join(tmpdir(), 'hop-'));
    const server = await serveLeaf(join(dir, 'leaf.sock'));
    const socket = connect(join(dir, 'leaf.sock'));
    const reader = new PairFrameReader();
    const got: PairMessage[] = [];
    const closed = await new Promise<boolean>((resolve) => {
      socket.on('data', (data: Buffer) => {
        for (const payload of reader.push(data)) got.push(decodePairMessage(payload));
        if (got.at(-1)?.type === 'result') resolve(false);
      });
      socket.on('close', () => resolve(true));
      socket.write(frame(encodePairMessage(first)));
    });
    socket.destroy();
    server.close();
    return { got, closed };
  }

  it('收到 call 就照 answerCall 回框', async () => {
    const { got, closed } = await exchange(call('model_stream', 2));
    expect(closed).toBe(false);
    expect(got.map((message) => message.type)).toEqual(['chunk', 'chunk', 'result']);
  });

  it('收到不是 call 的框就關掉連線', async () => {
    const { got, closed } = await exchange({ type: 'cancel', side: 'm', id: 7 });
    expect(closed).toBe(true);
    expect(got).toEqual([]);
  });
});
