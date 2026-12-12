/**
 * 會話標題的退回規則：第一則人打的字截出來的那個。
 *
 * 第一則合格的人話進來之後，這條會話還沒有標題的話，從**第一則**合格的人話推一個，記成一顆只進日誌的 `session/title`
 * （`source: fallback`）。讀的人拿最後一顆（latest-wins）。
 *
 * ## 規則
 *
 * 去掉控制字元與方向控制字元、空白收成一格，取前 `maxWords` 個詞、
 * 再截到 `maxBytes` 個 UTF-8 位元組。**方向控制字元那一條不是裝飾**：標題是使用者的原文，畫在瀏覽器上，
 * 它們會讓顯示出來的標題騙人。**詞數對中文不起作用**（沒有空白，一整句就是一個詞），真正咬得住的是位元組上限。
 *
 * 人打的字＝`turn/start` 的 `kind: 'message'`；`goal` 那一種是機器排的，不算。清完是空的那則也不算：第一則**合格的**才是第一則。
 *
 * **只放附件、沒打字**（#4008）：一則合格的人話都沒有時，取第一則帶附件那句的第一個附件名（沒有名字寫 {@link ATTACHMENT_TITLE}），
 * 只套 `maxBytes`、不套詞數上限（檔名裡的空白不是詞的分界）。這種標題是**暫時的**：之後打了字，退回標題與模型標題照常寫，蓋掉它。
 *
 * **兩個上限都是必填參數，沒有預設值**。值由清單上 `#settings/thread-title` 那一列講，兩個入口在起動期解一次、往下傳進來。
 *
 * ## 誰寫、什麼時候寫
 *
 * web 的 pump 與 CLI 的 `runTurn`，**在自己寫下 `turn/start {kind:'message'}` 的那一段裡接著寫**
 * （{@link ensureFallbackTitle}）。pump 那條是「領走開跑」的那一刻，不是送出的那一刻：有送出佇列，這兩個時刻
 * 不同。
 *
 * **寫不進去只講一聲，那一輪照跑**。叫的人各自包一層：寫在那一輪自己的 try 裡面，
 * 拋出來的東西就算漏接也不會留下一顆沒有結尾的 `turn/start`。
 *
 * ## 18 以前的日誌
 *
 * 一顆 `session/title` 都沒有。讀的人（列表、歷史）照同一條規則當場推（{@link threadTitleOf}），寫的人在下一則人話開跑
 * 時補寫——那時推的仍然是**整份日誌裡第一則**合格的人話，所以兩邊一字不差。
 *
 * @module
 */

import type { SessionEvent, SessionLog } from '@nexus/core';
import type {
  SessionTitleSource,
  SessionTitleModelIdentity,
  SessionTitleLlmMessage,
} from '@nexus/core';

import { utf8Head } from './utf8-truncate.js';

/** 標題的兩個上限。見檔頭「規則」。 */
export interface ThreadTitleLimits {
  /** 取前幾個以空白分開的詞。 */
  readonly maxWords: number;
  /** UTF-8 位元組上限，不會切在一個字的中間。 */
  readonly maxBytes: number;
}

/* eslint-disable no-control-regex -- 以下五條要擋的正是控制字元 */
/** Operating-system-command 跳脫序列，含沒收尾的。 */
const OSC_SEQUENCE = /(?:\u001B\]|\u009D)(?:(?!\u0007|\u001B\\)[\s\S])*(?:\u0007|\u001B\\|$)/gu;
/** CSI 跳脫序列，例如 SGR 顏色碼。 */
const CSI_SEQUENCE = /(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/gu;
/** 其餘兩位元組的 ESC 序列。 */
const ESC_SEQUENCE = /\u001B[@-_]/gu;
/** 空白以外的 C0／C1 控制字元。 */
const CONTROL_CHARACTER = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
/** 會讓顯示出來的標題騙人的方向控制與不可見字元。 */
const DIRECTIONAL_CONTROL = /[\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/gu;
/* eslint-enable no-control-regex */

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} 要是正整數，收到 ${String(value)}`);
  }
}

/**
 * 兩個上限都是正整數，否則拋。**寫的人在起動期就叫它**：到了寫標題的那一刻已經在一輪裡面，那時才發現設定是壞的，
 * 只剩一行 warn，而且每一輪都一樣、標題永遠寫不出來。
 *
 * @throws 任一個不是正整數。
 */
export function assertThreadTitleLimits(limits: ThreadTitleLimits): void {
  assertPositiveInteger('maxWords', limits.maxWords);
  assertPositiveInteger('maxBytes', limits.maxBytes);
}

function cleanTitleText(input: string): string {
  return input
    .replace(OSC_SEQUENCE, '')
    .replace(CSI_SEQUENCE, '')
    .replace(ESC_SEQUENCE, '')
    .replace(CONTROL_CHARACTER, '')
    .replace(DIRECTIONAL_CONTROL, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * 一則人打的字變成標題。
 *
 * @returns 標題；清完或截完是空的就是空字串。
 * @throws 上限不是正整數。
 */
export function fallbackThreadTitle(input: string, limits: ThreadTitleLimits): string {
  assertThreadTitleLimits(limits);
  const words = cleanTitleText(input).split(' ').filter(Boolean).slice(0, limits.maxWords);
  return utf8Head(words.join(' '), limits.maxBytes).trimEnd();
}

/** 附件沒有名字（圖可以沒有）時的標題。 */
export const ATTACHMENT_TITLE = '附件';

/** 一句話第一個附件的名字做成的標題；沒帶附件是 `undefined`。`read` 不驗 `data`，所以形狀都自己查。 */
function attachmentTitle(attachments: unknown, maxBytes: number): string | undefined {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined;
  const name = (attachments[0] as { readonly name?: unknown } | null)?.name;
  const title = typeof name === 'string' ? normalizeThreadTitle(name, maxBytes) : '';
  return title === '' ? ATTACHMENT_TITLE : title;
}

/**
 * 任何來源的標題正規化：清掉控制字元、空白收成一格、截到 `maxBytes` 個 UTF-8 位元組。跟 {@link fallbackThreadTitle} 差在沒有詞數上限——模型產生的標題走這一支。
 *
 * @returns 標題；清完或截完是空的就是空字串。
 * @throws `maxBytes` 不是正整數。
 */
export function normalizeThreadTitle(input: string, maxBytes: number): string {
  assertPositiveInteger('maxBytes', maxBytes);
  return utf8Head(cleanTitleText(input), maxBytes).trimEnd();
}

/** 使用者的標題正規化完是空的：唯一一個怪輸入的改名失敗。 */
export class ThreadTitleInvalidError extends Error {
  override readonly name = 'ThreadTitleInvalidError';
}

/**
 * 這份日誌的標題被使用者釘住了嗎：最後一顆 `session/title` 的來源是 `user`。
 * 釘住的標題不會再被自動產生的蓋過——模型標題寫入前問這一句。
 */
export function titlePinnedByUser(events: readonly SessionEvent[]): boolean {
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at]!;
    if (event.type === 'session/title') return event.data.source.kind === 'user';
  }
  return false;
}

/**
 * 使用者改名：正規化（同模型標題那一支，{@link normalizeThreadTitle}），追加一顆 `source: user` 的 `session/title`，**釘住**。
 *
 * 寫的是這條會話現在的日誌，不要求在一輪之外（模型標題也是這樣寫）；一輪在跑時改名，那顆事件落在那一輪中間，讀的人拿最後一顆。
 *
 * @param log - root 那一份。
 * @param title - 使用者打的字。
 * @param maxBytes - 標題的 UTF-8 位元組上限（清單上 `#settings/thread-title` 的 `maxTitleBytes`）。
 * @returns 受理後的標題與那一顆事件的 `seq`。
 * @throws {@link ThreadTitleInvalidError} 正規化完是空的。
 */
export function renameThreadTitle(
  log: SessionLog,
  title: string,
  maxBytes: number,
): { readonly title: string; readonly seq: number } {
  const normalized = normalizeThreadTitle(title, maxBytes);
  if (normalized === '') throw new ThreadTitleInvalidError('標題要有看得見的字');
  const event = log.append('session/title', {
    title: normalized,
    messageSeqs: [],
    source: { kind: 'user' },
  });
  return { title: normalized, seq: event.seq };
}

/**
 * 第一則合格的人話推出來的標題，與那一顆 `turn/start` 的 `seq`；沒有的話退到第一則帶附件的（`fromAttachment`）。兩種都沒有是 `undefined`。
 */
function firstFallback(
  events: readonly SessionEvent[],
  limits: ThreadTitleLimits,
): { readonly title: string; readonly seq: number; readonly fromAttachment: boolean } | undefined {
  let attached: { title: string; seq: number; fromAttachment: true } | undefined;
  for (const event of events) {
    if (event.type !== 'turn/start' || event.data.kind !== 'message') continue;
    const title = fallbackThreadTitle(event.data.text, limits);
    if (title !== '') return { title, seq: event.seq, fromAttachment: false };
    if (attached !== undefined) continue;
    const named = attachmentTitle(event.data.attachments, limits.maxBytes);
    if (named !== undefined) attached = { title: named, seq: event.seq, fromAttachment: true };
  }
  return attached;
}

/** 這顆 `session/title` 是不是從附件推的暫時標題：退回來源，而它指到的那句話沒有可當標題的字。 */
export function isAttachmentTitle(
  events: readonly SessionEvent[],
  title: SessionEvent<'session/title'>,
  limits: ThreadTitleLimits,
): boolean {
  if (title.data.source.kind !== 'fallback') return false;
  const start = events.find((event) => event.seq === title.data.messageSeqs[0]);
  return (
    start?.type === 'turn/start' &&
    start.data.kind === 'message' &&
    fallbackThreadTitle(start.data.text, limits) === ''
  );
}

/**
 * 這份日誌現在的標題：最後一顆 `session/title` 的；一顆都沒有（18 以前的日誌，或還沒寫）就照規則當場推。
 *
 * @param events - root 那一份，從頭開始（或它的開頭一段）。
 * @returns 標題；沒有合格的人話是 `undefined`。
 */
export function threadTitleOf(
  events: readonly SessionEvent[],
  limits: ThreadTitleLimits,
): string | undefined {
  for (let at = events.length - 1; at >= 0; at -= 1) {
    const event = events[at]!;
    if (event.type === 'session/title') return event.data.title;
  }
  return firstFallback(events, limits)?.title;
}

/**
 * 這條會話還沒有標題（或只有附件的暫時標題）的話，照檔頭「規則」從整份日誌推一個，寫進去。已經有了、或推不出更好的，就不寫。
 *
 * 叫的人在剛寫下一顆 `turn/start {kind:'message'}` 之後叫，見檔頭「誰寫、什麼時候寫」。
 *
 * @param log - root 那一份。
 * @throws 上限不是正整數——叫的人應該已經在起動期驗過（{@link assertThreadTitleLimits}）。
 */
export function ensureFallbackTitle(log: SessionLog, limits: ThreadTitleLimits): void {
  const last = log.events.findLast(
    (event): event is SessionEvent<'session/title'> => event.type === 'session/title',
  );
  if (last !== undefined && !isAttachmentTitle(log.events, last, limits)) return;
  const first = firstFallback(log.events, limits);
  if (first === undefined || (last !== undefined && first.fromAttachment)) return;
  log.append('session/title', {
    title: first.title,
    messageSeqs: [first.seq],
    source: { kind: 'fallback' },
  });
}

declare module '@nexus/core' {
  interface SessionEventMap {
    /**
     * 這條會話現在叫什麼。**latest-wins**：讀的人拿最後一顆。
     *
     * - `messageSeqs` 是推出這個標題用到的那幾則人話（`user` 來源是空的），指到
     *   `turn/start {kind:'message'}`——人打的字在我們的日誌上只在那裡。
     * - `source` 見 {@link SessionTitleSource}。`user` 是改名，會釘住。
     */
    'session/title': {
      readonly title: string;
      readonly messageSeqs: readonly number[];
      readonly source: SessionTitleSource;
    };
    /**
     * 一次標題模型呼叫**送出之前**記下它送了什麼。
     *
     * 系統提示、訊息、輸出上限都是**真的送出去的那一份**，路由是那一次解析出來的。模型後來失敗了，這一顆照樣留著。
     * `messageSeqs` 同 `session/title`，指到 `turn/start {kind:'message'}`。
     */
    'session/title-llm-request': {
      readonly titleProvider: string;
      readonly messageSeqs: readonly number[];
      readonly route: SessionTitleModelIdentity;
      readonly system: string;
      readonly messages: readonly SessionTitleLlmMessage[];
      readonly maxTokens: number;
      /**
       * 這一次請求的推理強度（有 effort 才多記這一格）：`@nexus/model` 的 `live/catalog.ts` 的 `titleEffort` 解出來的那一級，宣告了 `off` 的是 `'off'`
       * （沒有 chat template 參數時也記，但什麼都沒送）。解不出等級就沒有這個 key。只進日誌的資訊欄位，不影響送出的請求。
       */
      readonly reasoningEffort?: string;
    };
    /**
     * 一次標題模型呼叫**收到回覆之後**記下它怎麼結束：`finishReason` 是端點回的 `finish_reason`，沒回就沒有這個 key。
     * 回覆在時限內回來就記、標題收不收都記，所以 `length`（輸出上限被推理吃完）在日誌上看得到。標 `ignorable`：純資訊、不進模型也不左右重建，
     * 不認得它的舊 runtime 略過它是對的（#507，所以不升格式版本）。
     */
    'session/title-llm-response': {
      readonly finishReason?: string;
    };
  }
}
