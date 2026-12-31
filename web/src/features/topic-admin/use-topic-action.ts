import type { TurnTopicAction, TurnTopicList } from '@nexus/wire';
import { useRef, useState } from 'react';

import { failureText, type Fetch } from '@/features/conversation-search';
import { applyTopicAction } from '@/features/topic-admin/api';
import { TOPIC_COPY } from '@/features/topic-admin/copy';

/** 清單變了。`relabeled`：有題目算到別的標籤去了（合併、解除合併），不只是名稱變。 */
export interface TopicsChange {
  readonly list: TurnTopicList;
  readonly relabeled: boolean;
}

/**
 * 送一個動作。一次一個：上一個還沒回來時再按不算。
 *
 * @param onList - server 給了現在的清單：做成了，或沒做成但別人改過。
 * @returns `act` 做成了回新的清單；`error` 是上一次沒做成的原因。
 */
export function useTopicAction({
  fetch,
  onList,
  onSignedOut,
}: {
  readonly fetch: Fetch | undefined;
  readonly onList: (change: TopicsChange) => void;
  readonly onSignedOut: () => void;
}) {
  const [error, setError] = useState('');
  const busy = useRef(false);
  const act = async (action: TurnTopicAction): Promise<TurnTopicList | undefined> => {
    if (busy.current) return undefined;
    busy.current = true;
    setError('');
    const result = await applyTopicAction(action, fetch);
    busy.current = false;
    if (result.kind === 'ok') {
      const relabeled = action.action === 'merge' || action.action === 'unmerge';
      onList({ list: result.value, relabeled });
      return result.value;
    }
    if (result.failure === 'signed-out') {
      onSignedOut();
      return undefined;
    }
    const { error: code, current } = (result.body ?? {}) as {
      readonly error?: string;
      readonly current?: TurnTopicList;
    };
    setError(
      code === 'version_conflict' ? TOPIC_COPY.conflict : (result.message ?? failureText(result)),
    );
    // 別人可能合併過，不知道改了什麼就當有。
    if (current !== undefined) onList({ list: current, relabeled: true });
    return undefined;
  };
  return { act, error, setError };
}
