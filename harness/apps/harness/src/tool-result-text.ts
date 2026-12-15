/**
 * 一次工具呼叫的**結果文字**：即時與重播共用的那一份。
 *
 * ## 為什麼從日誌抽
 *
 * 基座那顆 `tool-finished` 的 `output` 也是現成的來源，但它**比日誌差**：基座的
 * `FilesystemMiddleware` 排在圍堵外層，超過 80,000 字元的結果在那裡已經被換成預覽
 * （`agent-factory.ts` 的 `TOOL_RESULT_STASH_PREFIX`），而圍堵寫日誌時拿到的是基座搬移之前那一份
 * （`@nexus/core` 的 `session-log.ts`；外溢層開著時是外溢換過的那則，見下面）。加上它是序列化過的 LangChain `ToolMessage`，
 * 拆它等於把基座的形狀搬進前端。所以**兩條路一律從 `tool/result.message` 抽**。
 *
 * ## 多塊怎麼接
 *
 * 全是文字塊就用空一行接起來；混了圖片或檔案就回 `undefined`，不拿其中的文字代表整個結果。
 * 接在讀的這一邊，不在寫日誌時併：舊日誌裡已經是多塊的結果，重新載入也要有文字。
 *
 * ## 文字放上線不截
 *
 * 上限在**模型面**，日誌到畫面這一段不截。外溢層（`@nexus/core` 的 `spill-policy.ts`）超過預算就換成預覽加路徑，
 * 日誌記的就是換過的那則。所以這裡**原樣交出日誌裡那則**：即時與重播都是預覽加路徑，一字不差，沒有第二層截斷。
 *
 * 一張卡的文字因此由**生產者自己的上限**決定，不由 `tool-text` 那一列決定：
 *
 * - **外溢層開著**：一則最多 `maxInlineTokens`（出廠 12500）個估算 token，含通知。
 * - **`read_file` 不外溢**：受讀檔自己的上限，一頁 2000 行、累計 50 KiB 就停
 *   （`@nexus/core` 的 `read-continuation.ts`）；單行超過時退到基座格式化後的 80,000 字元。
 * - **外溢層關掉**（刪掉 `maxInlineTokens`）：日誌回到全文，文字沒有上限。
 *
 * 一頁歷史的位元組預算怎麼跟著算，見 `@nexus/wire` 的 `HISTORY_PAGE_MAX_BYTES`。
 *
 * `tool-text` 那一列仍然管兩件事：**`meta` 的上限**（見 {@link capToolResultMeta}）與**壓縮摘要全文**
 * （用 {@link capToolText}）。
 *
 * @module
 */

import type { LoggedMessage, SearchResultMeta } from '@nexus/core';
import { loggedContentBlocks, snapshotJsonValue } from '@nexus/core';
import { DIAGRAM_TOOL_NAME, FIGURE_MAX_BYTES } from '@nexus/wire';
import type { ToolFigureData, WireJson } from '@nexus/wire';

/** 中間被截掉那一段的說明。長度只隨位數變，所以預留時用上界算。 */
function notice(dropped: number): string {
  return `\n…（中間 ${dropped} 個位元組沒有送出來）\n`;
}

/** 從頭取到不超過 `max` 個位元組，不切斷字元。 */
function head(text: string, max: number): string {
  let bytes = 0;
  let out = '';
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > max) break;
    bytes += size;
    out += char;
  }
  return out;
}

/** 從尾取到不超過 `max` 個位元組，不切斷字元。 */
function tail(text: string, max: number): string {
  const chars = [...text];
  let bytes = 0;
  let out = '';
  for (let index = chars.length - 1; index >= 0; index -= 1) {
    const char = chars[index]!;
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > max) break;
    bytes += size;
    out = char + out;
  }
  return out;
}

/**
 * 套上限：超過就取頭尾各半，中間放一行通知。
 *
 * **只有壓縮摘要全文用它**；工具結果文字不經過這裡，見檔頭。
 *
 * **上限是傳進來的，不是這個模組的常數**：值住在清單上 `tool-text` 那一列，由
 * `serve-run.ts` 在起動期解出來、穿過 `createWireHandler` 傳到這裡。刻意**沒有預設參數**——
 * 一個預設值會讓「呼叫端忘了傳」跟「設定就是這個數」長得一模一樣，而這條路上有兩個呼叫端。
 *
 * @param maxBytes - 上限，見 `settings/tool-text.ts`。
 * @returns 原文，或截過的那一份（含通知不超過 `maxBytes`）。
 */
export function capToolText(text: string, maxBytes: number): string {
  const total = Buffer.byteLength(text, 'utf8');
  if (total <= maxBytes) return text;
  // 通知的長度取決於被截掉幾個位元組，而那又取決於預留給通知的長度。用 `total` 當上界先算一次
  // 預留量：實際截掉的一定比 `total` 少，所以真正的通知只會更短，總長因此保證不超過上限。
  const reserved = Buffer.byteLength(notice(total), 'utf8');
  const budget = maxBytes - reserved;
  if (budget <= 0) return head(notice(total), maxBytes);
  const front = head(text, Math.ceil(budget / 2));
  const back = tail(text, Math.floor(budget / 2));
  const dropped = total - Buffer.byteLength(front, 'utf8') - Buffer.byteLength(back, 'utf8');
  return `${front}${notice(dropped)}${back}`;
}

/**
 * 一則 `tool/result` 的結果文字，**原樣**：不截，見檔頭。
 *
 * @param message - 日誌記的那一則（格式 9 以前沒有，所以可以是 `undefined`）。
 * @returns 那段文字，多塊文字空一行接起來；沒有訊息、沒有內容、或內容不全是文字時 `undefined`。
 */
export function toolResultText(message: LoggedMessage | undefined): string | undefined {
  if (!message) return undefined;
  const blocks = loggedContentBlocks(message.data.content);
  if (blocks.length === 0) return undefined;
  const parts: string[] = [];
  for (const block of blocks as readonly ({ type?: unknown; text?: unknown } | null)[]) {
    if (block?.type !== 'text' || typeof block.text !== 'string') return undefined;
    parts.push(block.text);
  }
  return parts.join('\n\n');
}

/** 序列化之後的位元組數。 */
function metaBytes(meta: unknown): number {
  return Buffer.byteLength(JSON.stringify(meta), 'utf8');
}

/**
 * 讀檔 meta 的上限是 `tool-text` 那一列 `maxBytes` 的幾倍。
 *
 * 是乘數不是另一個寫死的值：部署在 patch 裡改 `tool-text` 的 `maxBytes`，讀檔 meta 的上限跟著變。
 * 歷史分頁的上限照一張卡的最壞值算，改這個數要一起看 `@nexus/wire` 的 `HISTORY_PAGE_MAX_BYTES`
 * （`conversation-history.test.ts` 的絆索會紅）。
 */
export const READ_META_MAX_BYTES_FACTOR = 2;

/**
 * 是不是讀檔的 meta（`@nexus/core` 的 `ReadResultMeta`）。
 *
 * 生產者只有五處：`read_file` 寫這個形狀，`grep`／`glob` 寫帶 `shape` 的搜尋，`write_file`／`edit_file`
 * 寫帶 `diffs` 的改檔。只有讀檔帶 `lines` 陣列與 `totalLines`。
 */
function isReadMeta(meta: unknown): boolean {
  const read = meta as { readonly lines?: unknown; readonly totalLines?: unknown } | null;
  return Array.isArray(read?.lines) && typeof read.totalLines === 'number';
}

/**
 * 一格 `tool/result.meta` 放上線之前的上限。即時與重播共用，理由同 {@link toolResultText}。
 *
 * - **搜尋與 diff 的上限就是 `tool-text` 那一列的 `maxBytes`**。
 * - **讀檔是 {@link READ_META_MAX_BYTES_FACTOR} 倍**：
 *   一頁 2000 行時，每行 `{"number":N,"text":"…"}` 的外殼約 25 位元組，短行的大檔
 *   文字沒被截、meta 卻超過一倍的上限。兩倍裝得下一整頁 2000 行短行。
 * - **搜尋從尾巴整組砍**，
 *   標 `truncated`，`total` 不動，至少留一項——一項自己就超過的也留著，不讓一張空卡蓋掉真的結果。
 * - **讀檔與 diff 超過就整格不給**：歷史頁是照每張卡的最大值算的，
 *   一次大改寫的 diff 會讓一頁失控。web 退成：write 用參數算 diff，其他走 generic。
 *
 * **量的與交出去的都是一份沒凍過的副本**：日誌裡那一份是凍過的，V8 對凍過的巢狀 `JSON.stringify` 撐得比較淺：
 * CI（Node 22.23.3 Linux x64）上凍過的陣列約 2200 層就 `RangeError`，沒凍過的約 4100 層（Node 25 上沒凍過的撐得過
 * 兩百萬層）。新寫的事件有深度上限（600 層），但續接回來的舊日誌可能比這兩個都深。量不動的話即時那張卡停在執行中、含這一格的歷史頁
 * 每次都回 400；交出原本那份的話，之後的 frame 位元組、歷史頁與 SSE 都是原生 `JSON.stringify`，一樣在那裡拋。
 *
 * @param logged - 日誌裡那一份。
 * @param maxBytes - `tool-text` 那一列的上限（位元組）；讀檔 meta 用它的 {@link READ_META_MAX_BYTES_FACTOR} 倍。
 * @returns 放得下的那一份（副本）；放不下就 `undefined`。
 */
export function capToolResultMeta(logged: unknown, maxBytes: number): WireJson | undefined {
  if (logged === undefined) return logged;
  // `snapshotJsonValue` 交回的一定是 JSON 值（不是的話它拋）。
  const meta = snapshotJsonValue(logged, 'tool/result 的 meta') as WireJson;
  const bytes = metaBytes(meta);
  if (bytes <= maxBytes) return meta;
  if (isReadMeta(meta)) return bytes <= READ_META_MAX_BYTES_FACTOR * maxBytes ? meta : undefined;
  const search = meta as { readonly shape?: unknown };
  if (search.shape === 'matches') {
    const whole = meta as Extract<SearchResultMeta, { shape: 'matches' }>;
    const files = [...whole.files];
    while (files.length > 1 && metaBytes({ ...whole, files, truncated: true }) > maxBytes)
      files.pop();
    return { ...whole, files, truncated: true };
  }
  if (search.shape === 'paths') {
    const whole = meta as Extract<SearchResultMeta, { shape: 'paths' }>;
    const paths = [...whole.paths];
    while (paths.length > 1 && metaBytes({ ...whole, paths, truncated: true }) > maxBytes)
      paths.pop();
    return { ...whole, paths, truncated: true };
  }
  return undefined;
}

/** 圖超過上限時畫面上講的那一句。 */
export const FIGURE_TOO_LARGE_TEXT = '這張圖太大，沒有顯示。請助理減少資料後重畫。';

/**
 * 一則 `tool/result` 帶的圖（#3302）：畫圖工具把 `{ kind: 'diagram', type, title, svg }` 放在結果的 `artifact`，
 * 模型看不到它。**即時與重播共用這一個規則**，同 {@link toolResultText}。
 *
 * @param toolName - 這次呼叫的工具名：只認畫圖工具自己的結果。MCP 之類的工具會把伺服器回的物件原樣放進 `artifact`，長得像圖也不畫。
 * @param message - 日誌記的那一則。
 * @returns 認得出是圖就回 {@link ToolFigureData}（超過 {@link FIGURE_MAX_BYTES} 的不帶 `svg`、帶 `withheld`）；其餘 `undefined`。
 */
export function toolResultFigure(
  toolName: string | undefined,
  message: LoggedMessage | undefined,
): ToolFigureData | undefined {
  if (toolName !== DIAGRAM_TOOL_NAME) return undefined;
  const artifact = (message?.data as { readonly artifact?: unknown } | undefined)?.artifact;
  if (typeof artifact !== 'object' || artifact === null) return undefined;
  const { kind, type, title, svg } = artifact as Record<string, unknown>;
  if (kind !== 'diagram' || typeof type !== 'string' || typeof title !== 'string') return undefined;
  if (typeof svg !== 'string') return undefined;
  if (Buffer.byteLength(svg, 'utf8') > FIGURE_MAX_BYTES) {
    return { type, title, withheld: FIGURE_TOO_LARGE_TEXT };
  }
  return { type, title, svg };
}
