import type { AiEntry, ConversationState, WireClient } from '@nexus/wire';
import { emptyConversation, reduceAll, restoreReply } from '@nexus/wire';
import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';

const MAX_ATTEMPTS = 3;

/**
 * 帶 {@link AiEntry.mismatch} 的回覆換成歷史最新一頁那一份，每一則記一筆 `console.warn`。拿的時機有三個：出現新的不一致、
 * 對話狀態改變、條目數改變（`message-finish` 可能早於落盤，那一次拿不到）。`historyEpoch` 在拿的途中換了就整份丟掉。
 * 同一則拿了 {@link MAX_ATTEMPTS} 次還換不掉（不在最新一頁、一直沒落盤、歷史被拒）就不再為它拿，記號留著；沒有訊息 id 的不拿。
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
  const attempts = useRef(new Map<string, number>());
  const { status } = state;
  const entryCount = state.entries.length;

  useEffect(() => {
    for (const { id, messageId, mismatch } of mismatchedRef.current) {
      if (reported.current.has(id)) continue;
      reported.current.add(id);
      console.warn('回覆拼出來的字跟定稿不一致，改以歷史為準', {
        threadId,
        messageId,
        ...mismatch,
      });
    }
    const pending = mismatchedRef.current.filter(
      ({ id, messageId }) =>
        messageId !== undefined && (attempts.current.get(id) ?? 0) < MAX_ATTEMPTS,
    );
    if (pending.length === 0) return;
    const missed = (restorable: readonly AiEntry[]) => {
      for (const { id, messageId } of pending) {
        if (restorable.some((source) => source.messageId === messageId)) continue;
        attempts.current.set(id, (attempts.current.get(id) ?? 0) + 1);
      }
    };
    let cancelled = false;
    const epoch = historyEpoch.current;
    void clientRef.current.threadHistory(threadId).then(
      (page) => {
        if (cancelled || epoch !== historyEpoch.current) return;
        if (page.kind !== 'ok') return missed([]);
        const sources = reduceAll(emptyConversation(), page.result.events).entries.filter(
          (entry): entry is AiEntry => entry.kind === 'ai',
        );
        missed(sources);
        advance((previous) => sources.reduce(restoreReply, previous));
      },
      (error: unknown) => {
        console.warn('重抓不一致的回覆失敗', error);
        if (!cancelled) missed([]);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [mismatchKey, status, entryCount, threadId, clientRef, historyEpoch, advance]);
}
