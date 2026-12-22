/**
 * `process/down` 在客戶端這一側：解得開、折進對話不改任何東西、認不得的死因丟掉而不是拋。
 */

import { describe, expect, it, vi } from 'vitest';

import { emptyConversation, reduceConversation } from './conversation.js';
import { PROCESS_DOWN_METHOD, THREAD_DEATH_CAUSES, type Event } from './protocol.js';
import { decodeSseStream, encodeSseFrame } from './sse.js';

const down = (cause: string): Event =>
  ({
    type: 'event',
    method: PROCESS_DOWN_METHOD,
    params: { namespace: [], timestamp: 1, data: { cause } },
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
