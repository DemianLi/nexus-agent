/**
 * 既有會話日誌裡單顆事件佔多少位元組（[#2571](https://github.com/DemianLi/nexus-agent/issues/2571)）：定單顆事件上限與橋的單框上限要看的分佈。
 *
 * 位元組照落盤的算法：`JSON.stringify(event)` 的 UTF-8 長度加一個換行。結果只有事件種類與數字，不帶內容、id 與路徑。
 *
 * @module
 */

import type { SessionEvent } from '@nexus/core';

import { percentile } from './host-kill-stats.js';

/** 報「超過幾顆」的幾條線；後兩條是橋的一塊與一框（`pair_protocol.rs`）。 */
export const BYTE_THRESHOLDS = [16 * 1024, 128 * 1024, 1024 * 1024] as const;

export interface ByteStats {
  readonly n: number;
  readonly p50: number;
  readonly p99: number;
  readonly max: number;
  /** 照 {@link BYTE_THRESHOLDS} 的順序，各有幾顆超過。 */
  readonly over: readonly number[];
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
    over: BYTE_THRESHOLDS.map((limit) => sizes.filter((size) => size > limit).length),
  };
}

/**
 * @param events - 要算的事件，順序不拘。
 * @returns 全部合起來的一格，與每一種事件各一格（照最大值由大到小）。
 */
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
