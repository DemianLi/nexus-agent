/**
 * 「串流中段失敗、整次重打」跑一輪的夾具：假的 SSE 端點 → `createLiveModel` → `createNexusAgent` → `ThreadPump`。
 * 兩個 loop 共用，所以 `assistant/attempt` 的位置與內容可以逐格對照。
 *
 * **零憑證**：對手方是本機的假端點；金鑰是假的，只為了過工廠的「缺 key 當場失敗」。
 */

import { setTimeout as delay } from 'node:timers/promises';
import { MemorySaver } from '@langchain/langgraph';
import type { SessionEvent, StreamRetryOptions } from '@nexus/core';
import type { Event } from '@nexus/wire';
import { vi } from 'vitest';
import { createNexusAgent } from './agent-factory.js';
import { createLiveModel } from './live-model.js';
import { liveModelConfigSchema } from './live-model-config.js';
import { ThreadPump } from './thread-pump.js';
import { listenHttp, sseChunk } from './fake-openai.testkit.js';

/** 不是這一條要考的逾時一律放到這麼寬，機器忙的時候它不會先到。 */
const UNRACED_TIMEOUT_MS = 20_000;

/** 模擬機器忙：每次請求各插一份的延遲，單位毫秒，沒給就是 0。 */
export interface RetryTiming {
  /** 端點收到請求後，晚多久才回應。 */
  readonly responseDelayMs?: number;
  /** 端點送出首事件後，停多久才送後面的。 */
  readonly firstEventGapMs?: number;
  /** 客戶端拿到回應後，晚多久才開始讀。 */
  readonly clientReadDelayMs?: number;
}

/** 第 n 次請求端點演哪一齣：`ok` 吐完整回覆；`task` 叫一次前景子代理；其餘吐兩個字（甲乙）之後各自失敗。 */
export type RetryAct = 'ok' | 'mid503' | 'cut' | 'stall' | 'task';

const chunk = (id: string, delta: Record<string, unknown>, finish: string | null = null): string =>
  sseChunk({ id }, { choices: [{ index: 0, delta, finish_reason: finish }] });

const envelope = (code: number): string =>
  `data: ${JSON.stringify({ error: { message: '上游出事了', type: 'upstream', code } })}\n\n`;

/**
 * 照劇本演的假 OpenAI 端點。劇本用完之後的請求一律演 `ok`。
 *
 * `cut` 等 `halfRead(n)` 兌現（第 n 段半截已到客戶端）才斷線：客戶端讀到之前就斷，排著還沒讀的
 * 位元組會跟著丟掉，那次呼叫就沒有半段可記。
 */
async function scriptedOpenAi(
  script: readonly RetryAct[],
  halfRead: (n: number) => Promise<void>,
  timing: RetryTiming,
) {
  let hits = 0;
  let halves = 0;
  const server = await listenHttp(async (req, res) => {
    const act = script[hits] ?? 'ok';
    hits += 1;
    const id = `chatcmpl-${hits}`;
    req.resume();
    await delay(timing.responseDelayMs ?? 0);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (act === 'task') {
      res.write(
        chunk(id, {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              index: 0,
              id: 'call_task',
              type: 'function',
              function: {
                name: 'task',
                arguments: JSON.stringify({
                  description: '回報一句話',
                  subagent_type: 'general-purpose',
                }),
              },
            },
          ],
        }),
      );
      res.write(chunk(id, {}, 'tool_calls'));
      res.end('data: [DONE]\n\n');
      return;
    }
    res.write(chunk(id, { role: 'assistant', content: '' }));
    await delay(timing.firstEventGapMs ?? 0);
    if (act === 'ok') {
      res.write(chunk(id, { content: '丙' }));
      res.write(chunk(id, { content: '丁' }));
      res.write(chunk(id, {}, 'stop'));
      res.end('data: [DONE]\n\n');
      return;
    }
    res.write(chunk(id, { content: '甲' }));
    res.write(chunk(id, { content: '乙' }));
    halves += 1;
    if (act === 'stall') return;
    if (act === 'cut') {
      void halfRead(halves).then(() => res.socket?.destroy());
      return;
    }
    setTimeout(() => {
      res.write(envelope(503));
      res.end('data: [DONE]\n\n');
    }, 30);
  });
  return {
    baseUrl: server.baseUrl,
    hits: () => hits,
    close: () => server.close({ closeAllConnections: true }),
  };
}

export interface RetryTurnOptions {
  readonly loop: 'native' | 'langgraph';
  /** 這幾種事件寫進 root 日誌時拋這個錯。 */
  readonly reject?: { readonly types: readonly string[]; readonly error: Error };
  readonly streamRetry?: StreamRetryOptions;
  readonly timing?: RetryTiming;
}

export const RETRY_BUDGET = { maxRetries: 2, initialDelayMs: 20 } as const;

/** 跑一輪，交回日誌（root 與子代理）、線上 frame、`submit` 拋出的東西與端點被打的次數。 */
export async function runRetryTurn(script: readonly RetryAct[], options: RetryTurnOptions) {
  // 客戶端讀到幾段半截：每段的最後一個字是「乙」，pump 送出它的 delta 就是讀到了。
  let halvesRead = 0;
  const waiting: (() => void)[] = [];
  const timing = options.timing ?? {};
  // 模型建立時就抓住全域 fetch，所以要在那之前換掉。
  const realFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
    const response = await realFetch(...args);
    await delay(timing.clientReadDelayMs ?? 0);
    return response;
  });
  const upstream = await scriptedOpenAi(
    script,
    (n) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (halvesRead >= n) resolve();
          else waiting.push(check);
        };
        check();
      }),
    timing,
  );
  const built = await createNexusAgent({
    model: createLiveModel(
      liveModelConfigSchema.parse({
        baseUrl: upstream.baseUrl,
        timeoutMs: UNRACED_TIMEOUT_MS,
        // 只有 `stall` 靠閒置逾時收場，其餘劇本不讓它跟劇本自己的失敗比快。
        streamIdleTimeoutMs: script.includes('stall') ? 400 : UNRACED_TIMEOUT_MS,
      }),
    ),
    checkpointer: new MemorySaver(),
    plugins: [],
    agentLoop: options.loop,
    streamRetry: options.streamRetry ?? RETRY_BUDGET,
  });
  const warnings: string[] = [];
  const pump = new ThreadPump(
    built.agent,
    'attempt-retry',
    undefined,
    undefined,
    undefined,
    undefined,
    (message) => warnings.push(message),
  );
  if (options.reject !== undefined) {
    const { types, error } = options.reject;
    const root = pump.sessions.root;
    const real = root.append.bind(root);
    vi.spyOn(root, 'append').mockImplementation(((type: never, data: never, opts: never) => {
      if (types.includes(type)) throw error;
      return real(type, data, opts);
    }) as typeof root.append);
  }
  const detach = built.attachSession(pump.sessions);
  const line = new AbortController();
  const frames: Event[] = [];
  const draining = (async () => {
    for await (const frame of pump.subscribe(['messages', 'lifecycle', 'custom'], line.signal)) {
      frames.push(frame);
      const delta = (frame.params.data as { delta?: { text?: string } } | null)?.delta;
      if (delta?.text === '乙') {
        halvesRead += 1;
        for (const check of waiting.splice(0)) check();
      }
    }
  })();
  try {
    const thrown = await pump.submit({ kind: 'message', text: '說點什麼' }).then(
      () => undefined,
      (error: unknown) => error,
    );
    return {
      thrown,
      frames,
      events: pump.sessions.root.events as readonly SessionEvent[],
      /** root 以外每一份日誌的事件（子代理）。 */
      children: pump.sessions
        .list()
        .filter((entry) => entry.address.kind !== 'root')
        .map((entry) => entry.log.events as readonly SessionEvent[]),
      hits: upstream.hits(),
      warnings,
    };
  } finally {
    line.abort();
    await draining;
    detach();
    await upstream.close();
    vi.restoreAllMocks();
  }
}

/** 隨機的 UUID（`retryId`、run id）：同一個值在一份日誌裡換成同一個編號，所以「兩顆事件指同一個 id」這件事還在。 */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** 日誌存成 jsonl：只把 `time`、退避的實測毫秒（`delayMs` 有抖動、`waitedMs` 是實測）與隨機 UUID 正規化，其餘逐位元組。 */
export function normalizedJsonl(events: readonly SessionEvent[]): string {
  const seen = new Map<string, string>();
  return (
    events
      .map((event) =>
        JSON.stringify({ ...event, time: '<time>' }, (key, value: unknown) =>
          key === 'delayMs' || key === 'waitedMs' ? '<ms>' : value,
        ).replace(UUID, (id) => {
          if (!seen.has(id)) seen.set(id, `<uuid-${String(seen.size + 1)}>`);
          return seen.get(id)!;
        }),
      )
      .join('\n') + '\n'
  );
}
