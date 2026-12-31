import type { ConversationFilter, ConversationHit, ConversationSearchSummary } from '@nexus/wire';
import { useCallback, useEffect, useRef, useState } from 'react';

import { loadMore, startSearch, type Fetch, type Result } from '@/features/conversation-search/api';
import { buildingText, FAILURE_TEXT, UNAVAILABLE_TEXT } from '@/features/conversation-search/copy';

/** 還在整理時隔多久再問一次。 */
export const BUILDING_POLL_MS = 1_000;

export type SearchState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'searching' }
  | { readonly kind: 'building'; readonly text: string }
  | { readonly kind: 'failed'; readonly text: string }
  | {
      readonly kind: 'ready';
      readonly searchId: string;
      readonly keyed: boolean;
      /** 從統計點過來的：統計寫的題數。 */
      readonly expected: number | undefined;
      readonly summary: ConversationSearchSummary;
      readonly items: readonly ConversationHit[];
      readonly nextOffset: number | null;
      readonly loading: boolean;
      /** 上一次載入下一批沒成的原因；有的話不自動再載。 */
      readonly error?: string;
    };

export function failureText(result: Extract<Result<unknown>, { kind: 'failed' }>): string {
  return result.failure === 'invalid' && result.message !== undefined
    ? result.message
    : FAILURE_TEXT[result.failure];
}

/** 指名了使用者，或有關鍵字：這時 server 不給「另有幾題」。 */
function isKeyed({ keyword, owners }: ConversationFilter): boolean {
  return (
    keyword !== undefined ||
    (owners ?? []).some((owner) => owner.kind !== 'none' && owner.userId !== undefined)
  );
}

/**
 * 一次查詢與它載入了的幾批。
 *
 * **一次只有一個請求在路上**：server 一次掃一個，同時送只會互相拖慢，頁面不等了它也照樣掃完。所以上一個回來之前按的先等著，
 * 只送最後按的那一次；被取代的，晚到的回應也不算。
 */
export function useSearch({
  fetch,
  onSignedOut,
}: {
  readonly fetch?: Fetch | undefined;
  readonly onSignedOut: () => void;
}) {
  const [state, setState] = useState<SearchState>({ kind: 'idle' });
  const current = useRef<AbortController>(undefined);
  useEffect(() => () => current.current?.abort(), []);
  /** 在路上的那一個；`send` 不會拋。 */
  const inFlight = useRef<Promise<unknown>>(Promise.resolve());
  /** 正在載、或載好了的那一批的起點：同一刻觸發兩次時 `state` 還沒重畫，擋不住。 */
  const asked = useRef<number>(undefined);
  /** 輪到時已經被取代就不送，回 `undefined`。 */
  const inTurn = useCallback(
    <T>(signal: AbortSignal, send: () => Promise<T>): Promise<T | undefined> => {
      const turn = inFlight.current.then(async () => (signal.aborted ? undefined : send()));
      inFlight.current = turn;
      return turn;
    },
    [],
  );

  const search = useCallback(
    async (filter: ConversationFilter, expected?: number): Promise<void> => {
      current.current?.abort();
      const { signal } = (current.current = new AbortController());
      asked.current = undefined;
      setState({ kind: 'searching' });
      for (;;) {
        const result = await inTurn(signal, () => startSearch(filter, fetch));
        if (result === undefined || signal.aborted) return;
        if (result.kind === 'failed') {
          if (result.failure === 'signed-out') return onSignedOut();
          return setState({ kind: 'failed', text: failureText(result) });
        }
        const answer = result.value;
        if (answer.state === 'unavailable') {
          return setState({ kind: 'failed', text: UNAVAILABLE_TEXT[answer.reason] });
        }
        if (answer.state === 'ready') {
          if (answer.summary === undefined) {
            return setState({ kind: 'failed', text: FAILURE_TEXT.failed });
          }
          return setState({
            kind: 'ready',
            searchId: answer.searchId,
            keyed: isKeyed(filter),
            expected,
            summary: answer.summary,
            items: answer.items,
            nextOffset: answer.nextOffset,
            loading: false,
          });
        }
        setState({ kind: 'building', text: buildingText(answer.done, answer.total) });
        await new Promise((resolve) => setTimeout(resolve, BUILDING_POLL_MS));
      }
    },
    [fetch, onSignedOut, inTurn],
  );

  const more = useCallback(async (): Promise<void> => {
    const signal = current.current?.signal;
    if (state.kind !== 'ready' || state.nextOffset === null || signal === undefined) return;
    const { searchId, nextOffset } = state;
    if (asked.current === nextOffset) return;
    asked.current = nextOffset;
    const { error: _previous, ...rest } = state;
    setState({ ...rest, loading: true });
    const result = await inTurn(signal, () => loadMore(searchId, nextOffset, fetch));
    if (result === undefined || signal.aborted) return;
    const stop = (error: string) => {
      asked.current = undefined;
      setState({ ...rest, loading: false, error });
    };
    if (result.kind === 'failed') {
      if (result.failure === 'signed-out') return onSignedOut();
      return stop(failureText(result));
    }
    const answer = result.value;
    if (answer.state === 'building') return stop(buildingText(answer.done, answer.total));
    if (answer.state === 'unavailable') return stop(UNAVAILABLE_TEXT[answer.reason]);
    setState({
      ...rest,
      items: [...rest.items, ...answer.items],
      nextOffset: answer.nextOffset,
      loading: false,
    });
  }, [state, fetch, onSignedOut, inTurn]);

  return { state, search, more };
}
