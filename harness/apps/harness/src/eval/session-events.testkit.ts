/** `session-scan.test.ts` 與 `session-draft.test.ts` 共用的事件手寫 helper。 */

import type { SessionEvent } from '@nexus/core';

/** 一顆手寫的事件：種類與酬載。種類刻意是 `string`，認不得的那條要寫得出來。 */
export type Entry = readonly [type: string, data: Record<string, unknown>];

/** 排好 `seq` 的一份日誌。 */
export function events(entries: readonly Entry[]): SessionEvent[] {
  return entries.map(
    ([type, data], seq) => ({ type, seq, time: seq, data }) as unknown as SessionEvent,
  );
}

let nextCall = 0;
/** 還沒用過的 `callId`。 */
export const nextCallId = (): string => `c${nextCall++}`;

/** 一次呼叫，`callId` 每次新的。 */
export function call(name: string, args: Record<string, unknown>, callId = nextCallId()): Entry {
  return ['tool/call', { callId, name, arguments: JSON.stringify(args) }];
}

/** 同一個工具同一份參數，叫 n 次。 */
export function same(n: number, name = 'grep'): Entry[] {
  return Array.from({ length: n }, () => call(name, { pattern: 'x' }));
}
