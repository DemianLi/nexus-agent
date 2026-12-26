/**
 * 每條 thread 常駐多少記憶體、撤出後還剩多少。同一台 serve、同一批 thread，兩個數字。
 *
 * 量的是「一個暖好的行程裡多一條對話」：agent 的組裝加一輪的內容。出貨是每條對話一個行程，那個總成本不在這裡。
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { Event, WireClient } from '@nexus/wire';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { serveClient } from '../src/fixtures.js';
import { drainTurn } from '../src/measure/ws-deflate.js';
import { startBenchServe } from './bench-serve.js';
import type { BenchServe, MemorySample } from './bench-serve.js';
import { EVICTION_RESIDUE_BUDGET_RATIO, RETAINED_PER_THREAD_BUDGET_BYTES } from './budgets.js';

/** 撤完剩下的那一塊大致固定、不隨條數變，比例因此跟 N 有關：改 N 要重定預算。 */
const THREADS = 20;
const WARMUP_THREADS = 3;
/** 要比「開完 {@link THREADS} 條、量完」久，太短的話途中就有 thread 被撤。 */
const IDLE_EVICT_MS = 8_000;
const MiB = 2 ** 20;

const PATCH = `- id: thread-capacity
  config:
    idleEvictAfterMs: ${String(IDLE_EVICT_MS)}
- id: ops-endpoints
  config:
    metrics:
      enabled: true
`;

const used = (sample: MemorySample): number => sample.heapUsed + sample.external;
const mib = (bytes: number): string => `${(bytes / MiB).toFixed(2)} MiB`;

describe('thread 記憶體', () => {
  let dir: string;
  let serve: BenchServe | undefined;
  let baseline: MemorySample;
  let retained: MemorySample;
  let evicted: MemorySample;

  /** 行程裡佔名額的 thread：`live` 含建構中的，`closing` 是撤到一半的。 */
  async function threadGauges(): Promise<{ live: number; closing: number }> {
    const token = (await readFile(join(serve!.home, 'metrics-token'), 'utf8')).trim();
    const response = await fetch(new URL('metrics', `${serve!.url}/`), {
      headers: { authorization: `Bearer ${token}` },
    });
    const body = await response.text();
    const gauge = (name: string): number => {
      const found = new RegExp(`^${name} (\\d+)$`, 'm').exec(body);
      if (found === null) throw new Error(`/metrics 沒有 ${name}（${response.status}）：${body}`);
      return Number(found[1]);
    };
    return { live: gauge('nexus_threads'), closing: gauge('nexus_threads_closing') };
  }

  /** 開 `count` 條、各說一輪。下行全部開到最後才一起關：掛著下行的 thread 不會被撤。 */
  async function openThreads(
    client: WireClient,
    prefix: string,
    count: number,
  ): Promise<() => Promise<void>> {
    const downlinks = new AbortController();
    const streams: AsyncIterator<Event>[] = [];
    for (let n = 0; n < count; n += 1) {
      const stream = await client.openEvents(`${prefix}-${String(n)}`, {
        signal: downlinks.signal,
      });
      streams.push(stream);
      await client.runStart(`${prefix}-${String(n)}`, '量一下');
      await drainTurn(stream);
    }
    return async () => {
      // 中止請求才會讓 server 看到下行走了；只 `return()` 迭代器，連線還掛著。
      downlinks.abort();
      await Promise.all(
        streams.map((stream) => stream.return?.(undefined)?.catch(() => undefined)),
      );
    };
  }

  async function allEvicted(): Promise<void> {
    const deadline = Date.now() + IDLE_EVICT_MS * 6;
    for (;;) {
      const { live, closing } = await threadGauges();
      if (live === 0 && closing === 0) return;
      if (Date.now() > deadline) {
        throw new Error(`thread 沒撤完：還有 ${String(live)} 條、撤到一半 ${String(closing)} 條`);
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nexus-bench-memory-'));
    serve = await startBenchServe({ dir, reply: '好。', patch: PATCH });
    const client = await serveClient(serve);

    // 第一條 thread 帶一次性的載入，不先暖機、撤乾淨，它們會算進增量。
    await (
      await openThreads(client, 'warmup', WARMUP_THREADS)
    )();
    await allEvicted();
    baseline = await serve.sample();

    const closeStreams = await openThreads(client, 'bench', THREADS);
    await closeStreams();
    retained = await serve.sample();
    const resident = await threadGauges();
    if (resident.live !== THREADS || resident.closing !== 0) {
      throw new Error(
        `量常駐時應該有 ${String(THREADS)} 條在行程裡，實際 ${String(resident.live)} 條、撤到一半 ${String(resident.closing)} 條`,
      );
    }
    await allEvicted();
    evicted = await serve.sample();
    console.log(`暖機後的基線 heapUsed＋external：${mib(used(baseline))}（只印，沒有預算）`);
  }, 300_000);

  afterAll(async () => {
    await serve?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('每條 thread 常駐', () => {
    const perThread = (used(retained) - used(baseline)) / THREADS;
    console.log(
      `每條 thread 常駐：${mib(perThread)}（預算 ${mib(RETAINED_PER_THREAD_BUDGET_BYTES)}，N=${String(THREADS)}）`,
    );
    expect(perThread).toBeGreaterThan(0);
    expect(perThread).toBeLessThanOrEqual(RETAINED_PER_THREAD_BUDGET_BYTES);
  });

  it('逐出回收', () => {
    const grown = used(retained) - used(baseline);
    const residue = (used(evicted) - used(baseline)) / grown;
    console.log(
      `逐出回收：撤完還剩增量的 ${(residue * 100).toFixed(1)}%（預算 ${(EVICTION_RESIDUE_BUDGET_RATIO * 100).toFixed(1)}%）`,
    );
    expect(grown).toBeGreaterThan(0);
    expect(residue).toBeLessThanOrEqual(EVICTION_RESIDUE_BUDGET_RATIO);
  });
});
