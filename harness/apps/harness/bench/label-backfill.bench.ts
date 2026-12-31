/**
 * 補貼標籤（[#4657](https://github.com/DemianLi/nexus-agent/issues/4657)）時，使用者看見第一個字的時間：沒在補與補貼中輪流量，比中位數。
 * 積著 {@link BACKLOG} 題沒有標籤，名額是出廠的 1。最後確認新問的每一題都貼上了、補貼的也一題不少。
 *
 * 假端點量的是排隊與行程自己的負擔；真模型搶資源的影響不在這裡。per-thread 要 `NEXUS_SUPERVISOR_BIN`，沒設就跳過。
 */

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { LABEL_BACKFILL_PATH, USAGE_STATS_PATH } from '@nexus/wire';
import type { LabelBackfillStatus, UsageStatsReady, WireClient } from '@nexus/wire';
import { describe, expect, it, vi } from 'vitest';

import { listenHttp, replyCompletion, sseChunk } from '../src/fake-openai.testkit.js';
import { fetchWithCookie } from '../src/fixtures.js';
import { projectKey } from '../src/jsonl-session-store.js';
import { drainTurn } from '../src/measure/ws-deflate.js';
import { SUPERVISOR, usePerThread } from '../src/per-thread.fixture.js';
import { LogScript, writeLog } from '../src/turn-stats/turn-stats.fixture.js';
import { TTFT_INCREASE_BUDGET_RATIO } from './budgets.js';

const BACKLOG = 200;
const PER_THREAD = 5;
const ROUNDS = 6;
const PER_ROUND = 8;
/** 主模型收到請求後多久吐第一個字；真模型至少這麼久。 */
const FIRST_TOKEN_MS = 200;
/** 一次分類多久。 */
const CLASSIFY_MS = 300;

const { start, clientOf, loginTo } = usePerThread();

async function endpoint() {
  let classifyMs = CLASSIFY_MS;
  const { baseUrl, close } = await listenHttp((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      if (Buffer.concat(chunks).toString('utf8').includes('Classify this turn:')) {
        const content = '{"topics":["policy"],"status":"answered"}';
        setTimeout(() => replyCompletion(response, { id: 'x', content }), classifyMs);
        return;
      }
      const chunk = (delta: object, finish: string | null): string =>
        sseChunk({ id: 'x' }, { choices: [{ index: 0, delta, finish_reason: finish }] });
      setTimeout(() => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(chunk({ role: 'assistant', content: '好' }, null));
        response.end(`${chunk({}, 'stop')}data: [DONE]\n\n`);
      }, FIRST_TOKEN_MS);
    });
  });
  return {
    baseUrl,
    close,
    hurry: () => {
      classifyMs = 0;
    },
  };
}

const median = (values: readonly number[]): number =>
  values.toSorted((a, b) => a - b)[values.length >> 1]!;

let conversations = 0;
async function sample(client: WireClient, into: number[]): Promise<void> {
  conversations += 1;
  const thread = `ttft-${String(conversations)}`;
  const events = await client.openEvents(thread);
  await client.runStart(thread, '暖身');
  await drainTurn(events);
  for (let index = 0; index < PER_ROUND; index += 1) {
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

describe.each(['single', 'per-thread'] as const)('%s', (mode) => {
  it.skipIf(SUPERVISOR === undefined)(
    `積著 ${String(BACKLOG)} 題邊補邊問：第一個字的中位數、每一題都貼得上`,
    async () => {
      const model = await endpoint();
      try {
        const rows =
          '- id: thread-title-llm\n  disabled: true\n- id: turn-label-llm\n  disabled: false\n';
        const seed = async (home: string): Promise<void> => {
          const cwd = dirname(dirname(home));
          const directory = join(home, 'sessions', projectKey(cwd));
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          for (let index = 0; index < BACKLOG / PER_THREAD; index += 1) {
            const script = new LogScript([], Date.now() - 86_400_000, `m${String(index)}`);
            for (let turn = 0; turn < PER_THREAD; turn += 1) script.wait(9).answered('舊的', '答');
            writeLog(directory, `old-${String(index)}`, script.events, { cwd });
          }
        };
        const running = await start([], rows, seed, [], {
          liveBaseUrl: model.baseUrl,
          single: mode === 'single',
          ...(mode === 'single' && { serveArgs: ['--process-model', 'single'] }),
        });
        const url = await running.loginUrl(1);
        const client = await clientOf(url);
        const fetch = fetchWithCookie(await loginTo(url));
        const send = async <T>(path: string, body?: unknown): Promise<T> => {
          const response = await fetch(new URL(path, `${new URL(url).origin}/`), {
            method: body === undefined ? 'GET' : 'POST',
            headers: { 'content-type': 'application/json' },
            ...(body !== undefined && { body: JSON.stringify(body) }),
          });
          return (await response.json()) as T;
        };
        const cutoff = Date.now() - 3_600_000;
        const begin = () =>
          vi.waitFor(
            async () => {
              const status = await send<LabelBackfillStatus>(LABEL_BACKFILL_PATH, {
                action: 'start',
                askedBefore: cutoff,
                expected: BACKLOG,
              });
              expect(status.job?.state).toBe('running');
              return status.job!.id;
            },
            { timeout: 20_000, interval: 50 },
          );
        const idle: number[] = [];
        const busy: number[] = [];
        for (let round = 0; round < ROUNDS; round += 1) {
          await sample(client, idle);
          const id = await begin();
          await sample(client, busy);
          const { job } = await send<LabelBackfillStatus>(LABEL_BACKFILL_PATH);
          // 量的期間一直在補，不是早就做完了。
          expect(job).toMatchObject({ id, state: 'running' });
          await send(LABEL_BACKFILL_PATH, { action: 'stop', id });
        }
        const [before, during] = [median(idle), median(busy)];
        console.log(
          `[${mode}] 第一個字的中位數：沒在補 ${before.toFixed(1)} ms、補貼中 ${during.toFixed(1)} ms（${((during / before - 1) * 100).toFixed(1)}%），各 ${String(idle.length)} 次`,
        );
        model.hurry();
        await begin();
        await vi.waitFor(
          async () => {
            const { job } = await send<LabelBackfillStatus>(LABEL_BACKFILL_PATH);
            expect(job?.state).toBe('done');
          },
          { timeout: 120_000, interval: 100 },
        );
        const asked = ROUNDS * 2 * (PER_ROUND + 1);
        await vi.waitFor(
          async () => {
            const stats = await send<UsageStatsReady>(USAGE_STATS_PATH);
            expect([stats.turns, stats.unlabeledTurns]).toEqual([BACKLOG + asked, 0]);
          },
          { timeout: 20_000, interval: 100 },
        );
        expect(during).toBeLessThanOrEqual(before * (1 + TTFT_INCREASE_BUDGET_RATIO));
      } finally {
        await model.close({ closeAllConnections: true });
      }
    },
  );
});
