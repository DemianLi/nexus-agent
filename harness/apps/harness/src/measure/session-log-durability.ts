/**
 * 會話日誌「`append` 到落盤確認」的延遲（[#2571](https://github.com/DemianLi/nexus-agent/issues/2571)）：寫入者換掉的前後用同一支量。
 *
 * 起點是呼叫 `SessionLog.append` 之前，終點是帶著那一顆的那一批 `StoredSession.append` resolve（JSONL 後端是寫完加 `fsync`
 * 之後才 resolve）。批次窗口因此算在延遲裡。另量屏障（協調器的 `flush()`）讓呼叫端等多久。
 *
 * 收批與寫入走產品的 `SessionPersistenceCoordinator` 與交進來的 `SessionStore`；換寫入者時換 store。負載是固定的合成節奏：
 * 每一步一串帶間隔的事件、一次屏障、再一串不等屏障的事件，然後閒到窗口自己排空。
 *
 * @module
 */

import { performance } from 'node:perf_hooks';

import { SESSION_LOG_FORMAT_VERSION, SessionLog, SessionPersistenceCoordinator } from '@nexus/core';
import type { SessionStore, StoredSession } from '@nexus/core';

import { percentile } from './host-kill-stats.js';

export interface DurabilityWorkload {
  readonly steps: number;
  /** 每一步屏障之前、之後各發幾顆。 */
  readonly eventsPerBurst: number;
  readonly payloadBytes: number;
  /** 同一串裡兩顆之間隔多久（毫秒）。 */
  readonly gapMs: number;
  /** 每一步結尾閒多久（毫秒），要長過批次窗口。 */
  readonly idleMs: number;
}

export interface LatencyStats {
  readonly n: number;
  readonly p50: number;
  readonly p99: number;
  readonly max: number;
}

export interface DurabilityResult {
  readonly appended: number;
  /** 沒等到落盤確認的顆數；量得完整時是 0。 */
  readonly unconfirmed: number;
  /** 後端收到幾批。 */
  readonly batches: number;
  readonly appendToDurableMs: LatencyStats;
  readonly barrierWaitMs: LatencyStats;
}

function stats(xs: readonly number[]): LatencyStats {
  return {
    n: xs.length,
    p50: percentile(xs, 50),
    p99: percentile(xs, 99),
    max: xs.length === 0 ? Number.NaN : Math.max(...xs),
  };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 跑一份負載。寫入被拒時讓錯誤往外拋，不回一份缺了樣本的結果。
 *
 * @param options - `store` 是要量的後端；`sessionId` 在那個後端上還沒建過。
 * @returns 兩組延遲與批數。
 */
export async function measureDurability(options: {
  readonly store: SessionStore;
  readonly sessionId: string;
  readonly workload: DurabilityWorkload;
}): Promise<DurabilityResult> {
  const { store, sessionId, workload } = options;
  const stored = store.create({
    version: SESSION_LOG_FORMAT_VERSION,
    id: sessionId,
    createdAt: Date.now(),
  });
  const appendedAt = new Map<number, number>();
  const latencies: number[] = [];
  let batches = 0;
  const timed: StoredSession = {
    append: async (events) => {
      await stored.append(events);
      const confirmed = performance.now();
      batches += 1;
      for (const event of events) {
        const started = appendedAt.get(event.seq);
        if (started === undefined) continue;
        appendedAt.delete(event.seq);
        latencies.push(confirmed - started);
      }
    },
    flush: () => stored.flush(),
    close: () => stored.close(),
  };
  const log = new SessionLog(sessionId);
  const coordinator = new SessionPersistenceCoordinator({ log, stored: timed });
  const payload = 'x'.repeat(workload.payloadBytes);
  let appended = 0;
  const burst = async (): Promise<void> => {
    for (let i = 0; i < workload.eventsPerBurst; i += 1) {
      appendedAt.set(log.length, performance.now());
      // 寫入端只看位元組與 seq，事件種類不影響量到的東西；用一種可忽略的假種類，不必湊各種資料規則。
      log.append('measure/payload' as never, { payload } as never, { ignorable: true });
      appended += 1;
      await sleep(workload.gapMs);
    }
  };
  const barriers: number[] = [];
  try {
    for (let step = 0; step < workload.steps; step += 1) {
      await burst();
      const started = performance.now();
      await coordinator.flush();
      barriers.push(performance.now() - started);
      await burst();
      await sleep(workload.idleMs);
    }
  } finally {
    await coordinator.dispose();
  }
  return {
    appended,
    unconfirmed: appendedAt.size,
    batches,
    appendToDurableMs: stats(latencies),
    barrierWaitMs: stats(barriers),
  };
}
