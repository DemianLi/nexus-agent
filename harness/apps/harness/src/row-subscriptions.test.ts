import { EventBus } from '@nexus/core';
import type { EventRegistrationPoint } from '@nexus/core';
import { describe, expect, it } from 'vitest';

import { ExpiredHandleError } from './expired-handle.js';
import { treeId } from './plugin-host.js';
import type { TreeRowInput } from './plugin-host.js';
import { RowSubscriptions } from './row-subscriptions.js';

const ROW = treeId('a');

const row = (extra: Partial<TreeRowInput> = {}): TreeRowInput => ({
  id: 'a',
  module: 'module-a',
  disabled: false,
  config: {},
  provides: [],
  ...extra,
});

/** 一條對話的匯流排：只記現在掛著誰。 */
function thread() {
  const live: unknown[] = [];
  const events = {
    on(_name: string, listener: unknown) {
      live.push(listener);
      return () => void live.splice(live.indexOf(listener), 1);
    },
  } as unknown as EventRegistrationPoint;
  return { live, events };
}

describe('一棵樹的事件訂閱', () => {
  it('停用了但那一列沒真的卸載（提交被退回）：開著的撤掉，再啟用後新對話照樣掛得上', () => {
    const subscriptions = new RowSubscriptions();
    const listener = () => undefined;
    subscriptions.sync({ rows: [row()] });
    subscriptions.add(ROW, 'tools/result', listener);
    const open = thread();
    for (const one of subscriptions.contributionsOf(ROW)) one.attach(open.events);
    expect(open.live).toEqual([listener]);

    subscriptions.sync({ rows: [row({ disabled: true })] });
    expect(open.live).toEqual([]);

    subscriptions.sync({ rows: [row()] });
    const fresh = thread();
    for (const one of subscriptions.contributionsOf(ROW)) one.attach(fresh.events);
    expect(fresh.live).toEqual([listener]);
    expect(open.live).toEqual([]);
  });

  it('同一個 id 換了模組：舊的那一顆算拿掉', () => {
    const subscriptions = new RowSubscriptions();
    subscriptions.sync({ rows: [row()] });
    subscriptions.add(ROW, 'tools/result', () => undefined);
    const open = thread();
    for (const one of subscriptions.contributionsOf(ROW)) one.attach(open.events);

    subscriptions.sync({ rows: [row({ config: { changed: true } })] });
    expect(open.live).toHaveLength(1);
    subscriptions.sync({ rows: [row({ module: 'module-b' })] });
    expect(open.live).toEqual([]);
  });

  it('對話收掉與停用各撤一次：只撤自己那一筆', () => {
    const subscriptions = new RowSubscriptions();
    const listener = () => undefined;
    subscriptions.sync({ rows: [row()] });
    subscriptions.add(ROW, 'tools/result', listener);
    const open = thread();
    const undo = subscriptions.contributionsOf(ROW).map((one) => one.attach(open.events));
    open.events.on('tools/result', listener);
    for (const one of undo) one();
    subscriptions.sync({ rows: [] });
    expect(open.live).toEqual([listener]);
    expect(subscriptions.attachedOf(ROW)).toBe(0);
  });

  it('同一條對話兩次派發同時拿到過期的 handle：各自照走，只撤一次、只記一行', async () => {
    const subscriptions = new RowSubscriptions();
    const controller = new AbortController();
    const lines: string[] = [];
    subscriptions.sync({ rows: [row()] });
    const end = subscriptions.add(
      ROW,
      'agent/turn-stopping',
      async () => {
        await Promise.resolve();
        throw new ExpiredHandleError('服務 x 回 Expired', controller.signal);
      },
      { row: controller.signal, log: (line) => lines.push(line) },
    );
    const bus = new EventBus();
    for (const one of subscriptions.contributionsOf(ROW)) one.attach(bus);
    controller.abort();
    end('row');

    const dispatch = () => bus.serial('agent/turn-stopping', {} as never);
    await Promise.all([dispatch(), dispatch()]);
    expect(lines).toEqual([expect.stringMatching(/ a .*agent\/turn-stopping.*服務 x/u)]);
    expect(bus.count('agent/turn-stopping')).toBe(0);
    expect(subscriptions.attachedOf(ROW)).toBe(0);
  });

  it('還沒有對話拿過快照就自己退訂：之後的對話不掛', () => {
    const subscriptions = new RowSubscriptions();
    subscriptions.sync({ rows: [row()] });
    const end = subscriptions.add(ROW, 'tools/result', () => undefined);
    end('plugin');
    expect(subscriptions.contributionsOf(ROW)).toEqual([]);
  });
});
