import type { SessionEvent } from '@nexus/core';

import { percentile } from './host-kill-stats.js';

/** 同值於 `native/sandbox-spawner/host/src/pair_protocol.rs` 的 `MAX_CHUNK_BYTES`。 */
export const PAIR_MAX_CHUNK_BYTES = 128 * 1024;
/** 同值於 `native/sandbox-spawner/host/src/pair_protocol.rs` 的 `MAX_FRAME`；`host_protocol.rs` 有另一個同名常數，值不同。 */
export const PAIR_MAX_FRAME_BYTES = 1024 * 1024;

export interface ByteStats {
  readonly n: number;
  readonly p50: number;
  readonly p99: number;
  readonly max: number;
  readonly over: readonly { readonly limit: number; readonly count: number }[];
}

export function eventLineBytes(event: SessionEvent): number {
  return Buffer.byteLength(JSON.stringify(event)) + 1;
}

function byteStats(sizes: readonly number[]): ByteStats {
  return {
    n: sizes.length,
    p50: percentile(sizes, 50),
    p99: percentile(sizes, 99),
    max: sizes.reduce((max, size) => Math.max(max, size), 0),
    over: [PAIR_MAX_CHUNK_BYTES, PAIR_MAX_FRAME_BYTES].map((limit) => ({
      limit,
      count: sizes.filter((size) => size > limit).length,
    })),
  };
}

export function summarizeEventBytes(events: Iterable<SessionEvent>): {
  readonly all: ByteStats;
  readonly byType: readonly (readonly [string, ByteStats])[];
} {
  const all: number[] = [];
  const byType = new Map<string, number[]>();
  for (const event of events) {
    const size = eventLineBytes(event);
    all.push(size);
    const sizes = byType.get(event.type);
    if (sizes === undefined) byType.set(event.type, [size]);
    else sizes.push(size);
  }
  return {
    all: byteStats(all),
    byType: [...byType]
      .map(([type, sizes]) => [type, byteStats(sizes)] as const)
      .sort(([, a], [, b]) => b.max - a.max),
  };
}
