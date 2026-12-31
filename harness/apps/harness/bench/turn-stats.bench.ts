/**
 * 統計表（[#3951](https://github.com/DemianLi/nexus-agent/issues/3951)）：{@link CONVERSATIONS} 條、每條約 1 MB 的日誌，量
 *
 * 1. 第一次整理、重啟後整理各要多久，準備好之後各種查詢多久回第一批。查詢一律算進「有一條對話不回應」等滿的落盤時限；
 * 2. 另一條對話看見第一個字的時間：閒著、正在整理、連續查詢三種輪流量，比中位數。
 *
 * per-thread 那一組要 `NEXUS_SUPERVISOR_BIN`（旁邊要有 `nexus-host`），沒設就跳過。
 *
 * 日誌分兩種形狀：`tools` 的大小幾乎都是工具結果（常見的），`text` 全是回答的文字（關鍵字要掃的最多，最壞的）。
 */

import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import type { WireClient } from '@nexus/wire';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { listenHttp, sseChunk } from '../src/fake-openai.testkit.js';
import { serveClient } from '../src/fixtures.js';
import { HARNESS_HOME_ENV } from '../src/harness-home.js';
import { projectKey, sessionPathsIn } from '../src/jsonl-session-store.js';
import { liveModelPatch } from '../src/log-derived-history.fixture.js';
import { LIVE_API_KEY_ENV } from '../src/live-model.js';
import { drainTurn } from '../src/measure/ws-deflate.js';
import { SUPERVISOR, usePerThread } from '../src/per-thread.fixture.js';
import { runServe } from '../src/serve-run.js';
import type { RunningServe } from '../src/serve-run.js';
import { askProbe, LogScript, probeArgs, writeLog } from '../src/turn-stats/turn-stats.fixture.js';
import { STATS_FLUSH_TIMEOUT_MS, TurnStatsService } from '../src/turn-stats/turn-stats.js';
import type { TurnStats, TurnStatsQuery } from '../src/turn-stats/turn-stats-query.js';
import { QUERY_BUDGET_MS, TTFT_INCREASE_BUDGET_RATIO } from './budgets.js';

const CONVERSATIONS = 1_000;
const TURNS = 10;
const TURN_BYTES = 100_000;
const REPEATS = 7;
/** 每一種情況量幾次第一個字；分成幾輪輪流量，機器忽快忽慢時三種受的影響一樣。 */
const TTFT_ROUNDS = 6;
const TTFT_PER_ROUND = 8;
/** 假端點收到請求後多久吐第一個字。真模型至少這麼久，量的是整體感受到的變化；0 的那一組看純粹多了幾毫秒。 */
const MODEL_DELAYS_MS = [0, 200];

const CHARS =
  '的一是在不了有和人這中大為上個國我以要他時來用們生到作地於出就分對成會可主發年動同工也能';
const POOL = Array.from(
  { length: 200_000 },
  (_, at) => CHARS[(at * at + (at >> 3)) % CHARS.length],
).join('');
/** 一段中文，`seed` 不同就從池子的不同地方截。 */
const text = (seed: number, bytes: number): string => {
  const length = Math.floor(bytes / 3);
  const from = (seed * 7_919) % (POOL.length - length);
  return POOL.slice(from, from + length);
};

function fill(directory: string, cwd: string, shape: 'tools' | 'text'): number {
  for (let index = 0; index < CONVERSATIONS; index += 1) {
    const script = new LogScript([], Date.now() - index * 60_000 * 30, `m${String(index)}`);
    for (let turn = 0; turn < TURNS; turn += 1) {
      const seq = script.ask(`第 ${String(index)}-${String(turn)} 題 ${text(index + turn, 90)}`);
      if (shape === 'tools') {
        script.add('tool/call', { callId: 'c', name: 'read_file', arguments: '{}' });
        script.add('tool/result', {
          callId: 'c',
          isError: false,
          message: {
            type: 'tool',
            data: { content: text(index * turn, TURN_BYTES - 3_000), tool_call_id: 'c' },
          },
        });
      }
      script.reply(text(index * 31 + turn, shape === 'tools' ? 2_000 : TURN_BYTES), 900);
      script.end();
      script.label(seq, [['policy', 'data', 'document'][index % 3]!], 'answered');
      script.wait(1000);
    }
    if (index === 700) script.answered('獨一無二的命中', '答');
    writeLog(directory, `bench-${String(index)}`, script.events, {
      cwd,
      owner: { userId: `u${String(index % 40)}` },
    });
  }
  return statSync(sessionPathsIn(directory, 'bench-1').log).size;
}

const median = (values: readonly number[]): number =>
  [...values].sort((a, b) => a - b)[values.length >> 1]!;
const ms = (value: number): string => `${value.toFixed(0)} ms`;

async function untilReady(stats: TurnStats): Promise<number> {
  const started = performance.now();
  for (;;) {
    const result = await stats.query({ filter: {} });
    if (result.state === 'ready') return performance.now() - started;
    if (result.state === 'unavailable') throw new Error(result.reason);
    await sleep(20);
  }
}

/** 假端點：收到請求後過 `delayMs` 才吐第一個字。 */
function modelEndpoint(delayMs: number): ReturnType<typeof listenHttp> {
  return listenHttp((request, response) => {
    request.resume();
    request.on('end', () => {
      const chunk = (delta: object, finish: string | null): string =>
        sseChunk({ id: 'x' }, { choices: [{ index: 0, delta, finish_reason: finish }] });
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(chunk({ role: 'assistant', content: '好' }, null));
        response.write(chunk({}, 'stop'));
        response.end('data: [DONE]\n\n');
      }, delayMs);
    });
  });
}

let conversations = 0;

/** 新開一條對話暖身一題，再量幾次「送出到看見第一個字」。 */
async function sample(client: WireClient, into: number[]): Promise<void> {
  conversations += 1;
  const thread = `ttft-${String(conversations)}`;
  const events = await client.openEvents(thread);
  await client.runStart(thread, '暖身');
  await drainTurn(events);
  for (let index = 0; index < TTFT_PER_ROUND; index += 1) {
    const started = performance.now();
    await client.runStart(thread, '你好');
    for (;;) {
      const { value } = await events.next();
      const data = (value as { method?: string; params?: { data?: { event?: string } } }) ?? {};
      if (data.method === 'messages' && data.params?.data?.event === 'content-block-delta') break;
    }
    into.push(performance.now() - started);
    await drainTurn(events);
  }
  await events.return?.(undefined);
}

interface Samples {
  readonly idle: number[];
  readonly building: number[];
  readonly querying: number[];
  /** 對照：剛啟動、表已經整理好。 */
  readonly restarted?: number[];
}

const noSamples = (): Samples => ({ idle: [], building: [], querying: [] });

/** 印出來；`delayMs` 是 0 的只印不判：沒有模型立刻就回，那一組只看純粹多了幾毫秒，分母小、機器的雜訊就會超過預算。 */
function report(samples: Samples, delayMs: number): void {
  const idle = median(samples.idle);
  // 剛啟動時預熱的行程也在搶 CPU，那段時間量的要跟一樣剛啟動、但不必整理的比。
  const justStarted = samples.restarted === undefined ? idle : median(samples.restarted);
  for (const [name, values] of Object.entries(samples) as [string, number[]][]) {
    const at = median(values);
    const base = name === 'building' ? justStarted : idle;
    const increase = at / base - 1;
    console.log(
      `${name}：中位數 ${at.toFixed(1)} ms（比 ${base.toFixed(1)} ms 多 ${(increase * 100).toFixed(1)}%），${String(values.length)} 次`,
    );
    if (name !== 'restarted' && delayMs > 0)
      expect.soft(increase, name).toBeLessThan(TTFT_INCREASE_BUDGET_RATIO);
  }
}

describe.each(['tools', 'text'] as const)('日誌形狀 %s', (shape) => {
  let home: string;
  const cwd = process.cwd();
  const directory = (): string => join(home, 'sessions', projectKey(cwd));

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), 'nx-stats-bench-'));
    mkdirSync(home, { recursive: true });
    const size = fill(directory(), cwd, shape);
    console.log(`${shape}：${String(CONVERSATIONS)} 條，每條 ${(size / 1e6).toFixed(2)} MB`);
  }, 120_000);
  afterAll(() => rmSync(home, { recursive: true, force: true }));

  function service(): TurnStatsService {
    return new TurnStatsService({
      table: {
        file: join(home, 'turn-stats.sqlite'),
        sessionsDir: directory(),
        deletedDir: join(home, 'sessions-deleted', projectKey(cwd)),
        deletionsFile: join(home, 'thread-deletions.json'),
        projectKey: projectKey(cwd),
        cwd,
        timeZone: 'Asia/Taipei',
        title: { maxWords: 8, maxBytes: 80 },
      },
      timeZone: 'Asia/Taipei',
      threads: {
        flush: (timeoutMs) => sleep(timeoutMs, 1),
        running: () => [],
      },
      topics: async () => [],
      warn: (line) => console.log(line),
    });
  }

  it('整理與查詢', async () => {
    const first = service();
    first.start();
    console.log(`第一次整理：${ms(await untilReady(first))}`);
    await first.close();
    const stats = service();
    stats.start();
    console.log(`重啟後整理：${ms(await untilReady(stats))}`);
    console.log(`表 ${(statSync(join(home, 'turn-stats.sqlite')).size / 1e6).toFixed(0)} MB`);

    const queries: readonly (readonly [string, TurnStatsQuery])[] = [
      ['統計', { filter: {}, groupBy: ['topic', 'day'] }],
      ['關鍵字，沒命中', { filter: { keyword: '完全沒有這串字' }, firstConversations: 20 }],
      ['關鍵字，一題', { filter: { keyword: '獨一無二的命中' }, firstConversations: 20 }],
      ['關鍵字，兩個字', { filter: { keyword: '採購' }, firstConversations: 20 }],
      ['關鍵字，全部命中', { filter: { keyword: '題' }, firstConversations: 20 }],
    ];
    for (const [name, query] of queries) {
      const times: number[] = [];
      for (let repeat = 0; repeat < REPEATS; repeat += 1) {
        const started = performance.now();
        const result = await stats.query(query);
        times.push(performance.now() - started);
        if (result.state !== 'ready') throw new Error(result.state);
      }
      console.log(
        `${name}：最快 ${ms(Math.min(...times))}、中位數 ${ms(median(times))}、最慢 ${ms(Math.max(...times))}` +
          `（含等落盤 ${ms(STATS_FLUSH_TIMEOUT_MS)}）`,
      );
      expect.soft(Math.max(...times), name).toBeLessThan(QUERY_BUDGET_MS);
    }
    await stats.close();
  });

  it.each(MODEL_DELAYS_MS)('第一個字，模型 %i 毫秒才吐第一個字', async (delayMs) => {
    const endpoint = await modelEndpoint(delayMs);
    // 假 key，只送到上面那個 loopback 端點。
    vi.stubEnv(LIVE_API_KEY_ENV, 'nvapi-fake-for-loopback-only');
    const patch = join(home, 'live.patch.yml');
    writeFileSync(patch, liveModelPatch(endpoint.baseUrl, ''));
    const samples = noSamples();
    for (let round = 0; round < TTFT_ROUNDS; round += 1) {
      for (const suffix of ['', '-wal', '-shm']) {
        rmSync(join(home, `turn-stats.sqlite${suffix}`), { force: true });
      }
      const running = (await runServe({
        argv: ['--port', '0', '--live', '--patch', patch],
        log: () => {},
        env: { [HARNESS_HOME_ENV]: home },
      })) as RunningServe;
      try {
        const stats = running.turnStats!;
        const client = await serveClient(running);
        await sample(client, samples.building);
        expect((await stats.query({ filter: {} })).state, '量的時候還在整理').toBe('building');
        await untilReady(stats);
        await sample(client, samples.idle);
        let stop = false;
        const hammer = (async () => {
          while (!stop) await stats.query({ filter: { keyword: '採購' }, firstConversations: 20 });
        })();
        await sample(client, samples.querying);
        stop = true;
        await hammer;
      } finally {
        await running.close();
      }
    }
    vi.unstubAllEnvs();
    await endpoint.close({ closeAllConnections: true });

    report(samples, delayMs);
  });
});

/**
 * 出貨版的 per-thread：前台、每條對話與監督行程各是一個行程。`building` 緊接在啟動之後量，那時預熱的行程也在起，所以是偏高的一邊。
 * 查詢經測試探針送（`turn-stats-probe.mjs`）。
 */
describe.skipIf(SUPERVISOR === undefined)('per-thread', () => {
  const { start, clientOf } = usePerThread();

  it.each(MODEL_DELAYS_MS)('第一個字，模型 %i 毫秒才吐第一個字', async (delayMs) => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'nx-stats-pt-')));
    const home = join(dir, 'home', 'harness-home');
    const socket = join(dir, 's');
    const endpoint = await modelEndpoint(delayMs);
    const samples = { ...noSamples(), restarted: [] };
    const keyword: TurnStatsQuery = { filter: { keyword: '採購' }, firstConversations: 20 };
    try {
      fill(join(home, 'sessions', projectKey(dir)), dir, 'tools');
      for (let round = 0; round < TTFT_ROUNDS; round += 1) {
        for (const suffix of ['', '-wal', '-shm']) {
          rmSync(join(home, `turn-stats.sqlite${suffix}`), { force: true });
        }
        const boot = async () => {
          const running = await start([], '', undefined, [], {
            dir,
            liveBaseUrl: endpoint.baseUrl,
            nodeArgs: probeArgs(socket),
          });
          const stop = async (): Promise<void> => {
            const exited = new Promise((resolve) => running.child.once('exit', resolve));
            running.child.kill('SIGTERM');
            await exited;
          };
          return { client: await clientOf(await running.loginUrl(1)), stop };
        };
        const state = async () => (await askProbe(socket, { query: { filter: {} } })).state;
        const { client, stop } = await boot();
        await sample(client, samples.building);
        expect(await state(), '量的時候還在整理').toBe('building');
        while ((await state()) !== 'ready') await sleep(50);
        await sample(client, samples.idle);
        await askProbe(socket, { hammer: true, query: keyword });
        await sample(client, samples.querying);
        await askProbe(socket, { hammer: false });
        // 閒著的查詢前後都量，機器愈跑愈慢時不會全算到查詢頭上。
        await sample(client, samples.idle);
        await stop();
        const again = await boot();
        await sample(again.client, samples.restarted!);
        await again.stop();
      }
      report(samples, delayMs);
    } finally {
      await endpoint.close({ closeAllConnections: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
