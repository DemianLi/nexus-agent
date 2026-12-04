import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import {
  DEFAULT_PERSISTENCE_WINDOW_MS,
  SESSION_LOG_FORMAT_VERSION,
  SessionLog,
  SessionPersistenceCoordinator,
} from '@nexus/core';
import type { SessionStore, StoredSession } from '@nexus/core';

import { percentile } from './host-kill-stats.js';

export interface DurabilityWorkload {
  readonly steps: number;
  readonly eventsPerBurst: number;
  readonly payloadBytes: number;
  readonly gapMs: number;
  readonly idleMs: number;
}

export interface LatencyStats {
  readonly n: number;
  readonly p50: number;
  readonly p99: number;
  readonly max: number;
}

export interface DurabilityResult {
  readonly sessionId: string;
  readonly appended: number;
  readonly unconfirmed: number;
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
 * 延遲的終點含那一批之後的 `flush()`：`StoredSession` 的契約只在 `flush` 承諾耐久，`append` resolve 只代表接受。
 */
export async function measureDurability(options: {
  readonly store: SessionStore;
  readonly workload: DurabilityWorkload;
}): Promise<DurabilityResult> {
  const { store, workload } = options;
  if (workload.idleMs <= DEFAULT_PERSISTENCE_WINDOW_MS) {
    throw new Error(`idleMs 要大於批次窗口 ${DEFAULT_PERSISTENCE_WINDOW_MS}：${workload.idleMs}`);
  }
  const sessionId = `measure-${randomUUID()}`;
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
      await stored.flush();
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
  const system = 'x'.repeat(workload.payloadBytes);
  let appended = 0;
  const burst = async (): Promise<void> => {
    for (let i = 0; i < workload.eventsPerBurst; i += 1) {
      appendedAt.set(log.length, performance.now());
      log.append('request/system', { system, reason: 'change' });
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
    sessionId,
    appended,
    unconfirmed: appendedAt.size,
    batches,
    appendToDurableMs: stats(latencies),
    barrierWaitMs: stats(barriers),
  };
}
