/**
 * 測試用：把 core 的跨筆關係檢查（`createSessionRelationshipChecker`）掛到一張會話註冊表的每一份日誌上。
 *
 * 沒有執行期檢查；寫方寫壞的日誌要到下次讀盤才拒開，所以走真組裝的測試自己掛這一份，在寫的當下就量。
 */

import { createSessionRelationshipChecker } from '@nexus/core';
import type { SessionEvent, SessionRegistry } from '@nexus/core';

/** 一份已經寫好的日誌（讀回來的也行）從頭驗一次，回違規訊息。 */
export function relationshipViolations(events: readonly SessionEvent[]): string[] {
  const checker = createSessionRelationshipChecker();
  return events.flatMap((event) => checker.accept(event).map((violation) => violation.message));
}

/**
 * 每一份日誌（含之後才開的子代理那份）各一份檢查狀態：先重播已經有的事件，再訂閱後續。
 *
 * @param sessions - 要看的註冊表。
 * @param violations - 違規訊息收到這裡。
 * @returns 退訂。
 */
export function watchSessionRelationships(
  sessions: SessionRegistry,
  violations: string[],
): () => void {
  const unsubscribers: (() => void)[] = [];
  const stop = sessions.observe(({ log }) => {
    const checker = createSessionRelationshipChecker();
    const accept = (event: SessionEvent): void => {
      violations.push(...checker.accept(event).map((violation) => violation.message));
    };
    log.events.forEach(accept);
    unsubscribers.push(log.subscribe(accept));
  });
  return () => {
    stop();
    for (const unsubscribe of unsubscribers) unsubscribe();
  };
}
