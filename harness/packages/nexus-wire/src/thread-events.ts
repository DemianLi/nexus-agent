/**
 * 一條 thread 的原始事件與會話日誌下載（[#3946](https://github.com/DemianLi/nexus-agent/issues/3946)）。
 *
 * - `GET /threads/:id/events?from=&limit=`（{@link threadEventsPath}）：依 `seq` 範圍回日誌上的事件，原樣，不經投影單元。權限同其他指名
 *   thread 的路由（打得開這條 thread 就讀得到）。
 * - `GET /threads/:id/log`（{@link threadLogPath}）：這條 thread 目前那個世代的會話日誌檔，位元組原樣。只給管理員，每次下載記一筆帳號稽核；
 *   `HEAD` 同一條路徑只問「能不能下載」，不送內容、不記稽核。誰能下載見 `docs/reference/accounts.md`〈角色〉。
 *
 * 回應形狀由這裡的 zod 宣告（{@link ThreadEventsPageSchema}）導出：嚴格那份給 harness 與向量（`thread-events-vectors.json`），
 * 寬鬆那份給 web 的讀方（{@link readThreadEventsPage}）。事件的 `data` 一律 `unknown`：寬鬆模式也不剝它裡面的欄位，畫面拿到的是原樣。
 *
 * 兩條 GET 都要帶 `content-type: application/json`，理由同 `THREADS_PATH`。`/log` 會寫稽核，這道閘擋住跨站的 `<img src>` 這類簡單請求。
 *
 * @module
 */

import { z } from 'zod';

/** 一次最多回幾筆事件；`limit` 超過就照這個數。 */
export const THREAD_EVENTS_PAGE_MAX = 500;

/** 下載回應的 `content-type`。 */
export const THREAD_LOG_MEDIA_TYPE = 'application/x-ndjson';

/** `GET /threads/:id/events?from=&limit=`：見檔頭。 */
export function threadEventsPath(threadId: string): string {
  return `/threads/${encodeURIComponent(threadId)}/events`;
}

/** `GET`／`HEAD /threads/:id/log`：見檔頭。 */
export function threadLogPath(threadId: string): string {
  return `/threads/${encodeURIComponent(threadId)}/log`;
}

/** `/events` 的查詢：`from` 是第一筆的 `seq`（含），`limit` 省略即 {@link THREAD_EVENTS_PAGE_MAX}。 */
export interface ThreadEventsQuery {
  readonly from: number;
  readonly limit?: number;
}

function declarePage(object: typeof z.strictObject) {
  const RawEventSchema = object({
    type: z.string(),
    seq: z.number().int().nonnegative(),
    time: z.number(),
    data: z.unknown(),
    ignorable: z.literal(true).optional(),
  }).readonly();
  return object({
    events: z.array(RawEventSchema).readonly(),
    /** 這一頁之後還有事件時，下一頁的 `from`；到日誌尾了是 `null`。 */
    next: z.number().int().nonnegative().nullable(),
  }).readonly();
}

/** `/events` 成功時的 `result`，嚴格那份：harness 與向量用。 */
export const ThreadEventsPageSchema = declarePage(z.strictObject);
/**
 * 寬鬆那份：信封外多的欄位剝掉，`data` 不動。`z.object` 與 `z.strictObject` 簽名相同、只差多欄位怎麼處理，
 * 轉型只為讓 `declarePage` 一份宣告兩種都用；兩份推出來的型別一樣。
 */
const LooseThreadEventsPageSchema = declarePage(z.object as unknown as typeof z.strictObject);

export type ThreadEventsPage = z.infer<typeof ThreadEventsPageSchema>;
export type ThreadRawEvent = ThreadEventsPage['events'][number];

/** `GET /threads/:id/events` 的回應。錯誤分層同 `ThreadListResponse`。 */
export type ThreadEventsResponse =
  | { readonly type: 'success'; readonly result: ThreadEventsPage }
  | { readonly type: 'error'; readonly error: string; readonly message: string };

/**
 * web 讀 `/events` 的 `result`：用寬鬆那份讀，信封多的欄位剝掉（嚴格那份收得下的，寬鬆讀出來一樣），不過就拋。
 *
 * @throws `Error` 形狀不對。
 */
export function readThreadEventsPage(result: unknown): ThreadEventsPage {
  const loose = LooseThreadEventsPageSchema.safeParse(result);
  if (loose.success) return loose.data as ThreadEventsPage;
  throw new Error('GET /threads/:id/events 回了不認得的結果');
}

/**
 * 會話日誌下載的檔名：`<thread id>.<日誌檔名>`。日誌檔名帶世代的版號，跟主機上那一份同名，讀的人分得出是哪一版寫的。
 *
 * @param threadId - 已經過格式檢查的 thread id。
 * @param logFileName - 主機上那一份的檔名（不含目錄）。
 */
export function threadLogFileName(threadId: string, logFileName: string): string {
  return `${threadId}.${logFileName}`;
}
