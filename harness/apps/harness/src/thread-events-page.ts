import type { SessionEvent } from '@nexus/core';
import { THREAD_EVENTS_PAGE_MAX } from '@nexus/wire';
import type { ThreadEventsPage } from '@nexus/wire';

/**
 * `GET /threads/:id/events` 的一頁：`seq` 從 `from`（含）起、最多 `limit` 筆（超過 {@link THREAD_EVENTS_PAGE_MAX} 照上限），
 * 原樣。不假設 `seq` 等於陣列位置；後面還有事件時 `next` 是下一筆的 `seq`。
 */
export function threadEventsPage(
  events: readonly SessionEvent[],
  from: number,
  limit: number,
): ThreadEventsPage {
  const size = Math.min(limit, THREAD_EVENTS_PAGE_MAX);
  const page: SessionEvent[] = [];
  for (const event of events) {
    if (event.seq < from) continue;
    if (page.length === size) return { events: page, next: event.seq };
    page.push(event);
  }
  return { events: page, next: null };
}
