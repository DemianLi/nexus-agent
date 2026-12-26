import type { SessionEvent } from '@nexus/core';
import { THREAD_EVENTS_PAGE_MAX } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { threadEventsPage } from './thread-events-page.js';

const event = (seq: number): SessionEvent =>
  ({ type: 'tool/result', seq, time: seq, data: { seq } }) as unknown as SessionEvent;

describe('threadEventsPage', () => {
  it('上千筆：limit 超過上限照上限切，next 接得上', () => {
    const events = Array.from({ length: 1200 }, (_, seq) => event(seq));
    const first = threadEventsPage(events, 0, 100_000);
    expect(first.events).toHaveLength(THREAD_EVENTS_PAGE_MAX);
    expect(first.next).toBe(THREAD_EVENTS_PAGE_MAX);
    const last = threadEventsPage(events, 1000, 500);
    expect(last.events.map((each) => each.seq)).toEqual(
      Array.from({ length: 200 }, (_, index) => 1000 + index),
    );
    expect(last.next).toBeNull();
  });

  it('seq 不等於陣列位置也照 seq 取；事件原樣', () => {
    const events = [event(3), event(7), event(8), event(20)];
    expect(threadEventsPage(events, 5, 2)).toEqual({ events: [events[1], events[2]], next: 20 });
    expect(threadEventsPage(events, 21, 2)).toEqual({ events: [], next: null });
    expect(threadEventsPage(events, 0, 4)).toEqual({ events, next: null });
  });
});
