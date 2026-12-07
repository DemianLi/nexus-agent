/**
 * `@` 引用別的會話時的候選清單。
 *
 * **列全部會話**（含別的專案與子代理），排除自己，同工作區的排前面、沒記目錄的次之、其餘最後，最多 50 筆，
 * 對 id／目錄／標題做不分大小寫的子字串比對，**不搜內文**。
 *
 * ## 列的讀法：經過 `SessionStore`，冷讀（精確讀見 {@link SessionReferenceCandidates.read}）
 *
 * 列走 `list`、標題走 `open(id, 'read')`，**不為它建起任何 thread**，
 * 不拿寫租約。跨專案的部分列的是會話根底下每一格專案目錄（{@link listSessionStoreDirectories}），每一格各開一個唯讀把手。
 *
 * 0. **子代理的標題是 id**（實測，`delegated-subagent.test.ts` 那組組裝）：子代理的日誌只有 `model/*`、`assistant/message`、`tool/*`，沒有任何人話，
 *    所以 `threadTitleOf` 回 `undefined`，標題退回 `<thread>/tools:<uuid>`。任務描述在父那邊的 `task` 呼叫裡，兩者之間沒有記下來的對應。
 *    候選帶 `parentSessionId`／`parentLabel`，menu 上子代理那一列靠它講「屬於哪條會話」。
 * 1. **標題的來源**：標題得從日誌本文折出來，而這條路在每打一個字的下面。
 *    **行程內的快取，以 `revision` 為鍵**——`revision` 沒變就不重讀。第一次冷讀整個會話根，之後只有變動過的
 *    （多半是正在跑的那幾條）重讀。
 * 2. **排序**：`list` 的順序沒有約定，我們同一等級內照 `updatedAt` 由新到舊、再照 id，讓同一份資料每次排得一樣。
 * 3. **CLI 的 run 目錄不列**：CLI 的 root id 一律叫 `cli`，引用只編 id，指不到唯一的一份。
 *
 * @module
 */

import { basename } from 'node:path';

import {
  isSubagentSessionHeader,
  readColdSession,
  SessionCorruptionError,
  SessionFormatUnsupportedError,
  SessionLogTooLargeError,
  SessionNotFoundError,
} from '@nexus/core';
import type {
  SessionEvent,
  SessionStore,
  StoredSessionHeader,
  StoredSessionSnapshot,
} from '@nexus/core';
import {
  DEFAULT_SESSION_REFERENCE_CANDIDATE_LIMIT,
  formatSessionReferenceMention,
} from '@nexus/wire';
import type { SessionReferenceCandidate } from '@nexus/wire';

import {
  listSessionStoreDirectories,
  openJsonlSessionStore,
  projectKey,
} from './jsonl-session-store.js';
import { scanPrompts } from './session-list.js';
import type { PromptScan } from './session-list.js';
import type { SessionReferenceVisibility } from './session-reference.js';
import { assertThreadTitleLimits } from './session-title.js';
import type { ThreadTitleLimits } from './session-title.js';

/** 同時讀幾份日誌的標題。 */
const SCAN_CONCURRENCY = 8;

export interface SessionReferenceCandidatesOptions {
  /** 會話根：底下每個專案一格（`serve` 的 `resolveSessionLogDir`）。 */
  readonly rootDir: string;
  /** 這台 server 的工作目錄：同工作區排前面、專案自己的那一格優先。 */
  readonly cwd: string;
  /** 標題的兩個上限，同列表。 */
  readonly title: ThreadTitleLimits;
  /** 開一格專案目錄的唯讀把手。省略就是 JSONL 後端；測試換成替身。 */
  readonly openStore?: (directory: string) => SessionStore;
  /** 別格目錄讀不了、日誌本文讀不了時講一聲（不擋整份清單）。 */
  readonly warn?: (message: string) => void;
  /** 最多回幾筆。省略是 {@link DEFAULT_SESSION_REFERENCE_CANDIDATE_LIMIT}。 */
  readonly limit?: number;
  /**
   * 同一行程裡活著的會話（root 與子代理）現在的事件；不活著是 `undefined`。serve 在 wire handler 建好之後
   * 才拿得到，所以給的是一支延遲讀 handler 的函式。省略就一律冷讀。
   */
  readonly liveEvents?: (sessionId: string) => readonly SessionEvent[] | undefined;
}

interface Row {
  readonly snapshot: StoredSessionSnapshot;
  readonly scan: PromptScan;
  readonly label: string;
  readonly updatedAt: number;
}

interface CachedScan {
  readonly revision: string;
  /** 讀不了（列與讀之間被刪、壞得撿不回來）的也記下來，`revision` 沒變就不再試。 */
  readonly scan: PromptScan | undefined;
}

/** 由小到大的字串比較：`localeCompare` 依語系，同一份資料在兩台機器上排出不同順序。 */
function byCodeUnit(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export class SessionReferenceCandidates {
  readonly #options: SessionReferenceCandidatesOptions;
  readonly #stores = new Map<string, SessionStore>();
  /**
   * `<目錄>\0<id>` → 讀過的標題與當時的 `revision`。**逐份讀完就寫進來**，不等整趟跑完：web 每打一個字就取消上一次，
   * 整趟才寫的話，連續打字時讀過的全部作廢、每一次都從頭冷讀。只有**完整跑完一趟**才清掉這一趟沒看到的。
   */
  readonly #scans = new Map<string, CachedScan>();
  /** 正在讀的：被取消的上一趟還在讀的那份，下一趟直接接著等，不重開一次。鍵含 `revision`。 */
  readonly #reading = new Map<string, Promise<PromptScan | undefined>>();

  constructor(options: SessionReferenceCandidatesOptions) {
    assertThreadTitleLimits(options.title);
    this.#options = options;
  }

  #storeOf(directory: string): SessionStore {
    let store = this.#stores.get(directory);
    if (store === undefined) {
      store = (this.#options.openStore ?? ((dir) => openJsonlSessionStore({ directory: dir })))(
        directory,
      );
      this.#stores.set(directory, store);
    }
    return store;
  }

  /**
   * 列候選。
   *
   * @param selfId - 提問的那條 thread：它自己不列。
   * @param query - `@` 後面那一段；不分大小寫比對 id、目錄、標題。
   * @param signal - 中止這一次（每打一個字就取消上一次）。中止時拋它的 `reason`。
   * @returns 排好序、切到上限的候選，每筆帶編好的引用文字。
   */
  async list(
    selfId: string,
    query: string,
    signal?: AbortSignal,
    visible?: SessionReferenceVisibility,
  ): Promise<SessionReferenceCandidate[]> {
    const rows = await this.#rows(signal);
    const labelOf = new Map(rows.map(({ snapshot, label }) => [snapshot.header.id, label]));
    const headerOf = new Map(rows.map(({ snapshot }) => [snapshot.header.id, snapshot.header]));
    const allowed = (header: StoredSessionHeader): boolean => {
      if (visible === undefined) return true;
      if (!isSubagentSessionHeader(header)) return visible(header);
      const parent =
        header.parentSession === undefined ? undefined : headerOf.get(header.parentSession);
      return parent !== undefined && visible(parent);
    };
    const needle = query.toLocaleLowerCase();
    const { cwd, limit = DEFAULT_SESSION_REFERENCE_CANDIDATE_LIMIT } = this.#options;
    const rank = (rowCwd: string | undefined): number =>
      rowCwd === cwd ? 0 : rowCwd === undefined ? 1 : 2;
    return rows
      .filter(({ snapshot, label }) => {
        const { id, cwd: rowCwd } = snapshot.header;
        if (id === selfId || !allowed(snapshot.header)) return false;
        return (
          needle === '' ||
          id.toLocaleLowerCase().includes(needle) ||
          (rowCwd?.toLocaleLowerCase().includes(needle) ?? false) ||
          label.toLocaleLowerCase().includes(needle)
        );
      })
      .sort(
        (left, right) =>
          rank(left.snapshot.header.cwd) - rank(right.snapshot.header.cwd) ||
          right.updatedAt - left.updatedAt ||
          byCodeUnit(left.snapshot.header.id, right.snapshot.header.id),
      )
      .slice(0, limit)
      .map(({ snapshot, label, updatedAt }): SessionReferenceCandidate => {
        const { header } = snapshot;
        return {
          sessionId: header.id,
          label,
          ...(header.cwd !== undefined && { cwd: header.cwd }),
          sameWorkspace: header.cwd !== undefined && header.cwd === cwd,
          createdAt: header.createdAt,
          updatedAt,
          // 子代理那一列才講「屬於哪條會話」；分叉帶 `parentSession` 卻是一條自己的會話。
          ...(header.parentSession !== undefined &&
            isSubagentSessionHeader(header) && {
              parentSessionId: header.parentSession,
              parentLabel: labelOf.get(header.parentSession) ?? header.parentSession,
            }),
          mention: formatSessionReferenceMention({ sessionId: header.id, label }),
        };
      });
  }

  /** 專案目錄，自己的那一格排前面，其餘照名字。CLI 的 run 目錄不算（根 id 都叫 `cli`，不唯一）。 */
  async #projectDirectories(): Promise<string[]> {
    const own = projectKey(this.#options.cwd);
    return (await listSessionStoreDirectories(this.#options.rootDir))
      .filter(({ kind }) => kind === 'project')
      .sort(
        (left, right) =>
          Number(basename(right.directory) === own) - Number(basename(left.directory) === own) ||
          byCodeUnit(left.directory, right.directory),
      )
      .map(({ directory }) => directory);
  }

  /**
   * 精確讀一條會話（給 `SessionReferenceReader` 用）：
   * 冷讀的整份日誌**壞了就拋，不撿回**——快照會把內容帶進另一條會話，撿回來的殘缺版本不能當成那條會話的樣子。
   * **同一行程裡活著的讀記憶體**：只看自己那一格，事件取記憶體裡的、不補結，
   * 批次窗口還沒寫出去的也在；header 與版號讀磁碟那一份，自己那格還沒有檔就往下找。其餘
   * 經 `readColdSession`：死在一輪中間的那一份在記憶體補平，
   * 第一次模型呼叫就當掉的也投影得出人打的字；`events` 的最後一顆可能是補結。
   *
   * 找的範圍與 {@link SessionReferenceCandidates.list} 一致：只在專案目錄裡找，自己的那一格優先；同 id 出現在兩格時取先找到的，
   * 跟列出來的是同一份。**唯讀**：不拿租約，別的把手握著照樣讀得到。
   *
   * @throws {@link SessionNotFoundError} 每一格都沒有。其餘（版本太新、日誌壞了）原樣拋出去。中止時拋 `signal.reason`。
   */
  async read(
    sessionId: string,
    signal?: AbortSignal,
    visible?: SessionReferenceVisibility,
  ): Promise<{
    readonly header: StoredSessionHeader;
    readonly storedFormatVersion: number;
    readonly events: readonly SessionEvent[];
  }> {
    signal?.throwIfAborted();
    const own = projectKey(this.#options.cwd);
    for (const directory of await this.#projectDirectories()) {
      signal?.throwIfAborted();
      let cold;
      try {
        const live =
          basename(directory) === own ? this.#options.liveEvents?.(sessionId) : undefined;
        if (live !== undefined) {
          const { header, storedFormatVersion } = await this.#storeOf(directory).open(
            sessionId,
            'read',
          );
          await this.#assertVisible(directory, header, visible);
          return { header, storedFormatVersion, events: live };
        }
        cold = await readColdSession(this.#storeOf(directory), sessionId);
      } catch (error: unknown) {
        if (error instanceof SessionNotFoundError) continue;
        throw error;
      }
      signal?.throwIfAborted();
      await this.#assertVisible(directory, cold.header, visible);
      return cold;
    }
    throw new SessionNotFoundError(sessionId, `找不到會話 ${JSON.stringify(sessionId)}`);
  }

  /** 這個身分不能引用的，回跟找不到一樣的錯，不讓它分辨「有但不讓看」。子代理的會話照它的父會話的 header 判。 */
  async #assertVisible(
    directory: string,
    header: StoredSessionHeader,
    visible: SessionReferenceVisibility | undefined,
  ): Promise<void> {
    if (visible === undefined) return;
    let judged: StoredSessionHeader | undefined = header;
    if (isSubagentSessionHeader(header)) {
      judged = undefined;
      if (header.parentSession !== undefined) {
        try {
          judged = (await this.#storeOf(directory).open(header.parentSession, 'read')).header;
        } catch (error: unknown) {
          if (!(error instanceof SessionNotFoundError)) throw error;
        }
      }
    }
    if (judged === undefined || !visible(judged)) {
      throw new SessionNotFoundError(header.id, `找不到會話 ${JSON.stringify(header.id)}`);
    }
  }

  /** 每一格專案目錄裡讀得出來的會話，各帶標題。同一個 id 出現在兩格時，專案自己的那一格優先。 */
  async #rows(signal: AbortSignal | undefined): Promise<Row[]> {
    signal?.throwIfAborted();
    const directories = await this.#projectDirectories();
    const listed: { directory: string; snapshot: StoredSessionSnapshot }[] = [];
    const seen = new Set<string>();
    for (const directory of directories) {
      let sessions: readonly StoredSessionSnapshot[];
      try {
        sessions = (await this.#storeOf(directory).list(signal === undefined ? {} : { signal }))
          .sessions;
      } catch (error: unknown) {
        signal?.throwIfAborted();
        this.#options.warn?.(`[會話引用] 列不出 ${directory}：${String(error)}`);
        continue;
      }
      for (const snapshot of sessions) {
        if (seen.has(snapshot.header.id)) continue;
        seen.add(snapshot.header.id);
        listed.push({ directory, snapshot });
      }
    }
    const seenKeys = new Set<string>();
    const rows: (Row | undefined)[] = new Array<Row | undefined>(listed.length);
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        signal?.throwIfAborted();
        const index = cursor++;
        const item = listed[index];
        if (item === undefined) return;
        const { directory, snapshot } = item;
        const key = `${directory}\0${snapshot.header.id}`;
        seenKeys.add(key);
        const scan = await this.#scanCached(key, directory, snapshot);
        if (scan === undefined) continue;
        rows[index] = {
          snapshot,
          scan,
          label: scan.title ?? snapshot.header.id,
          updatedAt: Math.max(snapshot.header.createdAt, scan.lastPromptAt ?? 0),
        };
      }
    };
    await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, worker));
    signal?.throwIfAborted();
    for (const key of this.#scans.keys()) {
      if (!seenKeys.has(key)) this.#scans.delete(key);
    }
    return rows.filter((row): row is Row => row !== undefined);
  }

  /** 先看快取，`revision` 對得上就直接用；否則讀一次（同一份同一版正在讀的共用同一個 promise）並寫回。 */
  async #scanCached(
    key: string,
    directory: string,
    snapshot: StoredSessionSnapshot,
  ): Promise<PromptScan | undefined> {
    const cached = this.#scans.get(key);
    if (cached?.revision === snapshot.revision) return cached.scan;
    const readingKey = `${key}\0${snapshot.revision}`;
    let reading = this.#reading.get(readingKey);
    if (reading === undefined) {
      reading = this.#scan(directory, snapshot).then(
        (scan) => {
          this.#scans.set(key, { revision: snapshot.revision, scan });
          this.#reading.delete(readingKey);
          return scan;
        },
        (error: unknown) => {
          this.#reading.delete(readingKey);
          throw error;
        },
      );
      this.#reading.set(readingKey, reading);
    }
    return reading;
  }

  /** 讀一份日誌折出標題；列與讀之間被刪掉、或壞得讀不了的回 `undefined`（不列）。 */
  async #scan(directory: string, snapshot: StoredSessionSnapshot): Promise<PromptScan | undefined> {
    let events: readonly SessionEvent[];
    try {
      const reader = await this.#storeOf(directory).open(snapshot.header.id, 'read');
      events = await reader.read({ salvage: true });
    } catch (error: unknown) {
      if (
        error instanceof SessionNotFoundError ||
        error instanceof SessionCorruptionError ||
        error instanceof SessionFormatUnsupportedError ||
        // 讀不進這個行程（太大或額度被佔滿）：引用了也帶不進去，不列。
        error instanceof SessionLogTooLargeError
      ) {
        return undefined;
      }
      throw error;
    }
    return scanPrompts(events, this.#options.title);
  }
}
