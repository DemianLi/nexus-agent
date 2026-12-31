import type { TurnTopicAction, TurnTopicList } from '@nexus/wire';
import { useState } from 'react';

import { failureText, type Fetch } from '@/features/conversation-search';
import { applyTopicAction } from '@/features/topic-admin/api';
import { TOPIC_COPY } from '@/features/topic-admin/copy';

/** 清單變了。`relabeled`：有題目算到別的標籤去了（合併、解除合併），不只是名稱變。 */
export interface TopicsChange {
  readonly list: TurnTopicList;
  readonly relabeled: boolean;
}

/**
 * 做完之後多久才收下一個。清單一換，別的鈕就補到游標底下：連按兩下的第二下不能算到它頭上。
 * 比系統的連按間隔（多半 500 毫秒）短的都算同一次。
 */
export const SETTLE_MS = 500;

/**
 * 送一個動作。一次一個：上一個還沒回來、或剛做完（{@link SETTLE_MS}）時 `busy` 是真的，會送出去的鈕都要跟著停用。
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
  const [busy, setBusy] = useState(false);
  const act = async (action: TurnTopicAction): Promise<TurnTopicList | undefined> => {
    setBusy(true);
    setError('');
    const result = await applyTopicAction(action, fetch);
    setTimeout(() => setBusy(false), SETTLE_MS);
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
  return { act, busy, error, setError };
}
