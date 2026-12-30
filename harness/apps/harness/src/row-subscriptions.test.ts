import type { EventRegistrationPoint } from '@nexus/core';
import { describe, expect, it } from 'vitest';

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
    subscriptions.sync([row()]);
    subscriptions.add(ROW, 'tools/result', listener);
    const open = thread();
    for (const one of subscriptions.contributionsOf(ROW)) one.attach(open.events);
    expect(open.live).toEqual([listener]);

    subscriptions.sync([row({ disabled: true })]);
    expect(open.live).toEqual([]);

    subscriptions.sync([row()]);
    const fresh = thread();
    for (const one of subscriptions.contributionsOf(ROW)) one.attach(fresh.events);
    expect(fresh.live).toEqual([listener]);
    expect(open.live).toEqual([]);
  });

  it('同一個 id 換了模組：舊的那一顆算拿掉', () => {
    const subscriptions = new RowSubscriptions();
    subscriptions.sync([row()]);
    subscriptions.add(ROW, 'tools/result', () => undefined);
    const open = thread();
    for (const one of subscriptions.contributionsOf(ROW)) one.attach(open.events);

    subscriptions.sync([row({ config: { changed: true } })]);
    expect(open.live).toHaveLength(1);
    subscriptions.sync([row({ module: 'module-b' })]);
    expect(open.live).toEqual([]);
  });

  it('對話收掉與停用各撤一次：只撤自己那一筆', () => {
    const subscriptions = new RowSubscriptions();
    const listener = () => undefined;
    subscriptions.sync([row()]);
    subscriptions.add(ROW, 'tools/result', listener);
    const open = thread();
    const undo = subscriptions.contributionsOf(ROW).map((one) => one.attach(open.events));
    open.events.on('tools/result', listener);
    for (const one of undo) one();
    subscriptions.sync([]);
    expect(open.live).toEqual([listener]);
    expect(subscriptions.attachedOf(ROW)).toBe(0);
  });
});
