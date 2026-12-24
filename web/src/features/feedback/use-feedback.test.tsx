import type { WireClient, WireFeedbackItem } from '@nexus/wire';
import { act, cleanup, configure, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FEEDBACK_COPY } from '@/features/feedback/feedback';
import { useFeedback } from '@/features/feedback/use-feedback';
import { useConversation } from '@/shared/connection/use-conversation';
import { scriptedClient, tick } from '@/test/scripted-client';

/**
 * 回饋 hook 接在連線核心上的行為：重連時補讀評分、收回評分失敗與送出之後的謝謝講在狀態列、`/feedback` 開對話框。
 * 評分控制器本身驗在 `features/feedback/ratings.test.ts`。
 */

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // 亂數固定在 0：第 n 次重試等的就是上限的一半，250、500、1000…
  vi.spyOn(Math, 'random').mockReturnValue(0);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** 跟組裝層（`app/App.tsx`）同一種接法：核心的 `/feedback` 回呼用 ref 指向回饋 hook。 */
function renderFeedback(client: WireClient) {
  return renderHook(() => {
    const openDialog = useRef<() => void>(() => undefined);
    const conversation = useConversation({
      client,
      threadId: 't',
      onFeedbackCommand: () => openDialog.current(),
    });
    const feedback = useFeedback({
      client,
      threadId: 't',
      connections: conversation.connections,
      setStatusLine: conversation.setStatusLine,
    });
    openDialog.current = feedback.openSessionDialog;
    return { conversation, feedback };
  });
}

/**
 * 伺服器那一側的評分。`list` 在**送出那一刻**照下存著的那份；`holdLists()` 之後要等 `releaseLists()` 才回，
 * 用來做出「送得早、回得晚」的舊清單。`put` 等 `releasePut()` 才寫進去。
 */
function ratingsServer() {
  const stored = new Map<string, WireFeedbackItem>();
  let holding = false;
  const held: (() => void)[] = [];
  let openPut: (() => void) | undefined;
  const feedbackList = vi.fn<WireClient['feedbackList']>(async () => {
    const items = [...stored.values()];
    if (holding) await new Promise<void>((resolve) => held.push(resolve));
    return { kind: 'ok', result: { ok: true, value: { items } } };
  });
  const feedbackPut = vi.fn<WireClient['feedbackPut']>(async (_threadId, params) => {
    await new Promise<void>((resolve) => (openPut = resolve));
    const item: WireFeedbackItem = {
      messageId: params.messageId,
      rating: params.rating,
      version: 'v-put',
      createdAt: 0,
      updatedAt: 0,
    };
    stored.set(item.messageId, item);
    return { kind: 'ok', result: { ok: true, value: item } };
  });
  return {
    stored,
    feedbackList,
    feedbackPut,
    holdLists: () => (holding = true),
    releaseLists: () => {
      holding = false;
      for (const resolve of held.splice(0)) resolve();
    },
    releasePut: () => openPut?.(),
  };
}

// StrictMode 下先掛上的那一份會被收掉：重讀要跟著最後那條線走，不能漏也不能多讀一次。
describe.each([false, true])(
  'useConversation 重接之後重讀評分（#772；StrictMode：%s）',
  (strict) => {
    beforeEach(() => configure({ reactStrictMode: strict }));
    afterEach(() => configure({ reactStrictMode: false }));

    it('讀過的重讀一次：斷線期間別處改過的評分畫得出來', async () => {
      const server = ratingsServer();
      server.stored.set('m1', {
        messageId: 'm1',
        rating: 'negative',
        version: 'v1',
        createdAt: 0,
        updatedAt: 0,
      });
      const { client, latest } = scriptedClient({ feedbackList: server.feedbackList });
      const { result } = renderFeedback(client);
      await tick();
      act(() => result.current.feedback.seedRatings());
      await tick();
      expect(result.current.feedback.ratings.get('m1')?.rating).toBe('negative');

      // 斷線期間別的分頁改成讚。
      server.stored.set('m1', {
        messageId: 'm1',
        rating: 'positive',
        version: 'v2',
        createdAt: 0,
        updatedAt: 1,
      });
      latest().fail('network error');
      await tick();
      expect(result.current.conversation.connected).toBe(false);
      await tick(250);
      expect(result.current.conversation.connected).toBe(true);
      expect(server.feedbackList).toHaveBeenCalledTimes(2);
      expect(result.current.feedback.ratings.get('m1')).toMatchObject({
        rating: 'positive',
        version: 'v2',
      });
    });

    it('伺服器不收評分（#1849）：停用；重接之後重讀，伺服器改成收評分就恢復', async () => {
      let unsupported = true;
      const feedbackList = vi.fn<WireClient['feedbackList']>(async () =>
        unsupported
          ? { kind: 'rejected', code: 'not_supported', message: '這個組裝沒有掛落盤，評分存不住' }
          : {
              kind: 'ok',
              result: {
                ok: true,
                value: {
                  items: [
                    {
                      messageId: 'm1',
                      rating: 'positive',
                      version: 'v1',
                      createdAt: 0,
                      updatedAt: 0,
                    },
                  ],
                },
              },
            },
      );
      const { client, latest } = scriptedClient({ feedbackList });
      const { result } = renderFeedback(client);
      await tick();
      act(() => result.current.feedback.seedRatings());
      await tick();
      expect(result.current.feedback.ratingsUnsupported).toBe(true);
      expect(result.current.feedback.ratingsLoadFailed).toBe(false);
      // 不收評分的不再試：再滑過也不打。
      act(() => result.current.feedback.seedRatings());
      await tick();
      expect(feedbackList).toHaveBeenCalledTimes(1);

      // 伺服器重開、改成落盤開著。
      unsupported = false;
      latest().fail('network error');
      await tick();
      await tick(250);
      expect(result.current.conversation.connected).toBe(true);
      expect(feedbackList).toHaveBeenCalledTimes(2);
      expect(result.current.feedback.ratingsUnsupported).toBe(false);
      expect(result.current.feedback.ratings.get('m1')?.rating).toBe('positive');
    });

    it('沒讀過的不讀：冷的等人滑過再讀', async () => {
      const server = ratingsServer();
      const { client, latest } = scriptedClient({ feedbackList: server.feedbackList });
      const { result } = renderFeedback(client);
      await tick();
      latest().fail('network error');
      await tick();
      expect(result.current.conversation.connected).toBe(false);
      await tick(250);
      expect(result.current.conversation.connected).toBe(true);
      expect(server.feedbackList).not.toHaveBeenCalled();
    });

    it('重讀排在路上的修改後面：重接前送出的評分不會被舊清單蓋掉', async () => {
      const server = ratingsServer();
      const { client, latest } = scriptedClient({
        feedbackList: server.feedbackList,
        feedbackPut: server.feedbackPut,
      });
      const { result } = renderFeedback(client);
      await tick();
      // 還沒評過的按讚：先開對話框，送出之後才寫；寫的那一次卡在路上。
      await act(() => result.current.feedback.rate('m1', 'positive'));
      let submitted: Promise<void> | undefined;
      act(() => {
        submitted = result.current.feedback.submitFeedback({ text: '' });
      });
      await tick();
      expect(server.feedbackPut).toHaveBeenCalledTimes(1);

      // 重接那一刻要是直接讀，送出去的清單照下的是還沒寫進去的那份，而且比寫的那一次晚回來。
      server.holdLists();
      latest().fail('network error');
      await tick();
      expect(result.current.conversation.connected).toBe(false);
      await tick(250);
      expect(result.current.conversation.connected).toBe(true);
      // 重讀還沒送出去：它排在那一次寫後面。
      expect(server.feedbackList).toHaveBeenCalledTimes(1);

      server.releasePut();
      await tick();
      server.releaseLists();
      await act(async () => {
        await submitted;
      });
      await tick();
      expect(server.feedbackList).toHaveBeenCalledTimes(2);
      expect(result.current.feedback.ratings.get('m1')).toMatchObject({
        rating: 'positive',
        version: 'v-put',
      });
    });
  },
);

describe('回饋對話框與狀態列', () => {
  it('只打 /feedback：核心清掉狀態列、不送出，對話框由回饋 hook 開；帶了文字的不是這一條', async () => {
    const feedbackRecord = vi.fn<WireClient['feedbackRecord']>(async () => ({
      kind: 'ok',
      result: { ok: true, value: { recorded: true } },
    }));
    const { client } = scriptedClient({ feedbackRecord });
    const { result } = renderFeedback(client);
    await tick();
    act(() => result.current.conversation.setStatusLine({ error: '舊的錯', notice: '舊的話' }));
    let sent: unknown = 'unset';
    await act(async () => {
      sent = await result.current.conversation.send(' /feedback ');
    });
    expect(sent).toBeUndefined();
    expect(result.current.conversation.slashError).toBeUndefined();
    expect(result.current.conversation.slashNotice).toBeUndefined();
    expect(result.current.feedback.feedbackDialog).toEqual({
      target: { kind: 'session' },
      submitting: false,
    });
    expect(feedbackRecord).not.toHaveBeenCalled();
  });

  it('送出成功：框關掉，狀態列說謝謝，原本的錯誤清掉', async () => {
    const feedbackRecord = vi.fn<WireClient['feedbackRecord']>(async () => ({
      kind: 'ok',
      result: { ok: true, value: { recorded: true } },
    }));
    const { client } = scriptedClient({ feedbackRecord });
    const { result } = renderFeedback(client);
    await tick();
    act(() => result.current.conversation.setStatusLine({ error: '舊的錯' }));
    await act(async () => {
      await result.current.conversation.send('/feedback');
    });
    await act(async () => {
      await result.current.feedback.submitFeedback({ text: ' 很慢 ' });
    });
    expect(feedbackRecord).toHaveBeenCalledWith('t', { text: '很慢' });
    expect(result.current.feedback.feedbackDialog).toBeUndefined();
    expect(result.current.conversation.slashNotice).toBe(FEEDBACK_COPY.recorded);
    expect(result.current.conversation.slashError).toBeUndefined();
  });

  it('這條 thread 還沒開過（target_not_found）：框留著、講失敗，不說謝謝（#3324）', async () => {
    const feedbackRecord = vi.fn<WireClient['feedbackRecord']>(async () => ({
      kind: 'ok',
      result: { ok: false, error: { code: 'target_not_found' } },
    }));
    const { client } = scriptedClient({ feedbackRecord });
    const { result } = renderFeedback(client);
    await tick();
    await act(async () => {
      await result.current.conversation.send('/feedback');
    });
    await act(async () => {
      await result.current.feedback.submitFeedback({ text: '很慢' });
    });
    expect(result.current.feedback.feedbackDialog).toEqual({
      target: { kind: 'session' },
      submitting: false,
      failure: FEEDBACK_COPY.generic,
    });
    expect(result.current.conversation.slashNotice).not.toBe(FEEDBACK_COPY.recorded);
  });

  it('再點已選的那顆收回，失敗的話講在狀態列的錯誤那一格', async () => {
    const stored: WireFeedbackItem = {
      messageId: 'm1',
      rating: 'positive',
      version: 'v1',
      createdAt: 0,
      updatedAt: 0,
    };
    const feedbackList = vi.fn<WireClient['feedbackList']>(async () => ({
      kind: 'ok',
      result: { ok: true, value: { items: [stored] } },
    }));
    const feedbackDelete = vi.fn<WireClient['feedbackDelete']>(async () => ({
      kind: 'rejected',
      code: 'version_conflict',
      message: '別處改過了',
    }));
    const { client } = scriptedClient({ feedbackList, feedbackDelete });
    const { result } = renderFeedback(client);
    await tick();
    act(() => result.current.conversation.setStatusLine({ notice: '舊的話' }));
    await act(async () => {
      await result.current.feedback.rate('m1', 'positive');
    });
    expect(feedbackDelete).toHaveBeenCalledTimes(1);
    expect(result.current.feedback.feedbackDialog).toBeUndefined();
    expect(result.current.conversation.slashNotice).toBeUndefined();
    expect(result.current.conversation.slashError).toBe(`${FEEDBACK_COPY.generic}：別處改過了`);
  });
});
