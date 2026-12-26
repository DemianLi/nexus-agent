/**
 * 觀測分頁「事件」區的資料來源（[#3946](https://github.com/DemianLi/nexus-agent/issues/3946)）：一頁原始事件、能不能下載會話日誌、下載。
 * `App` 以 `[client, threadId]` 建，身分穩定。
 */

import type { ThreadEventsOutcome, ThreadLogDownload, WireClient } from '@nexus/wire';

export interface ThreadEventsSource {
  page(from: number, signal?: AbortSignal): Promise<ThreadEventsOutcome>;
  /** 這個身分能不能下載；問不到（斷線、伺服器沒這條路由）當成不能。 */
  logAccess(signal?: AbortSignal): Promise<boolean>;
  downloadLog(): Promise<ThreadLogDownload>;
}

/** 一次拉幾筆：一輪通常幾十筆，上千筆的輪按「載入更多」接著拉。 */
export const EVENTS_PAGE = 100;

export function createThreadEventsSource(
  client: Pick<WireClient, 'threadEvents' | 'threadLogAccess' | 'downloadThreadLog'>,
  threadId: string,
): ThreadEventsSource {
  return {
    page: (from, signal) => client.threadEvents(threadId, { from, limit: EVENTS_PAGE }, signal),
    logAccess: async (signal) => {
      try {
        return await client.threadLogAccess(threadId, signal);
      } catch {
        return false;
      }
    },
    downloadLog: () => client.downloadThreadLog(threadId),
  };
}

/** 把位元組交給瀏覽器存檔；收回 URL 延一拍，理由同 `features/deliverable/download.ts` 的 `saveBytes`。 */
export function saveLogFile({ fileName, bytes }: ThreadLogDownload): void {
  const url = URL.createObjectURL(
    new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/x-ndjson' }),
  );
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 0);
}
