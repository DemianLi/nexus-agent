/**
 * root 一輪收尾時投影合併視窗的 flush（#1071、#3366）：輪中變的投影值在視窗裡等，`turn/end` 把待送的當場送掉。
 * `turn/failed` 不 flush：待送的值要等視窗到，視窗內收線就丟掉。這一條釘的是今天的行為，見 #3366 對〈沒有說明的差異〉第 10 條的結論。
 *
 * 做法同 `thread-pump-bounds.test.ts`：假 agent 讓一輪一直開著，事件由測試直接寫進 root 日誌。
 *
 * **零憑證、零外部連線**。
 */

import type { ProjectionUnit } from '@nexus/core';
import type { Event } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { fakePumpAgent } from './fake-agent.fixture.js';
import { ThreadPump } from './thread-pump.js';

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

async function until(predicate: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > ms) throw new Error('等太久了');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

const COUNTER: ProjectionUnit<number, { calls: number }> = {
  key: 'edge-probe',
  stateVersion: 1,
  init: () => 0,
  apply: (state, event) => (event.type === 'tool/call' ? state + 1 : state),
  view: (state) => ({ calls: state }),
};

const open: { close: () => Promise<void> }[] = [];
afterEach(async () => {
  for (const item of open.splice(0)) await item.close();
});

async function runningTurn() {
  let ended = false;
  let wake: (() => void) | undefined;
  const agent = fakePumpAgent({
    streamEvents: async (_input: unknown, config: { configurable: Record<string, unknown> }) => {
      const signal = Object.values(config.configurable).find(
        (value): value is AbortSignal => value instanceof AbortSignal,
      );
      signal?.addEventListener('abort', () => wake?.(), { once: true });
      return (async function* () {
        while (!ended && signal?.aborted !== true) {
          await new Promise<void>((resolve) => (wake = resolve));
        }
        yield* [];
      })();
    },
    getState: async () => ({ values: {} }),
  });
  const pump = new ThreadPump(
    agent,
    'flush-root',
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    false,
    undefined,
    [COUNTER],
    undefined,
    60_000,
  );
  const frames: Event[] = [];
  const line = new AbortController();
  const draining = (async () => {
    for await (const frame of pump.subscribe(['custom'], line.signal)) frames.push(frame);
  })();
  open.push({
    close: async () => {
      ended = true;
      wake?.();
      pump.close();
      line.abort();
      await draining;
    },
  });
  pump.submit({ kind: 'message', text: '嗨', id: 'item-1' }).catch(() => undefined);
  await until(() => pump.sessionLog.events.some((event) => event.type === 'turn/start'));
  const probes = () =>
    frames.filter((frame) => JSON.stringify(frame).includes('edge-probe')).length;
  return { pump, probes };
}

describe('輪收尾時投影合併視窗的 flush', () => {
  it('輪中變的值在視窗裡等；turn/end 把待送的當場送掉', async () => {
    const run = await runningTurn();
    run.pump.sessions.root.append('tool/call', { callId: 'c1', name: 'x', arguments: '{}' });
    await settle();
    expect(run.probes()).toBe(0);
    run.pump.sessions.root.append('turn/end', {});
    await until(() => run.probes() === 1);
  });

  it('turn/failed 不 flush：待送的值還在視窗裡', async () => {
    const run = await runningTurn();
    run.pump.sessions.root.append('tool/call', { callId: 'c1', name: 'x', arguments: '{}' });
    run.pump.sessions.root.append('turn/failed', { message: '壞了' });
    await settle();
    expect(run.probes()).toBe(0);
  });
});
