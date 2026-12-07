/**
 * `closeDownlinks`（#3845）在 wire-server 這一層：SSE 回應記著開它的請求標頭，只關符合的；不是 SSE 的、
 * 回應前就斷線的都不記。從 serve 組裝起、帳號登出接上的在 `accounts/account-downlink-revoke.test.ts`。
 */
import { afterEach, describe, expect, it } from 'vitest';

import type { WireHandler } from './wire-handler.js';
import { startWireServer } from './wire-server.js';
import type { WireServer } from './wire-server.js';

let running: WireServer | undefined;
const aborts: AbortController[] = [];

afterEach(async () => {
  for (const abort of aborts.splice(0)) abort.abort();
  await running?.close();
  running = undefined;
});

const encoder = new TextEncoder();

/** 不結束的 SSE 本體；`x-late` 的請求等到對方斷線才回應。`/plain` 回一個還沒送完的 JSON 本體：不是下行。 */
function handler(): WireHandler {
  return {
    async handle(request) {
      if (new URL(request.url).pathname === '/plain') {
        const pending = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode('['));
          },
        });
        return new Response(pending, { headers: { 'content-type': 'application/json' } });
      }
      if (request.headers.has('x-late')) {
        await new Promise<void>((resolve) => {
          request.signal.addEventListener(
            'abort',
            () => {
              resolve();
            },
            { once: true },
          );
        });
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(': connected\n\n'));
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    },
    close: () => Promise.resolve(),
  };
}

async function openSse(
  url: string,
  id: string,
): Promise<{ readonly ended: Promise<void>; readonly isEnded: () => boolean }> {
  const abort = new AbortController();
  aborts.push(abort);
  const response = await fetch(`${url}/feed`, { headers: { 'x-id': id }, signal: abort.signal });
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  let done = false;
  const ended = (async () => {
    try {
      for (;;) if ((await reader.read()).done) break;
    } catch {
      // 斷線跟結束同一種結果。
    }
    done = true;
  })();
  return { ended, isEnded: () => done };
}

const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 100);
  });

describe('closeDownlinks 的 SSE 那一半（#3845）', () => {
  it('只關標頭符合的 SSE；不符合的照常，之後符合了也關得掉', async () => {
    running = await startWireServer({ handler: handler() });
    const kept = await openSse(running.url, 'kept');
    const gone = await openSse(running.url, 'gone');

    running.closeDownlinks((headers) => headers.get('x-id') === 'gone');
    await gone.ended;
    await settle();
    expect(kept.isEnded()).toBe(false);

    running.closeDownlinks((headers) => headers.get('x-id') === 'kept');
    await kept.ended;
  });

  it('還在送的一般回應、回應前就斷線的請求，都不在比對的名單上', async () => {
    running = await startWireServer({ handler: handler() });
    const plain = new AbortController();
    aborts.push(plain);
    const slow = await fetch(`${running.url}/plain`, {
      headers: { 'x-id': 'plain' },
      signal: plain.signal,
    });
    expect(slow.status).toBe(200);
    const late = new AbortController();
    const pending = fetch(`${running.url}/feed`, {
      headers: { 'x-id': 'late', 'x-late': '1' },
      signal: late.signal,
    }).catch(() => undefined);
    await settle();
    late.abort();
    await pending;
    await settle();
    await openSse(running.url, 'open');

    const seen: string[] = [];
    running.closeDownlinks((headers) => {
      seen.push(headers.get('x-id') ?? '');
      return false;
    });
    expect(seen).toEqual(['open']);
  });
});
