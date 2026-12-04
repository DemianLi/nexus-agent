/**
 * 持久化的**捕獲協調器**：訂閱一份 {@link ./session-log.ts | SessionLog}，把事件經有界的
 * write-behind 窗口交給 {@link ./session-store.ts | StoredSession}。
 *
 * 形狀照 dsh 的 flush 檢查點（`docs/subsystems/persistence.zh.md`，SHA `d347e703`）：
 * `session/event` 是一個**同步通知**，後端把它路進活躍寫把手的有界窗口而**不阻塞生產方**；
 * 第一顆待處理事件開窗，後續事件加入但**不重置截止時間**。
 *
 * ## 圍堵那一條跟遙測是反的，這是這個模組存在的理由
 *
 * {@link ./session-telemetry-coordinator.ts | SessionTelemetryCoordinator} 是**盡力而為的
 * 旁路**：它圍堵一切，後端壞掉只換一行 warn，因為遙測不能有能力扳倒 agent loop。
 * **持久化不是旁路，它有耐久屏障。** dsh 的規則是：背景寫入被拒時**按序保留對應事件、
 * 暫停自動路徑、經 logger 報告；下一次顯式 flush 重試，並向它的呼叫方響亮地拒絕**。
 *
 * 抄前者而不翻這一條，複製出來的就是
 * [#170](https://github.com/DemianLi/nexus-agent/issues/170) 那個形狀——寫失敗了，
 * 沒有人聽得見。
 *
 * **而且這裡有一個會讓它靜默的機關要繞開。** `SessionLog.#publish` 把 listener 的回傳值
 * 包進 `Promise.resolve(returned).catch(...)`，所以一個 reject 掉的 listener 只換來一行
 * 「觀察者 reject 了」——跟一個壞掉的觀察者長得**一模一樣**。所以這裡的 listener
 * {@link SessionPersistenceCoordinator} 自己吞下寫入失敗（保留、暫停、warn），
 * **耐久失敗唯一響亮的出口是 {@link SessionPersistenceCoordinator.flush}**。
 *
 * @see [#172](https://github.com/DemianLi/nexus-agent/issues/172)
 * @module
 */

import { z } from 'zod';

import { errorChain } from './error-chain.js';
import type { NexusPlugin } from './plugin.js';
import type { PluginRegistry } from './registry.js';
import { SessionLogOffset } from './session-log.js';
import type { SessionEvent, SessionLog } from './session-log.js';
import { SESSION_LOG_FORMAT_VERSION } from './session-store.js';
import type {
  SessionHeaderBuildMetadata,
  SessionStore,
  StoredSession,
  StoredSessionEmbedOrigin,
  StoredSessionHeader,
  StoredSessionOwner,
} from './session-store.js';
import type { SessionRegistry } from './session-registry.js';
import { MAX_TIMER_DELAY_MS } from '@nexus/timeout';

/** 第一顆待處理事件開的批次窗口，毫秒。 */
export const DEFAULT_PERSISTENCE_WINDOW_MS = 10;

export interface SessionPersistenceCoordinatorOptions {
  /** 要落盤的日誌。 */
  readonly log: SessionLog;
  /** 收事件的把手。**這裡擁有它**——{@link SessionPersistenceCoordinator.dispose} 會關掉它。 */
  readonly stored: StoredSession;
  /**
   * 背景寫入被拒時往哪裡講。省略即 `console.warn`。
   *
   * **這一行是「自動路徑暫停了」的唯一外顯**，測試靠它驗暫停真的發生過——而不是靠
   * 觀察一次沒有徵兆的靜默。
   */
  readonly warn?: (message: string) => void;
  /** 批次窗口，毫秒。省略即 {@link DEFAULT_PERSISTENCE_WINDOW_MS}。 */
  readonly windowMs?: number;
  /**
   * 日誌前面有幾筆**已經在把手那一側了**。省略即 0。
   *
   * 續接（[#251](https://github.com/DemianLi/nexus-agent/issues/251) 的門 A）用它：一份帶
   * seed 開出來的日誌，seed 那幾筆就是從把手讀回來的，再送一次會跟已存的撞號。只寫還沒存的
   * 後綴，第一筆就是那顆 `session/end-seed`。
   */
  readonly storedCount?: SessionLogOffset;
}

/**
 * 一份日誌一個。
 *
 * 建構當下**先把日誌裡已經有的東西排進待處理佇列**再訂閱後續——`subscribe` 明文不補發
 * 歷史，而協調器晚於日誌成立是常態（日誌在註冊表建構時就開好了）。
 */
export class SessionPersistenceCoordinator {
  readonly #stored: StoredSession;
  readonly #warn: (message: string) => void;
  readonly #windowMs: number;
  /** 還沒被接受的事件，**照 seq 排**。寫入失敗時整批留在頭上，順序不動。 */
  readonly #pending: SessionEvent[] = [];
  #accepted = 0;
  #flushed = 0;
  #unsubscribe: (() => void) | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** 飛在空中的那一次排空。同一時間只有一次。 */
  #inflight: Promise<void> | undefined;
  /**
   * 自動路徑暫停的理由，沒暫停時是 `undefined`。
   *
   * 暫停之後**不再開新的窗口**——重試歸下一次顯式 {@link flush}。這是 dsh 的
   * 「暂停自动路径」：背景一直重試只會把同一個失敗刷成一片 warn。
   */
  #paused: Error | undefined;
  #disposed = false;

  constructor(options: SessionPersistenceCoordinatorOptions) {
    this.#stored = options.stored;
    this.#warn =
      options.warn ??
      ((message) => {
        console.warn(message);
      });
    this.#windowMs = options.windowMs ?? DEFAULT_PERSISTENCE_WINDOW_MS;
    const storedCount = options.storedCount ?? 0;
    if (!Number.isSafeInteger(storedCount) || storedCount < 0 || storedCount > options.log.length) {
      throw new Error(
        `會話 "${options.log.sessionId}" 的已存筆數 ${String(storedCount)} 對不上日誌長度 ` +
          `${String(options.log.length)}。`,
      );
    }
    this.#pending.push(...options.log.events.slice(storedCount));
    this.#unsubscribe = options.log.subscribe((event) => {
      this.#pending.push(event);
      this.#schedule();
    });
    this.#schedule();
  }

  /** 還沒被後端接受的筆數。暫停期間它不會歸零——那正是「按序保留」的外顯。 */
  get pending(): number {
    return this.#pending.length;
  }

  /** 有事件還沒過耐久屏障：還沒送出的，或後端收下了但之後沒有成功的 `flush()`。 */
  get unflushed(): boolean {
    return this.#pending.length > 0 || this.#accepted > this.#flushed;
  }

  /** 自動路徑現在是不是暫停著。 */
  get paused(): boolean {
    return this.#paused !== undefined;
  }

  /**
   * 是不是已經開始收尾（{@link dispose} 被呼叫過）。
   *
   * 全域 flush 用它跳過「關到一半的」：`dispose()` 自己會做最後一次 flush、報錯也由那邊負責，
   * 全域 flush 再多算一個「把手已經關掉了」只是噪音（[#1511](https://github.com/DemianLi/nexus-agent/issues/1511)，
   * 照 dsh `session-persistence-jsonl/src/storage.ts:516-518` 的「關到一半的算已 flush」）。
   * **跳過只能放在全域那一層，不能放進 {@link flush} 自己**：`dispose()` 先設旗標再呼叫 `flush()`，放進去最後一次落盤就沒了。
   */
  get disposed(): boolean {
    return this.#disposed;
  }

  /**
   * 耐久屏障：排空到完全停穩，再要後端把東西真的寫下去。
   *
   * **這是唯一會響亮拒絕的地方。** 背景那條路被拒時只保留與 warn，下一次 flush 重試；
   * 重試再失敗，錯誤就往呼叫方走。
   *
   * @throws 排空或後端的 flush 失敗。
   */
  async flush(): Promise<void> {
    this.#cancelTimer();
    // 排到停穩：`#drain` 每次只送出當下看得到的那一批，中途進來的下一圈再送。
    while (this.#pending.length > 0) await this.#run();
    const accepted = this.#accepted;
    await this.#stored.flush();
    this.#flushed = accepted;
    this.#paused = undefined;
  }

  /**
   * 收掉：退訂、做最後一次 flush、關掉把手。呼叫第二次是 no-op。
   *
   * **會拒絕**，而且刻意的：收尾時吞掉寫入失敗，等於讓一次靜默的資料遺失看起來像正常
   * 關機。這跟遙測那個「後端 reject 只換一行 warn」的 `dispose` 是相反的選擇，理由見
   * 模組說明。
   *
   * flush 失敗照樣 `close()`（放租約、關檔），而且**兩個錯都留**：只有一個失敗就拋那一個，兩個都失敗拋
   * `AggregateError`（`errors` 依序是 flush、close；照 dsh `storage.ts:257-258`）——close 的錯不能蓋掉「哪些事件沒落盤」。
   *
   * @throws 最後那次 flush 或 `close()` 失敗；兩個都失敗時是 `AggregateError`。
   */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#cancelTimer();
    const failures: unknown[] = [];
    try {
      await this.flush();
    } catch (error: unknown) {
      failures.push(error);
    }
    try {
      await this.#stored.close();
    } catch (error: unknown) {
      failures.push(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        `會話日誌 flush 與 close 都失敗了：${failures.map(errorChain).join('; ')}`,
      );
    }
  }

  /**
   * 丟掉：退訂、取消窗口、只關把手，還沒送出的不送，**不做最後一次 flush**（[#1580](https://github.com/DemianLi/nexus-agent/issues/1580)）。
   * 給還沒發佈就組裝失敗的分叉子 thread：同 dsh `create` 失敗時只關掉還沒實體化的把手（`agent-loop/src/index.ts:688-702`，
   * `687f282e`），磁碟上不留東西。退訂、取消窗口在呼叫的當下同步做完，之後窗口不會再開（`#schedule` 看 `#disposed`）。之後再呼叫 {@link dispose} 是 no-op。
   *
   * @throws `close()` 失敗。
   */
  abandon(): Promise<void> {
    if (this.#disposed) return Promise.resolve();
    this.#disposed = true;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#cancelTimer();
    return this.#stored.close();
  }

  /** 開窗。**第一顆開，後續的加入但不重置截止時間**（dsh 同條）。暫停期間不開。 */
  #schedule(): void {
    if (this.#disposed || this.#paused !== undefined) return;
    if (this.#timer !== undefined || this.#pending.length === 0) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      // 背景這條路不拒絕給任何人——失敗已經在 `#drain` 裡保留、暫停並 warn 過了。
      // 不接住它會變成 unhandled rejection，在 Node 預設設定下直接殺掉行程。
      void this.#run().catch(() => {});
    }, this.#windowMs);
    // 一個等著寫的批次不該讓行程活下去。
    this.#timer.unref?.();
  }

  #cancelTimer(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** 序列化排空：同一時間只有一次 append 在飛。 */
  #run(): Promise<void> {
    this.#inflight ??= this.#drain().finally(() => {
      this.#inflight = undefined;
    });
    return this.#inflight;
  }

  /**
   * 把當下看得到的整批送出去。成功就從佇列前面移掉那麼多筆。
   *
   * 失敗時**整批留在頭上**（順序不動）、暫停自動路徑、warn 一行，然後往上拋——呼叫端
   * 是 {@link flush}（要聽見）或窗口（吞掉）。
   */
  async #drain(): Promise<void> {
    while (this.#pending.length > 0) {
      const batch = this.#pending.slice();
      try {
        await this.#stored.append(batch);
      } catch (error: unknown) {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.#paused = failure;
        this.#warn(
          `會話日誌寫入被拒，${this.#pending.length} 筆保留、自動寫入暫停，` +
            `下一次 flush 會重試：${failure.message}`,
        );
        throw failure;
      }
      // 等待期間可能又進來幾筆，所以移掉的是「送出去的那些」而不是全部。
      this.#pending.splice(0, batch.length);
      this.#accepted += 1;
    }
  }
}

/**
 * 把一次組裝的**每一份**會話日誌接上持久化。
 *
 * **接在註冊表上，不是接在一份日誌上。** 這是 dsh 的形狀（消費者訂的是 session 註冊表：
 * `for (const session of ctx.sessions.list()) …` 加 `ctx.on('session/created', …)`），
 * 也是這裡唯一正確的選擇：subagent 的日誌是**第一次有人要寫的時候才出生的**
 * （`SessionRegistry` 的偏離 1），接在進入點會漏掉它們，而且漏得沒有徵兆。
 *
 * @param sessions - 這次組裝的會話註冊表。
 * @param store - 後端。
 * @param options - `cwd` 與 `workspaceRoot` 進 header；`warn` 轉給每個協調器；`resumedRoot`
 *   是續接時 root 那一份**接著寫**的把手與它已存的筆數——給了就不替 root `create`（見
 *   {@link SessionPersistenceCoordinatorOptions.storedCount}）。subagent 那些照常 `create`：
 *   它們是這個行程新開的。
 *
 *   **`resumedRoot` 那條路把這裡建的 header 整個丟掉**，而那正是「續接不回填 `workspaceRoot`」
 *   自動成立的機制（[#504](https://github.com/DemianLi/nexus-agent/issues/504)）：一份舊日誌
 *   接回來之後 header 的 `version` 會升到這一版（那是 `jsonl-session-store.ts` 覆寫的），
 *   但**不會**長出這一格。同一個 run 目錄裡因此可能「root 沒有、subagent 有」——subagent
 *   那些日誌是這個行程新生的，它們的根就是這一次的根，所以那是對的，不要改成回填。
 *
 *   **接上的同時在註冊表登記一位排空者**（{@link SessionRegistry.onFlush}，#599）：
 *   `sessions.flush(log)` 只排空那一份，給一輪之中的耐久檢查點用
 *   （{@link ./session-checkpoint-policy.ts | sessionCheckpointPlugin}）。
 * @returns `flush()` 把每一份都排空（響亮）；`flushPending()` 只對有事件還沒過耐久屏障的那幾份做 `flush()`（響亮，#2689），其餘（含沒寫過事件的）連後端的 flush 都不叫；`dispose()` 退訂、退掉排空者並收掉每一份（響亮）；`abandon()` 同 `dispose()`
 *   但不做最後一次排空，只關把手（還沒發佈的分叉子 thread 組裝失敗時用，#1580）；`rootHeader()` 是 root 那一份檔的 header：
 *   新建的是這裡交給 `store.create` 的那一份，續接的是 `resumedRoot.header`；root 還沒接上、或續接沒給 header 時是 `undefined`
 *   （[#1599](https://github.com/DemianLi/nexus-agent/issues/1599)）。
 */
export function attachSessionPersistence(
  sessions: SessionRegistry,
  store: SessionStore,
  options: {
    readonly cwd?: string;
    readonly workspaceRoot?: string;
    readonly warn?: (message: string) => void;
    readonly resumedRoot?: {
      readonly stored: StoredSession;
      readonly storedCount: SessionLogOffset;
      /** 讀回來的那一份 header，只拿來交給 `rootHeader()`（#1599）；省略時續接的 root 的 `rootHeader()` 是 `undefined`。 */
      readonly header?: StoredSessionHeader;
    };
    /**
     * 建置版本、插件清單與設定雜湊（[#1025](https://github.com/DemianLi/nexus-agent/issues/1025)）：**這裡新建的每一份
     * header 都帶**（root 與 subagent），由入口算一次往下傳——這個套件不碰 git、不讀設定檔。`resumedRoot` 那一份
     * 不新建 header，所以續接的 root 留著最初那一份，同 `workspaceRoot`。
     */
    readonly buildMetadata?: SessionHeaderBuildMetadata;
    /**
     * root 用的模型型錄 id，**只進 root 的 header**，理由見 {@link StoredSessionHeader.modelEntryId}。
     */
    readonly rootModelEntryId?: string;
    /**
     * 分叉出來的 root（[#1580](https://github.com/DemianLi/nexus-agent/issues/1580)）：**只進 root 的 header**，照 dsh fork 建子會話的
     * `meta`（`session-controller/src/commands.ts:281-283`，`687f282e`）。`resumedRoot` 那一份不新建 header，所以兩個一起給沒有意義。
     */
    readonly rootLineage?: { readonly parentSession: string; readonly isSeeded: true };
    /** 照嵌入版設定檔開的 root（#2367）：**只進 root 的 header**，見 {@link StoredSessionHeader.profile}。 */
    readonly rootProfile?: 'embed';
    /**
     * 嵌入身分開的 root（#2370）：**只進 root 的 header**，見 {@link StoredSessionHeader.owner}。只能跟 `rootProfile` 一起給。
     */
    readonly rootOwner?: {
      readonly owner: StoredSessionOwner;
      readonly embedOrigin: StoredSessionEmbedOrigin;
    };
    /**
     * 批次窗口，毫秒。省略即 {@link DEFAULT_PERSISTENCE_WINDOW_MS}。
     *
     * **一路轉發給每一份協調器**——這個行程裡的每一條會話（root 與 subagent）共用同一個
     * 節奏。那是刻意的：窗口描述的是**這一台機器的落盤代價**，不是某一條會話的性質。
     */
    readonly windowMs?: number;
  } = {},
): {
  flush(): Promise<void>;
  flushPending(): Promise<void>;
  dispose(): Promise<void>;
  abandon(): Promise<void>;
  rootHeader(): StoredSessionHeader | undefined;
} {
  const coordinators: SessionPersistenceCoordinator[] = [];
  /** 見回傳值的 `rootHeader`。 */
  let rootHeader: StoredSessionHeader | undefined;
  /** 這一組裡每一份的會話 id，給聚合錯誤指名用。 */
  const idOf = new Map<SessionPersistenceCoordinator, string>();
  /** 同一批協調器，按日誌找——耐久檢查點問的是「這一份」，不是全部（#599）。 */
  const byLog = new Map<SessionLog, SessionPersistenceCoordinator>();
  const unobserve = sessions.observe((entry) => {
    const { address, log } = entry;
    // **新建的 root 由這裡寫 header，所以切點與 header 一致由這裡斷言**（#1580，PR #1908 審查帶來的第 2 件）：照 dsh 建構時的檢查
    // （`core/session/src/index.ts:668-688`，`687f282e`），帶 inherited 標記的日誌必須標 `isSeeded`，反過來也一樣。不等下次讀盤才抓
    // （`session-log-validation.ts`），在寫出第一個位元組之前就拒。續接的 root 不新建 header，不在這裡管。
    if (
      address.kind === 'root' &&
      entry.resume === undefined &&
      options.resumedRoot === undefined
    ) {
      const seeded = log.inheritedEventCount > 0;
      if (seeded !== (options.rootLineage !== undefined)) {
        throw new Error(
          seeded
            ? `會話 "${log.sessionId}" 的日誌帶分叉前綴（切點 ${String(log.inheritedEventCount)}），落盤卻沒給 rootLineage：header 會少標 isSeeded。`
            : `會話 "${log.sessionId}" 給了 rootLineage，日誌卻沒有 inherited 的 session/end-seed。`,
        );
      }
    }
    const header: StoredSessionHeader = {
      version: SESSION_LOG_FORMAT_VERSION,
      id: log.sessionId,
      createdAt: Date.now(),
      ...(options.cwd !== undefined && { cwd: options.cwd }),
      // 沒跑在工作區底下就不寫這一格（#504）。**缺席與空字串不是同一件事**：續接的守衛
      // 對「沒記」放行，而對任何記下來的值逐字比。
      ...(options.workspaceRoot !== undefined && { workspaceRoot: options.workspaceRoot }),
      // 血緣：subagent 那些的 id 是 `<root>/<runId>`，root 就是它的父。`origin` 說它是 spawn 出來的（#1579，照 dsh），
      // 分叉也帶 `parentSession`，所以「是不是子代理」不能只看血緣。
      ...(address.kind === 'subagent' && {
        parentSession: sessions.root.sessionId,
        origin: 'subagent' as const,
      }),
      ...(address.kind === 'root' &&
        options.rootLineage !== undefined && {
          parentSession: options.rootLineage.parentSession,
          isSeeded: options.rootLineage.isSeeded,
        }),
      ...(options.buildMetadata !== undefined && {
        build: options.buildMetadata.build,
        plugins: options.buildMetadata.plugins,
        ...(options.buildMetadata.configHash !== undefined && {
          configHash: options.buildMetadata.configHash,
        }),
      }),
      ...(address.kind === 'root' &&
        options.rootModelEntryId !== undefined && { modelEntryId: options.rootModelEntryId }),
      ...(address.kind === 'root' &&
        options.rootProfile !== undefined && { profile: options.rootProfile }),
      ...(address.kind === 'root' &&
        options.rootOwner !== undefined && {
          owner: options.rootOwner.owner,
          embedOrigin: options.rootOwner.embedOrigin,
        }),
    };
    // 接回來的有兩種：root 由入口在建構時給（`resumedRoot`），子代理冷復活（#1271）由執行期開日誌時帶在 entry 上。
    const resumed =
      entry.resume !== undefined
        ? { stored: entry.resume.stored, storedCount: SessionLogOffset(entry.resume.events.length) }
        : address.kind === 'root'
          ? options.resumedRoot
          : undefined;
    const coordinator = new SessionPersistenceCoordinator({
      log,
      stored: resumed?.stored ?? store.create(header),
      ...(resumed !== undefined && { storedCount: resumed.storedCount }),
      ...(options.warn !== undefined && { warn: options.warn }),
      ...(options.windowMs !== undefined && { windowMs: options.windowMs }),
    });
    coordinators.push(coordinator);
    byLog.set(log, coordinator);
    idOf.set(coordinator, log.sessionId);
    // 記憶體裡那一份 header（#1599）：搜尋拿它跟盤上那份比，照 dsh 拿活會話的 `session.header` 比（`session-query-sqlite/src/index.ts:552`）。
    // 只有這一份是真的寫進檔的那份；入口手上的同名 header（例如分叉給 placer 看的）`createdAt` 是另一次取的時間。
    if (address.kind === 'root') {
      rootHeader = resumed === undefined ? header : options.resumedRoot?.header;
    }
    // **續接的 root 記下這一次實際載入的清單**（#1138）：header 沿用最初那一份，這一顆補上「後來是誰接手的」。
    // 協調器已經接上，所以這一筆會跟著落盤。前一顆是同樣內容的 `session/resumed` 就不疊——空轉的續接不讓日誌長。
    if (resumed !== undefined && options.buildMetadata !== undefined) {
      const data = {
        build: options.buildMetadata.build,
        plugins: options.buildMetadata.plugins,
        ...(options.buildMetadata.configHash !== undefined && {
          configHash: options.buildMetadata.configHash,
        }),
      };
      const tail = log.events.at(-1);
      if (tail?.type !== 'session/resumed' || JSON.stringify(tail.data) !== JSON.stringify(data)) {
        log.append('session/resumed', data, { ignorable: true });
      }
    }
  });
  // **耐久檢查點的後端那一側**（#599）：同 dsh 的 jsonl 後端在 `session/flush` 上掛 listener、
  // 按 session 找自己的寫把手。不是這一組接上的日誌就不理——那一份不歸這裡寫。
  const unflush = sessions.onFlush(async (log) => {
    await byLog.get(log)?.flush();
  });
  return {
    rootHeader: () => rootHeader,
    // **每一份都做完再報**（#1511，照 dsh `session-persistence/src/index.ts:168-180`）：某一份失敗不擋住排在它後面的，
    // 失敗的聚合成一個 `AggregateError`，message 嵌入每一份的會話 id 與原因鏈（只印 message 的人也看得到）。
    // 已經開始收尾的跳過：它的 `dispose()` 自己會做最後一次 flush 並負責報錯。
    async flush() {
      const failures: Error[] = [];
      for (const coordinator of [...coordinators]) {
        if (coordinator.disposed) continue;
        try {
          await coordinator.flush();
        } catch (error: unknown) {
          failures.push(
            new Error(`會話 "${idOf.get(coordinator) ?? '?'}" flush 失敗`, { cause: error }),
          );
        }
      }
      throwAggregate(failures, '會話日誌 flush 失敗');
    },
    // **只排還沒過耐久屏障的那幾份**（#2689）：其餘的不叫 `flush()`，因為 JSONL 後端（`jsonl-session-store.ts` 的 `flush`）對還沒寫過的會話會在 flush 時建出一個空檔，
    // 給別的行程看的排空不該讓一條沒講過話的會話落盤。報錯同 `flush`。
    async flushPending() {
      const failures: Error[] = [];
      for (const coordinator of [...coordinators]) {
        if (coordinator.disposed || !coordinator.unflushed) continue;
        try {
          await coordinator.flush();
        } catch (error: unknown) {
          failures.push(
            new Error(`會話 "${idOf.get(coordinator) ?? '?'}" flush 失敗`, { cause: error }),
          );
        }
      }
      throwAggregate(failures, '會話日誌 flush 失敗');
    },
    // **每一份都收完再報**：照舊倒著收、一份接一份（不並行），每份各自接住，`coordinators` 與 `byLog` 一定清掉。
    // 收尾失敗的那份不能讓排在它後面的（包括 root）漏收——漏收的是最後一次 flush、關檔與寫租約。
    async dispose() {
      unobserve();
      unflush();
      const failures: Error[] = [];
      try {
        // 倒著收，同 `agent-factory.ts` 收 runner 的順序。
        for (const coordinator of [...coordinators].reverse()) {
          try {
            await coordinator.dispose();
          } catch (error: unknown) {
            failures.push(
              new Error(`會話 "${idOf.get(coordinator) ?? '?'}" 收尾失敗`, { cause: error }),
            );
          }
        }
      } finally {
        coordinators.length = 0;
        byLog.clear();
        idOf.clear();
      }
      throwAggregate(failures, '會話日誌收尾失敗');
    },
    // **丟掉，不排空**（#1580，見協調器的 `abandon`）：退訂與每一份的同步那一半在呼叫當下做完，之後才等關把手。
    async abandon() {
      unobserve();
      unflush();
      const closing = [...coordinators].reverse().map((coordinator) => ({
        id: idOf.get(coordinator) ?? '?',
        done: coordinator.abandon(),
      }));
      coordinators.length = 0;
      byLog.clear();
      idOf.clear();
      const failures: Error[] = [];
      for (const { id, done } of closing) {
        try {
          await done;
        } catch (error: unknown) {
          failures.push(new Error(`會話 "${id}" 丟棄時關把手失敗`, { cause: error }));
        }
      }
      throwAggregate(failures, '會話日誌丟棄失敗');
    },
  };
}

/** 有錯就拋 `AggregateError`，message 串進每一份的原因鏈；沒錯什麼都不做。 */
function throwAggregate(failures: readonly Error[], what: string): void {
  if (failures.length === 0) return;
  throw new AggregateError(
    failures,
    `${what}（${String(failures.length)} 份）：${failures.map(errorChain).join('; ')}`,
  );
}

/**
 * `setTimeout` 收得住的最大延遲。
 *
 * **超過它不是「窗口更長」，是窗口消失**：Node 對超出 32 位元的延遲印一行警告然後**立刻**
 * 觸發，於是 `windowMs: 1e10` 的實際行為跟 `windowMs: 0` 一樣——每一顆事件各寫一次。
 * 這個方向的壞值最貴，因為它長得像「我把落盤調得很懶」而實際上是最勤的那一種，所以擋在
 * schema 上，載入期就失敗。
 *
 * 同 `@nexus/plugin-telemetry-otel` 對 `shutdownTimeoutMillis` 的檢查，也同 dsh
 * （`packages/util/timeout/src/index.ts:25` 的 `MAX_TIMER_DELAY_MS`，`ddefc45`）。
 */
export const MAX_PERSISTENCE_WINDOW_MS = MAX_TIMER_DELAY_MS;

/**
 * 這個條目的 plugin 名。
 *
 * 刻意不是條目的 `id`——id 是使用者的 patch 改得動的字串，同
 * {@link ./tool-result-pruner.ts | TOOL_RESULT_PRUNER_PLUGIN_NAME}。
 */
export const SESSION_PERSISTENCE_PLUGIN_NAME = 'session-persistence';

/**
 * 條目收的設定。一格，`strictObject`：多寫一個欄位是打錯字，不是擴充點。
 *
 * **下限是 0 而不是 1**：`windowMs: 0` 是「不批次，每一顆事件各寫一次」，一個講得出來的
 * 部署選擇（同 dsh `settings-file` 的 `debounceMs`，它的 `z.number().min(0)` 與專門測零值
 * 的那條 spec）。上限見 {@link MAX_PERSISTENCE_WINDOW_MS}。
 */
export const sessionPersistenceConfigSchema = z.strictObject({
  /** 見 {@link DEFAULT_PERSISTENCE_WINDOW_MS}。 */
  windowMs: z
    .number()
    .int()
    .min(0)
    .max(MAX_PERSISTENCE_WINDOW_MS)
    .default(DEFAULT_PERSISTENCE_WINDOW_MS),
});

/** {@link sessionPersistenceConfigSchema} 驗完的形狀。 */
export type SessionPersistenceConfig = z.infer<typeof sessionPersistenceConfigSchema>;

/**
 * 落盤批次窗口的**設定條目**（[#457](https://github.com/DemianLi/nexus-agent/issues/457)／
 * [#529](https://github.com/DemianLi/nexus-agent/issues/529)）。
 *
 * **這一顆不裝功能，只講設定**，`apply` 是空的、也不註冊服務。
 *
 * ## 為什麼是空的 `apply`
 *
 * 同一份出貨清單上，`@nexus/core` 那幾列（#456）的消費者是 `foldRegistry`，**註冊表就在
 * 手上**，所以它們的 `apply` 提供一顆服務、fold 去讀。這一列做不到那件事：它的兩個消費點
 * 是 `cli.ts` 與 `serve.ts` 裡呼叫 {@link attachSessionPersistence} 的那兩行，跑在
 * `createCliAgent` **回來之後**——而那個函式一格註冊表都沒有回傳。
 *
 * 更硬的理由是**壽命**：窗口描述的是那一顆 `SessionStore` 的寫入節奏，而 store 在 serve 上
 * 是**整台伺服器一份**；註冊表在 serve 上是**一條 thread 一份**。拿 per-thread 的服務去供
 * per-process 的資源，第二條 thread 進來那天就對不上了。
 *
 * 所以值由 `harness/apps/harness` 的 `startupSetting` 在起動期解一次、往下傳一份——形狀上仍是
 * 「值從一個地方來」，機制上不是服務。那條退讓登記在 #529 上，射程是 `startupSetting`
 * 的呼叫者。
 *
 * ## 與 dsh 的關係
 *
 * **dsh 對這個值沒有意見。** 它的 `@deepseek-ai/dsh-session-persistence-jsonl` 只收兩格
 * （`root`、`compression`，`packages/session/session-persistence-jsonl/src/index.ts:236-239`，
 * `ddefc45`），沒有批次窗口——因為 dsh 的批次是**呼叫端傳一整批**
 * （`packages/session/session-persistence/src/handle.ts:86-94`：「Append a contiguous batch」），
 * 不是我們這種計時器攢批。所以這一列的形狀抄的是同一份清單上 core 那幾列，不是抄 dsh 的
 * 某一列；這不是「表達不出來」的偏離，是標準沒有這個旋鈕。
 *
 * ## 這一列關不掉
 *
 * `disabled: true` 在載入期當場拋（`harness/apps/harness` 的 `PROTECTED_ENTRY_REASONS`）。理由同
 * 起動期那幾列：`startupSetting` 把關掉的那一列當成沒有那一列，於是回到 schema 的預設值
 * ——落盤照樣批次、照樣是 10 毫秒，只有讀設定的人以為自己關掉了什麼。
 */
export const sessionPersistencePlugin: NexusPlugin<SessionPersistenceConfig> = {
  name: SESSION_PERSISTENCE_PLUGIN_NAME,
  Config: sessionPersistenceConfigSchema,
  apply: (_registry: PluginRegistry, _config: SessionPersistenceConfig): void => {
    // 空的，見檔頭：組裝期沒有消費者，發一顆服務只會讓人以為有人在讀。
  },
};

export default sessionPersistencePlugin;
