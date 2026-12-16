/**
 * 交付檔預覽的讀取與快取（[#452](https://github.com/DemianLi/nexus-agent/issues/452) web 第二刀）。
 *
 * 形狀照隔壁 `changes-diff.ts`（store ＋ `useSyncExternalStore`），**但狀態不是它那一組**。
 * 讀取走命令通道的 `deliverable.read`、`deliverable.readBytes`（[#747](https://github.com/DemianLi/nexus-agent/issues/747)，
 * `@nexus/wire` 的 `createDeliverableClient`），拒絕帶具名的理由碼，這裡**一個理由一個狀態**，不攤平；沒有狀態碼這一層：
 *
 * | 來源 | 狀態 | 可重試 |
 * | --- | --- | --- |
 * | 協定錯誤 `invalid_argument`（參數不合格：座標、翻頁、窗口），見 {@link failureOfRejected} | `'invalid'` —— **這是 bug 不是使用者狀態** | 否 |
 * | `deliverable_no_anchor`、`deliverable_not_found`、`deliverable_not_regular_file` | `'missing'` —— 錨不住、檔不在、不是一般檔 | 否 |
 * | `deliverable_too_large`（帶 `maxBytes`） | 文字頁：先縮 `limit`，縮到 1 還是太大就改走位元組窗口（見下）。只有窗口本身太大才是 `'too-large'` | 否 |
 * | `deliverable_not_text` | `'not-text'` —— 不是文字：含 NUL、或不是 UTF-8。**可能讀到一半才出現**（server 串流分頁，只判它讀到的那一頁，#552） | 否 |
 * | 斷線、形狀不對、被載體層擋下（5xx、401）、別的協定碼 | `'error'` | 是 |
 *
 * **只有 `'error'` 給重試。** 隔壁把非 404 的失敗全收進可重試的 `'error'`，那一套搬過來的話
 * 一顆重試鈕會對著一個永遠不會成功的 `'invalid'` 一直打。
 *
 * **`version` 是唯一有比較契約的欄位**：不解析它，只比它——同值即同一份內容。翻頁時用它擋掉
 * 「兩個版本的頁混在同一份畫面上」，那會畫出一份從來不存在的檔。位元組窗口讀到的長行也一樣。
 *
 * ## `limit`：平常不送，收到 `too-large` 才送
 *
 * 每頁幾行的上限是 `#settings/deliverable-files` 那一列的 `maxLines`，預設值
 * `DEFAULT_DELIVERABLE_MAX_LINES` 住在 `harness/apps/harness/src/settings/deliverable-files.ts`、沒有從 `@nexus/wire`
 * 匯出——而且部署可以改掉它，所以抄一份過來連「對」都說不上。路由不給 `limit` 時用的就是那一列的值，
 * 翻頁只需要回應裡的 `lines`。
 *
 * **所以平常不送**（[#543](https://github.com/DemianLi/nexus-agent/issues/543) 考慮過送一個固定的
 * `limit=1000`，收回了：命令對 `limit > maxLines` 回協定錯誤 `invalid_argument`，有人把 `maxLines` 設得比它小，每一個預覽都會變成
 * 「座標不對」）。**只有收到 `too-large` 才送**（[#555](https://github.com/DemianLi/nexus-agent/issues/555)）：一頁超過
 * 頁的位元組上限時，要縮小 `limit` 才分得出是「中長的行太多」還是「這一行本身太長」，而縮的規則保證不會把
 * 一個超過 `maxLines` 的數變成畫面上的「座標不對」。規則在 `page-limit.ts`。
 *
 * ## 超過頁上限的一行：位元組窗口
 *
 * `limit=1` 還是太大（`deliverable_too_large`），代表這一行本身就超過頁的位元組上限，按行切永遠讀不到。那一行改用
 * `deliverable.readBytes`（照 dsh 的 `readBytes`）一個窗口一個窗口讀，web 自己解碼（見 `line-bytes.ts`）；讀到
 * 換行之後，從下一行起改回文字頁。窗口的 `data` 是原生位元組（多段表單，不是 base64）。**dsh 的文字預覽沒有這一段**，它停在「单页内容超过上限」；這是照 #544
 * 「不阻擋大檔案瀏覽，一部分一部分載入」的方向做的。
 *
 * 窗口要的是**位元組**位置，文字頁只給**行**。位置由已讀的每一頁換算：每頁的 UTF-8 位元組數加上它結尾的換行
 * （`\r` 留在頁的文字裡，所以 CRLF 不會算錯）。路由解碼時吃掉檔頭的 BOM，所以從文字頁起算的位置要先查一次
 * 檔頭是不是 BOM。算完還要**自我核對**：從「算出的位置減 1」開始讀，那個位元組必須是換行；對不上就是
 * `'invalid'`，不會悄悄畫錯一行。
 *
 * @module
 */

import type { DeliverableBytes, DeliverableFilePage, DeliverableReadError } from '@nexus/wire';
import { createDeliverableClient } from '@nexus/wire';

import type { LineDecoder } from '@/features/deliverable/line-bytes';
import { createLineDecoder, startsWithBom, utf8Length } from '@/features/deliverable/line-bytes';
import type { PageLimit, PageOutcome } from '@/features/deliverable/page-limit';
import { INITIAL_PAGE_LIMIT, stepPageLimit } from '@/features/deliverable/page-limit';

/**
 * `'missing'` 講的那句話，預覽與下載共用一份。
 *
 * **只講得出「不在工作區裡」，講不出為什麼。** `'missing'` 收了三個理由碼（見檔頭那張表），而且 server 讀的永遠是
 * 工作區：檔被刪了、被換成目錄或連結、或這個路徑從來就不在工作區（模型宣告了 agent 側才看得到的路由路徑，
 * [#951](https://github.com/DemianLi/nexus-agent/issues/951)），三種在這裡長得一樣。**所以不能斷言成因**——
 * 先前那句「在這一輪之後被移走或刪掉了」對最後那種是錯的，使用者會去找一個沒人動過的檔。
 */
export const MISSING_REASON =
  '它不在工作區裡了，或不是一般檔案。可能被移走、刪掉，也可能這個路徑本來就不在工作區裡。';

/** 讀不到的幾種結局；每一個對應一個不同的畫面，見檔頭那張表。 */
export type DeliverableFileFailure = 'invalid' | 'missing' | 'too-large' | 'not-text' | 'error';

/**
 * 一條用位元組窗口讀的長行，讀到哪裡算哪裡。它在鏈上佔一行的位置，鍵同頁（`offset` 是行號，0 起算）。
 */
export interface DeliverableLongLine {
  readonly kind: 'long-line';
  /** 同頁的 `version`：讀這一行的每一個窗口都要是這個版本。 */
  readonly version: string;
  /** 這一行是第幾行，0 起算。 */
  readonly offset: number;
  /** 這一行從檔案的第幾個位元組開始。 */
  readonly start: number;
  /** 已經讀到的文字。 */
  readonly text: string;
  /** 已經用掉幾個位元組，不含結尾的換行。 */
  readonly bytes: number;
  /** 這一行讀完了（碰到換行或檔尾）。 */
  readonly done: boolean;
  /** 讀完時碰到的是檔尾：後面沒有下一行了。 */
  readonly eof: boolean;
  /** 下一個窗口：正在讀，或讀不到。沒有這個 key ＝還沒開始讀。 */
  readonly next?: 'loading' | DeliverableFileFailure;
}

/** 鏈上的一格：一頁，或一條長行。 */
export type DeliverableFileEntry = DeliverableFilePage | DeliverableLongLine;

/** 一格的狀態。`'loading'` ＝還在讀。 */
export type DeliverableFileState = DeliverableFileEntry | DeliverableFileFailure | 'loading';

/** 是一條長行。 */
export function isLongLine(state: DeliverableFileState | undefined): state is DeliverableLongLine {
  return typeof state === 'object' && 'kind' in state;
}

/** 讀到一頁了（不是長行、不是失敗、也不是還在讀）。 */
export function isPage(state: DeliverableFileState | undefined): state is DeliverableFilePage {
  return typeof state === 'object' && !('kind' in state);
}

export interface DeliverableFileStore {
  /** 某一格目前的狀態；還沒讀過是 `undefined`。 */
  read(seq: number, index: number, offset: number): DeliverableFileState | undefined;
  /**
   * 讀一次：還沒讀過、或上次讀壞了才發。讀到了、正在讀、或是四種終局就不發。
   *
   * 那一格是一條還沒讀完的長行時，讀的是它的下一個窗口（同樣只在還沒讀、或上次讀壞了時發）。
   */
  load(seq: number, index: number, offset: number): void;
  subscribe(listener: () => void): () => void;
  /**
   * 每發布一次就加一（[#543](https://github.com/DemianLi/nexus-agent/issues/543)）。
   *
   * 接續瀏覽要看的是**一整條鏈**（第 0 段、接著的那段、再接著的……），不是單一頁；讓元件拿它當
   * `useSyncExternalStore` 的快照，再從 {@link read} 把鏈走出來。**直接回一個陣列當快照不行**：
   * 每次呼叫都是新陣列，React 會判定快照一直在變而重畫到死。
   */
  revision(): number;
}

/**
 * 形狀檢查，同 wire 的 `isChangesDiff`：對不上就當成讀壞了。
 *
 * **`version` 只檢查「是非空字串」**——它的契約只有「內容換了就換值」，長相不歸我們管。
 */
export function isFilePage(value: unknown): value is DeliverableFilePage {
  const page = value as Record<string, unknown> | null;
  return (
    typeof page?.path === 'string' &&
    typeof page.version === 'string' &&
    page.version !== '' &&
    typeof page.text === 'string' &&
    typeof page.eof === 'boolean' &&
    [page.bytes, page.offset, page.lines].every(
      (field) => Number.isSafeInteger(field) && (field as number) >= 0,
    )
  );
}

/** 位元組窗口的形狀檢查，同 {@link isFilePage}。 */
export function isFileBytes(value: unknown): value is DeliverableBytes {
  const window = value as Record<string, unknown> | null;
  return (
    typeof window?.path === 'string' &&
    typeof window.version === 'string' &&
    window.version !== '' &&
    window.data instanceof Uint8Array &&
    typeof window.eof === 'boolean' &&
    [window.bytes, window.offset].every(
      (field) => Number.isSafeInteger(field) && (field as number) >= 0,
    )
  );
}

/** 理由碼 → 狀態。碼的值域是 wire 的 `DeliverableRefusalCode`，多一個碼這裡的 switch 當場編不過。 */
function failureOf(error: DeliverableReadError): DeliverableFileFailure {
  switch (error.code) {
    case 'deliverable_no_anchor':
    case 'deliverable_not_found':
    case 'deliverable_not_regular_file':
      return 'missing';
    case 'deliverable_too_large':
      return 'too-large';
    case 'deliverable_not_text':
      return 'not-text';
  }
}

/**
 * 「這條線收不了」：只有協定錯誤 `invalid_argument`（參數不合格：座標、翻頁、窗口）是 `'invalid'`——終局、不重試，
 * 翻頁狀態機（`page-limit.ts`）也靠它判 `limit` 是不是超過 `maxLines`。其餘（別的協定碼、被載體層擋下的 5xx／401、
 * 回應看不懂）都是可重試的 `'error'`。分法靠 `createDeliverableClient` 的 `rejected.code`（[#813](https://github.com/DemianLi/nexus-agent/pull/813)），
 * 不比對句子。
 */
function failureOfRejected(rejected: { readonly code?: string }): DeliverableFileFailure {
  return rejected.code === 'invalid_argument' ? 'invalid' : 'error';
}

/** 一頁在檔案裡佔幾個位元組（含結尾的換行）。同一頁物件只算一次。 */
const pageBytes = new WeakMap<DeliverableFilePage, number>();
function bytesOfPage(page: DeliverableFilePage): number {
  let bytes = pageBytes.get(page);
  if (bytes === undefined) {
    bytes = utf8Length(page.text) + 1;
    pageBytes.set(page, bytes);
  }
  return bytes;
}

/** 長行去掉 `next`：下一個窗口的狀態只屬於「讀之前」。 */
function settled(line: DeliverableLongLine): DeliverableLongLine {
  return {
    kind: line.kind,
    version: line.version,
    offset: line.offset,
    start: line.start,
    text: line.text,
    bytes: line.bytes,
    done: line.done,
    eof: line.eof,
  };
}

export function createDeliverableFileStore({
  threadId,
  baseUrl,
  fetch: doFetch = globalThis.fetch.bind(globalThis),
}: {
  readonly threadId: string;
  readonly baseUrl: string;
  readonly fetch?: typeof globalThis.fetch;
}): DeliverableFileStore {
  const states = new Map<string, DeliverableFileState>();
  const listeners = new Set<() => void>();
  /** **格是快取的單位**，所以鍵含 `offset`；隔壁只有 `(seq, index)` 是因為它一次讀完。 */
  const key = (seq: number, index: number, offset: number) => `${seq}:${index}:${offset}`;
  const fileKey = (seq: number, index: number) => `${seq}:${index}`;
  /** 每個檔的翻頁狀態，見 `page-limit.ts`。 */
  const limits = new Map<string, PageLimit>();
  /** 每個檔的檔頭是不是 BOM；查過才有值。 */
  const boms = new Map<string, boolean>();
  /** 每條還沒讀完的長行的解碼器，鍵同 {@link states}。跨窗口接字元要靠它。 */
  const decoders = new Map<string, LineDecoder>();
  let revision = 0;
  const notify = () => {
    revision += 1;
    for (const listener of listeners) listener();
  };
  const publish = (at: string, state: DeliverableFileState) => {
    states.set(at, state);
    notify();
  };
  const client = createDeliverableClient({ baseUrl, fetch: doFetch });

  /**
   * 丟掉同一個檔其他 `version` 的格（頁與長行都是）。
   *
   * 檔在兩次讀之間被改掉時，舊格講的是另一份內容——留著就會拼出一份從來不存在的檔。**比，
   * 不解析**：`version` 的契約只有「內容換了就換值」。
   */
  const evictStale = (seq: number, index: number, version: string) => {
    const prefix = `${fileKey(seq, index)}:`;
    for (const [at, state] of states) {
      if (at.startsWith(prefix) && typeof state === 'object' && state.version !== version) {
        states.delete(at);
        decoders.delete(at);
      }
    }
  };

  /** 讀一頁文字，送 `limit`（`undefined` ＝不送）。 */
  const requestPage = async (
    seq: number,
    index: number,
    offset: number,
    limit: number | undefined,
  ): Promise<DeliverableFilePage | DeliverableFileFailure> => {
    try {
      const outcome = await client.read(threadId, {
        seq,
        index,
        offset,
        ...(limit === undefined ? {} : { limit }),
      });
      if (outcome.kind === 'rejected') return failureOfRejected(outcome);
      if (!outcome.result.ok) return failureOf(outcome.result.error);
      return isFilePage(outcome.result.value) ? outcome.result.value : 'error';
    } catch {
      return 'error';
    }
  };

  /** 讀一個位元組窗口。不送 `length` 就是頁的位元組上限，理由同不送 `limit`。 */
  const requestBytes = async (
    seq: number,
    index: number,
    offset: number,
    length?: number,
  ): Promise<DeliverableBytes | DeliverableFileFailure> => {
    try {
      // **`offset` 一定要送，包括 0**：`readBytes` 只有 `offset` 與 `length` 都不給才是整檔下載，省略 0 會悄悄變成整檔。
      const outcome = await client.readBytes(threadId, {
        seq,
        index,
        offset,
        ...(length === undefined ? {} : { length }),
      });
      if (outcome.kind === 'rejected') return failureOfRejected(outcome);
      if (!outcome.result.ok) return failureOf(outcome.result.error);
      return isFileBytes(outcome.result.value) ? outcome.result.value : 'error';
    } catch {
      return 'error';
    }
  };

  /**
   * 把一個窗口接進一條長行並發布。版本換了就丟掉整個檔的舊格，鏈在斷掉的地方重讀。
   *
   * @param skip - 窗口開頭有幾個位元組不屬於這一行（核對位置用的那一個換行）。
   */
  const accept = (
    seq: number,
    index: number,
    line: DeliverableLongLine,
    window: DeliverableBytes,
    skip: number,
  ) => {
    const at = key(seq, index, line.offset);
    if (window.version !== line.version) {
      evictStale(seq, index, window.version);
      states.delete(at);
      decoders.delete(at);
      notify();
      return;
    }
    const decoder = decoders.get(at);
    if (decoder === undefined) {
      publish(at, { ...line, next: 'error' });
      return;
    }
    const bytes = window.data.subarray(skip);
    const chunk = decoder.push(bytes, window.eof);
    if (chunk.kind === 'not-text') {
      decoders.delete(at);
      publish(at, { ...line, next: 'not-text' });
      return;
    }
    if (chunk.done) decoders.delete(at);
    publish(at, {
      ...settled(line),
      text: line.text + chunk.text,
      bytes: line.bytes + chunk.consumed,
      done: chunk.done,
      // 換行在窗口裡就還有下一行；用完整個窗口又碰到檔尾，這一行就是最後一行。
      eof: chunk.done && chunk.consumed === bytes.length && window.eof,
    });
  };

  /** 讀一條長行的下一個窗口。 */
  const continueLine = async (seq: number, index: number, line: DeliverableLongLine) => {
    const at = key(seq, index, line.offset);
    const current = settled(line);
    publish(at, { ...current, next: 'loading' });
    const window = await requestBytes(seq, index, line.start + line.bytes);
    if (typeof window !== 'object') {
      publish(at, { ...current, next: window });
      return;
    }
    accept(seq, index, current, window, 0);
  };

  /**
   * 第 `offset` 行從第幾個位元組開始：把前面每一格的位元組數加起來。前面有長行的話，從它的真實位置接著算；
   * 全是文字頁的話，要補上路由吃掉的 BOM。
   */
  const startOf = async (
    seq: number,
    index: number,
    offset: number,
  ): Promise<{ start: number; version: string | undefined } | DeliverableFileFailure> => {
    let position = 0;
    let fromPages = true;
    let version: string | undefined;
    for (let at = 0; at < offset;) {
      const entry = states.get(key(seq, index, at));
      if (isPage(entry) && entry.lines > 0) {
        position += bytesOfPage(entry);
        at += entry.lines;
        version = entry.version;
      } else if (isLongLine(entry) && entry.done) {
        position = entry.start + entry.bytes + 1;
        fromPages = false;
        at += 1;
        version = entry.version;
      } else {
        // 鏈只會在尾巴讀下一格，走到這裡代表前面某一格不見了（例如剛被換版本丟掉）。
        return 'error';
      }
    }
    if (offset > 0 && fromPages) {
      const file = fileKey(seq, index);
      let bom = boms.get(file);
      if (bom === undefined) {
        const head = await requestBytes(seq, index, 0, 3);
        if (typeof head !== 'object') return head;
        bom = startsWithBom(head.data);
        boms.set(file, bom);
      }
      if (bom) position += 3;
    }
    return { start: position, version };
  };

  /** `limit=1` 還是 `too-large`：這一行改走位元組窗口。第一個窗口順便核對位置。 */
  const startLine = async (seq: number, index: number, offset: number) => {
    const at = key(seq, index, offset);
    const located = await startOf(seq, index, offset);
    if (typeof located !== 'object') {
      publish(at, located);
      return;
    }
    const { start } = located;
    // 從前一個位元組開始讀：它必須是上一行結尾的換行。從第 0 個位元組開始的不用核對。
    const from = start === 0 ? 0 : start - 1;
    const window = await requestBytes(seq, index, from);
    if (typeof window !== 'object') {
      publish(at, window);
      return;
    }
    if (from !== start && window.data[0] !== 0x0a) {
      publish(at, 'invalid');
      return;
    }
    const line: DeliverableLongLine = {
      kind: 'long-line',
      version: located.version ?? window.version,
      offset,
      start,
      text: '',
      bytes: 0,
      done: false,
      eof: false,
    };
    decoders.set(at, createLineDecoder(start === 0));
    accept(seq, index, line, window, start - from);
  };

  /** 讀一頁；`too-large` 照 `page-limit.ts` 縮 `limit`，縮到底改走位元組窗口。 */
  const readPage = async (seq: number, index: number, offset: number) => {
    const at = key(seq, index, offset);
    const file = fileKey(seq, index);
    for (;;) {
      const state = limits.get(file) ?? INITIAL_PAGE_LIMIT;
      const result = await requestPage(seq, index, offset, state.limit);
      let outcome: PageOutcome;
      if (typeof result === 'object')
        outcome = { kind: 'page', lines: result.lines, eof: result.eof };
      else if (result === 'too-large' || result === 'invalid') outcome = { kind: result };
      else {
        publish(at, result);
        return;
      }
      const step = stepPageLimit(state, outcome);
      limits.set(file, step.state);
      if (step.next === 'retry') continue;
      if (step.next === 'invalid') publish(at, 'invalid');
      else if (step.next === 'long-line') await startLine(seq, index, offset);
      else {
        const page = result as DeliverableFilePage;
        evictStale(seq, index, page.version);
        publish(at, page);
      }
      return;
    }
  };

  return {
    read: (seq, index, offset) => states.get(key(seq, index, offset)),
    load(seq, index, offset) {
      const state = states.get(key(seq, index, offset));
      if (isLongLine(state)) {
        if (!state.done && (state.next === undefined || state.next === 'error')) {
          void continueLine(seq, index, state);
        }
        return;
      }
      if (state !== undefined && state !== 'error') return;
      publish(key(seq, index, offset), 'loading');
      void readPage(seq, index, offset);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    revision: () => revision,
  };
}
