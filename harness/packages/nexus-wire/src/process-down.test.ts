import { describe, expect, it, vi } from 'vitest';

import { createWireClient } from './client.js';
import { emptyConversation, reduceConversation } from './conversation.js';
import type { WireRejectedError } from './rejected-error.js';
import {
  PROCESS_DOWN_METHOD,
  THREAD_DEATH_CAUSES,
  THREAD_PROCESS_DOWN,
  type Event,
} from './protocol.js';
import { decodeSseStream, encodeSseFrame } from './sse.js';

const down = (cause: string): Event =>
  ({
    type: 'event',
    method: PROCESS_DOWN_METHOD,
    params: { namespace: [], data: { cause } },
  }) as Event;

const running: Event = {
  type: 'event',
  method: 'lifecycle',
  seq: 7,
  params: { namespace: [], timestamp: 1, data: { event: 'running', graph_name: 'root' } },
};

async function decode(text: string): Promise<Event[]> {
  const body = new Response(text).body!;
  const events: Event[] = [];
  for await (const event of decodeSseStream(body)) events.push(event);
  return events;
}

describe('process/down', () => {
  it.each(THREAD_DEATH_CAUSES)('%s 解得開，原樣交出', async (cause) => {
    expect(await decode(encodeSseFrame(down(cause)))).toEqual([down(cause)]);
  });

  it('`data` 多一個沒宣告的欄位：剝掉後照收、記一筆警告', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const extended = {
      ...down('crash'),
      params: { namespace: [], data: { cause: 'crash', exitCode: 137 } },
    } as unknown as Event;
    expect(await decode(encodeSseFrame(extended))).toEqual([down('crash')]);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('折進對話：狀態原封不動，水位不推進', () => {
    const state = reduceConversation(emptyConversation(), running);
    const after = reduceConversation(state, down('crash'));
    expect(after).toBe(state);
    expect(after.lastSeq).toBe(7);
  });

  it.each(['evicted', 'shutdown', '以後才有的'])(
    '認不得的死因 %s：丟掉那一顆，不拋',
    async (cause) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(await decode(encodeSseFrame(down(cause)) + encodeSseFrame(running))).toEqual([
        running,
      ]);
      warn.mockRestore();
    },
  );
});

describe('下行被拒時的死因', () => {
  it.each([
    ['字串', 'memory', 'memory'],
    ['不是字串', 7, undefined],
  ])('`cause` 是%s', async (_name, cause, expected) => {
    const client = createWireClient({
      baseUrl: 'http://agent.test/',
      fetch: async () =>
        Response.json({
          type: 'error',
          id: null,
          error: THREAD_PROCESS_DOWN,
          message: '沒起來',
          cause,
        }),
    });
    const refused = await client.openEvents('t1').then(
      () => undefined,
      (error: unknown) => error as WireRejectedError,
    );
    expect(refused).toMatchObject({ code: THREAD_PROCESS_DOWN, deathCause: expected });
  });
});
