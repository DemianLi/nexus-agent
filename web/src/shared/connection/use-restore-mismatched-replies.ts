import type { AiEntry, ConversationState, WireClient } from '@nexus/wire';
import { emptyConversation, reduceAll, restoreReply } from '@nexus/wire';
import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

/**
 * 帶 {@link AiEntry.mismatch} 的回覆換成歷史最新一頁那一份，每一則記一筆 `console.warn`。拿的時機有三個：出現新的不一致、
 * 對話狀態改變、條目數改變（`message-finish` 可能早於落盤，那一次拿不到）。`historyEpoch` 在拿的途中換了就整份丟掉。
 */
export function useRestoreMismatchedReplies(
  state: ConversationState,
  options: {
    readonly threadId: string;
    readonly clientRef: RefObject<WireClient>;
    readonly historyEpoch: RefObject<number>;
    readonly advance: (step: (previous: ConversationState) => ConversationState) => void;
  },
): void {
  const { threadId, clientRef, historyEpoch, advance } = options;
  const mismatched = state.entries.filter(
    (entry): entry is AiEntry => entry.kind === 'ai' && entry.mismatch !== undefined,
  );
  const mismatchKey = mismatched.map((entry) => entry.id).join(' ');
  const mismatchedRef = useRef(mismatched);
  mismatchedRef.current = mismatched;
  const reported = useRef(new Set<string>());
  const { status } = state;
  const entryCount = state.entries.length;

  useEffect(() => {
    if (mismatchKey === '') return;
    for (const { id, messageId, mismatch } of mismatchedRef.current) {
      if (reported.current.has(id)) continue;
      reported.current.add(id);
      console.warn('回覆拼出來的字跟定稿不一致，改以歷史為準', {
        threadId,
        messageId,
        ...mismatch,
      });
    }
    let cancelled = false;
    const epoch = historyEpoch.current;
    void clientRef.current.threadHistory(threadId).then(
      (page) => {
        if (cancelled || epoch !== historyEpoch.current || page.kind !== 'ok') return;
        const sources = reduceAll(emptyConversation(), page.result.events).entries.filter(
          (entry): entry is AiEntry => entry.kind === 'ai',
        );
        advance((previous) => sources.reduce(restoreReply, previous));
      },
      (error: unknown) => console.warn('重抓不一致的回覆失敗', error),
    );
    return () => {
      cancelled = true;
    };
  }, [mismatchKey, status, entryCount, threadId, clientRef, historyEpoch, advance]);
}
