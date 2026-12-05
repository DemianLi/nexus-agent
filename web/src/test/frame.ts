import type { Event } from '@nexus/wire';

let seq = 0;

/** 下一幀的序號從 `value` 起算。`seq` 不隨測試重置，要固定序號的測試自己設。 */
export function setSeq(value: number): void {
  seq = value;
}

/** 造一幀，序號取模組的 `seq` 再加一，`event_id` 跟著序號。 */
export function frame(method: string, namespace: readonly string[], data: unknown): Event {
  const current = seq++;
  return {
    type: 'event',
    seq: current,
    event_id: `t:${current}`,
    method,
    params: { namespace, timestamp: 0, data },
  } as Event;
}
