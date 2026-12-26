/**
 * 會話列表：{@link SESSIONS} 份真的會話日誌，量起動後第一次 `GET /threads`（含等索引建好），與之後的 p50。
 *
 * 日誌經 serve 寫出一份再複製，不手寫：手寫的會跟寫入器的格式走岔。
 */

import { cp, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { WireClient } from '@nexus/wire';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { serveClient } from '../src/fixtures.js';
import { drainTurn } from '../src/measure/ws-deflate.js';
import { startBenchServe } from './bench-serve.js';
import type { BenchServe } from './bench-serve.js';
import { FIRST_LIST_BUDGET_MS, LIST_P50_BUDGET_MS } from './budgets.js';

const SESSIONS = 200;
const REPEATS = 50;
const SEED = 'bench-seed';
/** 調到一份日誌約 100 KB。 */
const TURNS = 6;
const REPLY = '依來文所詢，本案須先辦理公開評選並簽報機關首長核准。'.repeat(85);
const LOG_BYTES = { min: 90_000, max: 130_000 } as const;

/** 經 serve 寫出一份日誌、複製成 {@link SESSIONS} 份，回傳其中一份的大小。 */
async function writeSessions(dir: string, logs: string): Promise<number> {
  const serve = await startBenchServe({
    dir,
    reply: REPLY,
    turns: TURNS,
    args: ['--session-log', logs],
  });
  try {
    const client = await serveClient(serve);
    const events = await client.openEvents(SEED);
    for (let turn = 0; turn < TURNS; turn += 1) {
      await client.runStart(SEED, `第 ${String(turn)} 輪`);
      await drainTurn(events);
    }
    await events.return(undefined);
  } finally {
    await serve.close();
  }
  const [project] = await readdir(logs);
  const root = join(logs, project!);
  const seed = join(root, SEED);
  const files = (await readdir(seed)).filter((name) => name.endsWith('.jsonl'));
  if (files.length !== 1) throw new Error(`種子會話應該有一份日誌：${files.join('、')}`);
  const file = files[0]!;
  const log = await readFile(join(seed, file), 'utf8');
  for (let n = 0; n < SESSIONS; n += 1) {
    const id = `bench-${String(n).padStart(3, '0')}`;
    await cp(seed, join(root, id), { recursive: true });
    await writeFile(join(root, id, file), log.replaceAll(SEED, id), 'utf8');
  }
  const { size } = await stat(join(seed, file));
  for (const name of await readdir(root)) {
    if (name.startsWith(SEED)) await rm(join(root, name), { recursive: true, force: true });
  }
  return size;
}

async function timedList(client: WireClient): Promise<void> {
  const outcome = await client.listThreads();
  if (outcome.kind !== 'ok') throw new Error(`列表被拒：${outcome.message}`);
  if (outcome.result.items.length !== SESSIONS) {
    throw new Error(
      `列表應該有 ${String(SESSIONS)} 條，實際 ${String(outcome.result.items.length)} 條`,
    );
  }
}

describe('會話列表', () => {
  let dir: string;
  let serve: BenchServe | undefined;
  let firstMs: number;
  let p50Ms: number;
  let logBytes: number;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'nexus-bench-list-'));
    const logs = join(dir, 'sessions');
    const bytes = await writeSessions(dir, logs);
    logBytes = bytes;
    if (bytes < LOG_BYTES.min || bytes > LOG_BYTES.max) {
      throw new Error(`一份日誌 ${String(bytes)} 位元組，不在約 100 KB 的範圍`);
    }

    // 起點是看到起動網址，含登入：索引在 serve 起來時就開始建，從送出列表才計時會漏掉登入那段時間裡建掉的部分。
    serve = await startBenchServe({ dir, reply: REPLY, args: ['--session-log', logs] });
    const client = await serveClient(serve);
    await timedList(client);
    firstMs = performance.now() - serve.listeningAt;

    const times: number[] = [];
    for (let i = 0; i < REPEATS; i += 1) {
      const start = performance.now();
      await timedList(client);
      times.push(performance.now() - start);
    }
    times.sort((a, b) => a - b);
    p50Ms = times[Math.floor(times.length / 2)]!;
    await serve.sample();
  }, 300_000);

  afterAll(async () => {
    await serve?.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('起動後第一次列表', () => {
    console.log(
      `起動後第一次列表：${firstMs.toFixed(0)} ms（預算 ${String(FIRST_LIST_BUDGET_MS)} ms；${String(SESSIONS)} 份、每份 ${String(logBytes)} 位元組）`,
    );
    expect(firstMs).toBeLessThanOrEqual(FIRST_LIST_BUDGET_MS);
  });

  it('索引建好之後的 p50', () => {
    console.log(
      `列表 p50：${p50Ms.toFixed(2)} ms（預算 ${String(LIST_P50_BUDGET_MS)} ms；${String(REPEATS)} 次）`,
    );
    expect(p50Ms).toBeLessThanOrEqual(LIST_P50_BUDGET_MS);
  });
});
