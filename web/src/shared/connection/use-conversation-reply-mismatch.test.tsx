import type { Event, ThreadHistoryOutcome, WireClient } from '@nexus/wire';
import { replyDigest } from '@nexus/wire';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useConversation } from '@/shared/connection/use-conversation';

/** 拼出來的字跟 `message-finish` 的定稿指紋對不上：畫面改用歷史那份（#3572）。 */

const frame = (data: Record<string, unknown>, method = 'messages'): Event =>
  ({ type: 'event', method, params: { namespace: [], timestamp: 0, data } }) as Event;

function reply(runId: string, text: string, digestOf?: string): Event[] {
  return [
    frame({ event: 'message-start', role: 'ai', run_id: runId, id: 'm-1' }),
    frame({
      event: 'content-block-delta',
      run_id: runId,
      index: 0,
      delta: { type: 'text-delta', text },
    }),
    frame({
      event: 'message-finish',
      run_id: runId,
      ...(digestOf === undefined ? {} : { digest: replyDigest(digestOf, '') }),
    }),
  ];
}

const page = (events: Event[]): ThreadHistoryOutcome => ({
  kind: 'ok',
  result: { events, firstSeq: 0, throughSeq: 9, hasMore: false, legacy: false },
});

/** 下行由測試推；歷史第一次是空的，之後照 `later` 的順序回，用完重複最後一份。 */
function scriptedClient(later: ThreadHistoryOutcome[]) {
  const queue: Event[] = [];
  let wake: (() => void) | undefined;
  let calls = 0;
  const threadHistory = vi.fn(async () => {
    calls += 1;
    if (calls === 1) return page([]);
    return later[Math.min(calls - 2, later.length - 1)]!;
  });
  const client = {
    openEvents: async () =>
      (async function* stream() {
        for (;;) {
          while (queue.length > 0) yield queue.shift()!;
          await new Promise<void>((resolve) => (wake = resolve));
        }
      })(),
    threadHistory,
    slashList: async () => ({ kind: 'ok', commands: [] }),
  } as unknown as WireClient;
  const push = async (...events: Event[]) => {
    await act(async () => {
      queue.push(...events);
      wake?.();
    });
  };
  return { client, threadHistory, push };
}

const texts = (entries: ReturnType<typeof useConversation>['state']['entries']) =>
  entries.flatMap((entry) => (entry.kind === 'ai' ? [entry.text] : []));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function connected(later: ThreadHistoryOutcome[]) {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const scripted = scriptedClient(later);
  const view = renderHook(() => useConversation({ client: scripted.client, threadId: 't' }));
  await waitFor(() => expect(view.result.current.connected).toBe(true));
  return { ...scripted, ...view, warn };
}

describe('回覆跟定稿不一致', () => {
  it('改用歷史那份，記一筆', async () => {
    const run = await connected([page(reply('history-3', '甲乙丙'))]);
    await run.push(...reply('r1', '甲丙', '甲乙丙'));
    await waitFor(() => expect(texts(run.result.current.state.entries)).toEqual(['甲乙丙']));
    expect(run.warn).toHaveBeenCalledWith(
      '回覆拼出來的字跟定稿不一致，改以歷史為準',
      expect.objectContaining({ threadId: 't', messageId: 'm-1' }),
    );
  });

  it('歷史還沒有那一則（還沒落盤）：下一次條目或狀態變了再拿', async () => {
    const run = await connected([page([]), page(reply('history-3', '甲乙丙'))]);
    await run.push(...reply('r1', '甲丙', '甲乙丙'));
    await waitFor(() => expect(run.threadHistory).toHaveBeenCalledTimes(2));
    expect(texts(run.result.current.state.entries)).toEqual(['甲丙']);

    await run.push(frame({ event: 'running', graph_name: 'root' }, 'lifecycle'));
    await waitFor(() => expect(texts(run.result.current.state.entries)).toEqual(['甲乙丙']));
    expect(run.warn.mock.calls.filter(([first]) => String(first).includes('不一致'))).toHaveLength(
      1,
    );
  });

  it('一致的回覆不重抓', async () => {
    const run = await connected([page([])]);
    await run.push(...reply('r1', '甲乙丙', '甲乙丙'));
    await waitFor(() => expect(texts(run.result.current.state.entries)).toEqual(['甲乙丙']));
    expect(run.threadHistory).toHaveBeenCalledTimes(1);
    expect(run.warn).not.toHaveBeenCalled();
  });
});
