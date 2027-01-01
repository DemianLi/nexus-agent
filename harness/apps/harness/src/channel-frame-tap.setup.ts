/**
 * 產生者送出的每一顆下行框（四個核心 channel 與 `custom`），都照 `@nexus/wire` 的嚴格宣告收得下：即時的在進每條下行佇列
 * （`BoundedQueue` 的 `push`／`seed`，`ThreadPump` 與 thread feed 的中斷框都走它）的那一刻、歷史的從 `historyPage`／`historyFrames`
 * 交出來時，跑既有測試時順手全部過一遍。
 * 不比位元組，只比形狀；收不下的在那個測試案例結束時讓它紅，寫出哪一顆、哪一格。
 */
import { afterEach, expect, vi } from 'vitest';

import { BoundedQueue } from './bounded-event-queue.js';
import { checkFrame, frameViolations } from './channel-frame-check.fixture.js';

vi.mock('./conversation-history.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./conversation-history.js')>();
  return {
    ...original,
    historyFrames: (...args: Parameters<typeof original.historyFrames>) => {
      const frames = original.historyFrames(...args);
      for (const frame of frames) checkFrame('historyFrames', frame);
      return frames;
    },
    historyPage: (...args: Parameters<typeof original.historyPage>) => {
      const page = original.historyPage(...args);
      for (const frame of page.events) checkFrame('historyPage', frame);
      return page;
    },
  };
});

// 在進佇列的那一刻同步檢查：包 `subscribe` 交出的迭代器會多出幾個 microtask，`whenIdle` 之後立刻斷言的測試就看不到還沒抽的框。
const { push, seed } = BoundedQueue.prototype;
BoundedQueue.prototype.push = function tappedPush(this: BoundedQueue<unknown>, item, bytes) {
  checkFrame('下行佇列', item);
  return push.call(this, item, bytes);
};
BoundedQueue.prototype.seed = function tappedSeed(this: BoundedQueue<unknown>, item, bytes) {
  checkFrame('開線補送', item);
  seed.call(this, item, bytes);
};

afterEach(() => {
  const found = frameViolations.splice(0);
  expect(found, '有框不照 channel-schema.ts／custom-frame-schema.ts 的宣告').toEqual([]);
});
