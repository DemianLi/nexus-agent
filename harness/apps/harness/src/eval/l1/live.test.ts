import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ambientCredentials } from '../../credentials.js';
import { createLiveModel, LIVE_API_KEY_ENV } from '../../live-model.js';
import { liveModelConfigSchema } from '../../settings/live-model.js';
import { L1_CASES } from './cases.js';
import { runL1Live } from './live.js';
import { formatBaseline, requestLine } from './report.js';
import { parseL1ResultFile, startL1ResultFile } from './run.js';
import type { L1Throttle } from './throttle.js';

const temporary: string[] = [];
let upstream: Server | undefined;
afterEach(async () => {
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
  upstream?.closeAllConnections();
  await new Promise<void>((resolve) =>
    upstream === undefined ? resolve() : upstream.close(() => resolve()),
  );
  upstream = undefined;
});

async function fakeUpstream(statusOf: (nth: number) => 200 | 429, retryAfter?: string) {
  const state = { posts: 0, arrivals: [] as number[] };
  upstream = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      state.posts += 1;
      state.arrivals.push(Date.now());
      if (statusOf(state.posts) === 429) {
        response.writeHead(429, {
          'content-type': 'application/json',
          ...(retryAfter === undefined ? {} : { 'retry-after': retryAfter }),
        });
        response.end(JSON.stringify({ error: { message: 'too many requests' } }));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          id: `chatcmpl-${state.posts}`,
          object: 'chat.completion',
          created: 1_790_000_000,
          model: 'fake',
          choices: [
            { index: 0, message: { role: 'assistant', content: '好' }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => upstream!.listen(0, '127.0.0.1', resolve));
  const { port } = upstream.address() as AddressInfo;
  return { url: `http://127.0.0.1:${String(port)}/v1`, state };
}

const config = liveModelConfigSchema.parse({
  retryPolicy: {
    mode: 'normal',
    maxRetries: 2,
    backoff: { initialDelayMs: 1, maxDelayMs: 5, jitterRatio: 0 },
  },
});
const credentials = ambientCredentials({ [LIVE_API_KEY_ENV]: 'nvapi-fake-for-loopback-only' });

interface RunExtras {
  readonly throttle?: L1Throttle;
  readonly sleep?: (ms: number) => Promise<void>;
}

async function run(
  url: string,
  approvedRequests: number,
  caseCount: number,
  extras: RunExtras = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'l1-live-'));
  temporary.push(dir);
  const cases = L1_CASES.slice(0, caseCount);
  const writer = startL1ResultFile(dir, {
    argv: [],
    dataset: { version: 'test', caseIds: cases.map((entry) => entry.id) },
    settings: {
      modelId: config.modelId,
      samples: 1,
      recursionLimit: 1,
      deadlineMs: 0,
      systemPromptVersion: 'test',
    },
    composition: { systemBytes: 0, toolBytes: 0 },
  });
  const outcome = await runL1Live({
    cases,
    samples: 1,
    approvedRequests,
    upstream: url,
    createModel: (baseUrl) => createLiveModel({ ...config, baseUrl }, undefined, credentials),
    writer,
    trial: { deadlineMs: 0 },
    ...extras,
  });
  return { outcome, result: parseL1ResultFile(readFileSync(writer.path, 'utf8')), cases };
}

describe('L1 出口請求數上限', () => {
  it('上限 N：第 N+1 個 POST 不轉出去，跑停在那一筆，footer 寫停在哪與實際 POST 數', async () => {
    const { url, state } = await fakeUpstream(() => 200);
    const { outcome, result, cases } = await run(url, 2, 4);
    expect(state.posts).toBe(2);
    expect(outcome).toMatchObject({ written: 3, sent: 2, stoppedAt: 3 });
    expect(result.requests).toMatchObject({ approved: 2, sent: 2, stoppedAt: 3 });
    expect(result.trials).toHaveLength(3);
    expect(result.trials.map((trial) => trial.caseId)).toEqual(
      cases.slice(0, 3).map((entry) => entry.id),
    );
    expect(result.complete).toBe(false);
    expect(requestLine(result)).toContain('出口實際送出 2 個 POST／核可 2');
    expect(requestLine(result)).toContain('第 3 筆');
  });

  it('被擋下的那一筆是資料損失（不進完成率），前面跑完的照算', async () => {
    const { url } = await fakeUpstream(() => 200);
    const { result } = await run(url, 2, 4);
    const last = result.trials.at(-1)!;
    expect(last.status).toBe('excluded');
    expect(last.pass).toBeNull();
    expect(last.failure?.message).toContain('請求數上限 2');
    expect(result.trials.slice(0, 2).every((trial) => trial.pass !== null)).toBe(true);
    expect(formatBaseline(result)).toContain('資料損失 1 次');
  });

  it('429 之後的重試各算一個 POST', async () => {
    const { url, state } = await fakeUpstream((nth) => (nth === 1 ? 429 : 200));
    const { outcome, result } = await run(url, 3, 4);
    expect(state.posts).toBe(3);
    expect(outcome.sent).toBe(3);
    expect(outcome.stoppedAt).toBe(3);
    expect(result.trials[0]?.pass).not.toBeNull();
    expect(result.requests).toMatchObject({ approved: 3, sent: 3, stoppedAt: 3 });
  });

  it('上限用不完：跑完所有題，沒有 stoppedAt，結果完整', async () => {
    const { url, state } = await fakeUpstream(() => 200);
    const { outcome, result } = await run(url, 10, 3);
    expect(state.posts).toBe(3);
    expect(outcome).toMatchObject({ written: 3, sent: 3, stoppedAt: undefined });
    expect(result.complete).toBe(true);
    expect(result.requests?.stoppedAt).toBeUndefined();
  });
});

describe('L1 節流與退避', () => {
  const LONG = '3600';
  const none = { minIntervalMs: 0, backoffInitialMs: 0, backoffMaxMs: 0 };

  it('兩個 POST 之間至少隔 minIntervalMs，等了多久記進 footer 與報告', async () => {
    const { url, state } = await fakeUpstream(() => 200);
    const { outcome, result } = await run(url, 10, 4, {
      throttle: { ...none, minIntervalMs: 400 },
    });
    expect(state.arrivals).toHaveLength(4);
    const gaps = state.arrivals.slice(1).map((at, i) => at - state.arrivals[i]!);
    for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(380);
    expect(outcome.throttle.intervalWaitedMs).toBeGreaterThan(0);
    expect(result.requests?.throttle).toEqual(outcome.throttle);
    expect(requestLine(result)).toContain('POST 間隔 400 毫秒');
  });

  it('一筆被 429 吃掉之後先暫停，連續被限加倍，成功一筆就歸零；被吃掉的不重跑', async () => {
    const { url, state } = await fakeUpstream((nth) => (nth <= 2 ? 429 : 200), LONG);
    const pauses: number[] = [];
    const { outcome, result, cases } = await run(url, 50, 4, {
      throttle: { minIntervalMs: 0, backoffInitialMs: 10, backoffMaxMs: 15 },
      sleep: (ms) => {
        pauses.push(ms);
        return Promise.resolve();
      },
    });
    expect(result.trials.slice(0, 2).map((trial) => trial.pass)).toEqual([null, null]);
    expect(pauses).toEqual([10, 15]);
    expect(outcome.throttle).toMatchObject({ pauses: 2, pausedMs: 25 });
    expect(result.trials.map((trial) => trial.caseId)).toEqual(cases.map((entry) => entry.id));
    expect(state.posts).toBe(outcome.sent);
    expect(result.requests?.throttle?.pauses).toBe(2);
  });

  it('資料損失之後接一筆成功，下一次被限從頭算', async () => {
    const { url } = await fakeUpstream((nth) => (nth <= 1 || nth === 3 ? 429 : 200), LONG);
    const pauses: number[] = [];
    await run(url, 50, 4, {
      throttle: { minIntervalMs: 0, backoffInitialMs: 10, backoffMaxMs: 100 },
      sleep: (ms) => {
        pauses.push(ms);
        return Promise.resolve();
      },
    });
    expect(pauses).toEqual([10, 10]);
  });

  it('節流與退避不改請求數：上限照舊硬擋，被上限停下的那一筆不再暫停', async () => {
    const { url, state } = await fakeUpstream(() => 429, LONG);
    const pauses: number[] = [];
    const { outcome } = await run(url, 2, 4, {
      throttle: { minIntervalMs: 5, backoffInitialMs: 10, backoffMaxMs: 100 },
      sleep: (ms) => {
        pauses.push(ms);
        return Promise.resolve();
      },
    });
    expect(state.posts).toBe(2);
    expect(outcome.sent).toBe(2);
    expect(outcome.stoppedAt).toBe(3);
    expect(pauses).toEqual([10, 20]);
  });
});
