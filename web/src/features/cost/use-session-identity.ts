import type { ThreadSummary, WireClient } from '@nexus/wire';
import { useCallback, useState } from 'react';

import type { SessionIdentity } from '@/features/cost/session-usage';

/**
 * 頂列 popover「這條對話」那一塊要的列（#3926）：平常就是清單上的那一列。
 *
 * 這一頁裡新開的那條不在清單上（清單載完之後才開的；下行推來的 `added` 佔位只帶 id 與時間），
 * 所以打開 popover 時還缺建立時間與工作目錄，就照 id 補抓這一列一次。舊 server 補到的列也沒有這兩格，照樣不畫。
 *
 * @returns `identity` 交給 `SessionUsage`；`fill` 掛在 popover 打開的那一刻。
 */
export function useSessionIdentity(
  client: WireClient,
  threadId: string,
  listed: ThreadSummary | undefined,
): { readonly identity: SessionIdentity; readonly fill: () => void } {
  const [fetched, setFetched] = useState<ThreadSummary | undefined>(undefined);
  const row = listed ?? (fetched?.threadId === threadId ? fetched : undefined);
  const known = row?.createdAt !== undefined || row?.cwd !== undefined;
  const fill = useCallback(() => {
    if (known) return;
    client.listThreads({ ids: [threadId] }).then(
      (outcome) => {
        const found =
          outcome.kind === 'ok'
            ? outcome.result.items.find((item) => item.threadId === threadId)
            : undefined;
        if (found !== undefined) setFetched(found);
      },
      () => undefined,
    );
  }, [client, threadId, known]);
  return { identity: { threadId, createdAt: row?.createdAt, cwd: row?.cwd }, fill };
}
