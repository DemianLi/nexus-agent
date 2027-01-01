/**
 * serve 每條 thread 組裝時重讀一次清單。
 *
 * ## 換得到的與換不到的
 *
 * 重讀用的是同一個 `loadDefaultPlugins`、同一份 env、home 層與 `--patch`，所以改了 home 層的 `cordis.yml`，下一條新 thread
 * 看得到：列的掛與不掛、組裝期讀的設定（https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/plugin-reload-classification-2026-10-08.md 的 B、C 表）。**換不到程式碼版本**：
 * `import()` 有 ESM 快取，同一個 specifier 第二次拿到的是同一個模組物件；換版本是版本路由的事（決議 §3-2 第 6 條）。
 *
 * 起動期讀一次的列（{@link ThreadPluginListOptions.startupRead}）照舊到重啟才生效：重讀時它的值跟執行中的不同，就在伺服器
 * 日誌記一句「已儲存，待重啟」，同一個值只講一次，不讓它靜靜不生效。
 *
 * ## 掉了的列
 *
 * - **必掛的列掉了，只讓這一條 thread 建不起來**：拋跟啟動那一次同一種 `StartupError`，伺服器照常，下一條再讀一次。
 *   不沿用上一份讀得起來的清單：那會讓「改壞了」靜靜不生效。
 * - **組 thread 時才掉、又擋得住工具的列**：啟動試組掉了照樣起來，之後每一條 thread 都再組裝它一次，掉了那條就建不起來。
 * - **可少掛的列，同一列的設定沒變就一直算沒掛**：啟動試組掉了的列、讀清單時掉了的列，都以「列 id 加那一列疊完的宣告」
 *   記成已知，不每條 thread 重試、各印一次——同啟動那一段的性質。那一列的宣告一改，下一條 thread 就重新試它；重試又
 *   掉了，新的宣告也記成已知（{@link ThreadPluginReader.noteDropped}），讀清單時新掉的列在伺服器日誌記一次；
 *   之後同一個掉法不重講，恢復過又掉、或掉法變了（宣告、掉在哪一步，掉在 `requires` 的還看原因）就再記一次。
 *   啟動試組沒掉、某一條 thread 組裝時才掉的列不在這條規則裡，照舊只在那一條不掛。
 * - **試組掉在 `requires` 的列，紀錄有新的被接受改動時重試一次**：掉的原因可能在別的列——A 自己什麼都沒錯、錯在它依賴的
 *   B 不在，B 之後被打開，A 的宣告沒變，照上一條永遠不回來，要重啟 serve。所以這一階段記住的鍵多帶「當時紀錄裡最新一筆被接受的 `seq`」
 *   （{@link LoadedPluginConfig.acceptedSeq}）：serve 跑著時 `--patch`、出貨設定、環境變數都不變，依賴的列在不在只會因為紀錄
 *   改了而變。對得上就照上一條不重試；對不上，下一條 thread 重新組裝它一次，又掉了就用新的 `seq` 記住（只重試一次）。
 *   **只動 `requires` 這一階段**：`module`、`config`、`apply` 照上一條不變。相容層的 `requires` 檢查排在 `apply` 之後
 *   （`harness/packages/nexus-core/src/load.ts`），重試一次就是真的跑一次 `apply` 再撤掉，所以不能每條 thread 都試。
 *   「被接受」用 `isAcceptedRecord`：`failed`、`rejected` 是只記不折的筆，要是算進去，重試又掉時記下的那一筆 `failed`
 *   就會讓下一條 thread 再試一次，永遠停不下來。不處理的邊角：B 因為工作區而 `apply` 失敗、連帶 A 掉在 `requires`，
 *   B 自己也照上一條不重試，所以 A 等到紀錄有改動才回來，跟 B 的待遇一致。
 *
 * 讀清單交出的警告（例如 patch 指到不存在的 id）也只記一次，進伺服器日誌。
 *
 * ## 已儲存 vs 執行中的對照
 *
 * 每次讀完清單、與啟動那一刻，這裡算一份「磁碟上現在的」對「啟動時讀進去的」逐列對照，交給 `publishSnapshot`（serve 寫成
 * home 底下的 JSON 檔，見 `plugin-snapshot.ts`）。**「已儲存，待重啟」的判定只有一處**：`plugin-row-state.ts` 的
 * `snapshotsDiffer`，日誌那一句（`reportStartupDrift`）與快照的 `sync` 同一支。`rowKey`、`snapshotOf` 也從那裡來。
 *
 * ## 偏離登記
 *
 * 插件設定的變更是組 thread 時拉、只給新 thread，不推給已開的會話，歸在決議 https://github.com/DemianLi/nexus-agent/blob/archive/docs-2026-11/.docs/decisions-2026-10-11.md §3-2 第 6 條（插件更新只給新對話）。清單由變更紀錄導出（決議 §3-5），
 * 重讀時一起讀；列不在 Loader 的樹上，因為插件還在相容層，上樹跟著逐顆搬出相容層一起做（`cordis-root.ts` 偏離登記）。
 *
 * ## `--patch` 蓋到哪幾列要讓人看得到
 *
 * `--patch` 是部署端在命令列給的、不經過紀錄的路，稽核看不到，所以啟動與重讀時把它蓋到的列
 * 記進日誌（內容變了才再記）與快照（`layers.overlays`、每列 `unaudited`）。
 *
 * ## 掛不上的列也進變更紀錄
 *
 * 每次重讀把整份掉了的列交給記錄器（{@link ThreadPluginListOptions.recorder}），**不看上面那幾個「已知掉了」的集合**：
 * 它們的鍵是「列 id 加宣告」，紀錄的去重鍵是「列 id 加歸因到的 `seq`」；宣告改回舊值時這裡不重試、也就不會再掉，那一次的
 * `failed` 只有每次都交進去、由紀錄決定才記得到。必掛的列掉了要拋之前，先等它寫完（上限 2 秒）。規則在
 * `plugin-failure-recorder.ts`。
 *
 * ## per-thread 的前台怎麼知道一列好了
 *
 * 前台自己不組裝對話，掉過的列在它的樹上也不會再試。一列掛上了還是沒掛上，由對話行程每組裝一次回報
 * （{@link ThreadPluginListOptions.onResults} → {@link ThreadPluginReader.noteResults}）：
 *
 * - 只管前台看過它掉的列；沒掉過的列收到回報，快照不變、也不讀磁碟。
 * - `acceptedSeq` 與宣告的摘要都**等於**磁碟現在這一份才收。不是取較大的：紀錄檔被換掉時序號會變小。
 * - 比時間：樹上掛的、組 thread 的，各要比已知最後一次那一步的失敗**晚開始**，掛上才算數；分不出先後就算掉了。
 *   兩步分開比，因為預熱的行程在修好之前就把列掛上樹、修好之後才組 thread。
 * - 沒掛上的不分掉在哪一步、也含插件自己停用的都回；宣告停用的不回。對話行程沒回報就死了，在那之前掛上的都不再算數。前台自己也看到它自己停用的，快照照舊寫停用。
 * - 只改快照寫的狀態，不動要不要重試（`knownAssembly`、`requiresSeq`）與「新掉」的歸因（`lastResult`）。
 *
 * @module
 */

import { randomUUID } from 'node:crypto';

import type { NexusPlugin, PluginEntry } from '@nexus/core';

import { declarationDigest, resultClock } from './assembly-results.js';
import type { AssemblyResults, RowResult } from './assembly-results.js';
import { failedRowsOf } from './plugin-failure-recorder.js';
import type { FailedRow, FailureRecorder } from './plugin-failure-recorder.js';
import type { LoadedPluginConfig, PluginConfigWarn, StartupDrop } from './plugin-config.js';
import {
  createLiveVersionTable,
  liveBindingsOf,
  withVariant,
  type LiveRowBinding,
} from './plugin-live-versions.js';
import { KERNEL_HOST_SERVICES } from './kernel-tree.js';
import { buildPluginSnapshot, mcpDigestAt } from './plugin-snapshot.js';
import type { PluginSnapshot, SnapshotSource } from './plugin-snapshot.js';
import { rowKey, snapshotOf, snapshotsDiffer } from './plugin-row-state.js';
import type { RowGap, RowGaps } from './row-gaps.js';
import {
  auditStartupEntries,
  describeDrop,
  optionalEntriesOf,
  StartupError,
  type StartupAuditOptions,
} from './startup-audit.js';

/** 一條 thread 組裝用的那份清單。 */
export interface ThreadPluginList {
  /**
   * 這一次讀出來的結果，`plugins` 與 `rows` 已換成標過已知掉了的列的那一份：查 id 與模組名（`assemblyDropsOf`、
   * `describeWarnings`）、會話 header 的清單與雜湊（`entries`）都從這裡拿。
   */
  readonly loaded: LoadedPluginConfig;
  /** 交給組裝的清單：已知掉了、宣告沒變的列標成 `disabled: true`。 */
  readonly plugins: readonly PluginEntry[];
  /** 這一份裡可以少掛的條目（`optionalEntriesOf`）。 */
  readonly optionalEntries: ReadonlySet<PluginEntry>;
}

/** {@link createThreadPluginList} 的輸入。 */
export interface ThreadPluginListOptions {
  /** 讀一次清單，同啟動那一次的 `loadDefaultPlugins` 與參數，警告交給 `warn`。 */
  readonly load: (warn: PluginConfigWarn) => Promise<LoadedPluginConfig>;
  /** 啟動那一次讀出來的結果。 */
  readonly startup: LoadedPluginConfig;
  /** 啟動試組掉了的條目（取自 `startup.plugins`；組裝點自己加的外掛不在清單上，略過）。 */
  readonly trialDropped: Iterable<PluginEntry>;
  /** 必掛名單怎麼算，同啟動那一次。 */
  readonly audit: StartupAuditOptions;
  /** 起動期讀一次的設定列：值以啟動那一份為準，重讀時不同就記「已儲存，待重啟」。 */
  readonly startupRead: readonly NexusPlugin<unknown>[];
  /**
   * 「已儲存，待重啟」那句冒號後面講的生效時機。省略是 `single` 的：新對話照舊用啟動時的值。
   * per-thread 的前台另給：值在每個對話行程起動時讀，之後起來的就用新值。
   */
  readonly startupReadEffect?: string;
  /** 伺服器日誌（info）。 */
  readonly log: (line: string) => void;
  /** 要人處理的那幾句（讀清單的警告、未稽核的覆蓋層、掛不上的列）的出口（warn）；省略就走 `log`。 */
  readonly warn?: (line: string) => void;
  /**
   * 啟動試組掉了的列（`assemblyDropsOf(startup, trial.dropped)`），帶著掉在哪一步。省略時對照快照把它們記成 `apply`。
   */
  readonly trialDrops?: readonly (Pick<StartupDrop, 'id' | 'stage' | 'fatal'> & {
    readonly message?: string;
  })[];
  /**
   * 把掉了的列記進變更紀錄。**每次重讀都把整份掉了的列交進去**，包括被「已知掉了」壓成停用、這一條沒有重試的列：
   * 「已知」的鍵是列 id 加宣告，紀錄的去重鍵是列 id 加歸因到的 `seq`，兩個不是同一把尺；改了又改回舊值的宣告不會重試、
   * 也不會再掉，那一次的 `failed` 只有靠每次都交進去才記得到。要不要記由紀錄決定（`plugin-failure-recorder.ts`）。
   */
  readonly recorder?: Pick<FailureRecorder, 'note' | 'flush'>;
  /**
   * 每次讀完清單、啟動那一刻（{@link ThreadPluginReader.snapshot}）算出來的「已儲存 vs 執行中」對照。
   * **不拋**：寫不出來不能讓一條 thread 建不起來，由實作自己吞掉並記日誌。省略就不算。
   */
  readonly publishSnapshot?: (snapshot: PluginSnapshot) => Promise<void> | void;
  /** 對話行程用：每讀一次清單，把缺服務的與內核不收的整份交出去（沒有就是空的），由前台講。 */
  readonly onGaps?: (gaps: readonly RowGap[]) => void;
  /** 對話行程用：每組裝一次，把沒停用的列的結果交出去（知道幾列就幾列）。 */
  readonly onResults?: (results: AssemblyResults) => void;
  /** 列由內核掛的行程：啟動那一份還沒真的掛，掉了的列每讀一次清單就重試一次。 */
  readonly kernelRows?: boolean;
  /** 比先後用的鐘，測試給固定的。省略即 {@link resultClock}。 */
  readonly clock?: () => number;
  /** 啟動那一份是什麼時候開始讀、什麼時候讀完的（{@link clock} 的值）。省略即現在。 */
  readonly startupTime?: { readonly startedAt: number; readonly endedAt: number };
  /** 前台用：缺服務的列哪些講過，跟 {@link onGaps} 交來的共用一份。 */
  readonly toldGaps?: RowGaps;
  /** serve 實際跑在組合模式：對照快照把改過的 MCP 列記成待重啟。 */
  readonly composition?: boolean;
  /** 算快照用的時間，測試給固定的。省略即現在。 */
  readonly now?: () => Date;
  /**
   * 活著的設定版本：給了就維護「列 id → 宣告簽章 → thread」那張表，{@link ThreadPluginReader.liveBindings} 才有東西可回。
   * `sign` 把簽章（含設定明文）換成寫進檔的帶鍵雜湊，快照每列多選填的 `live` 靠它；沒給就不算 `live`（快照照舊）。
   * 不發快照的對話行程只給前者。
   */
  readonly liveVersions?: { readonly sign?: (signature: string) => string };
  /** 磁碟上這一刻每一列 MCP 宣告的 HMAC（`mcpDigestsOnDisk`），讀不起來就拋。 */
  readonly mcpDigestsOnDisk?: () => ReadonlySet<string>;
}

/** 組裝時掉了的一個條目；`drop` 的形狀是 `AssemblyDrop`（`agent-factory.ts`）的子集，省略時對照快照記成 `apply`。 */
export interface AssemblyDropInput {
  readonly entry: PluginEntry;
  readonly drop?: {
    readonly stage: StartupDrop['stage'];
    readonly message?: string;
    readonly origin?: { readonly id: string };
  };
}

/** 讀清單的那一支。 */
export interface ThreadPluginReader {
  /**
   * 讀一次，給一條要組裝的 thread。
   *
   * @returns 那條 thread 用的清單。
   * @throws {PluginConfigError} 任何一層讀不了、形狀不合；必掛的列掉了是其中的 `StartupError`，訊息同啟動那一次。
   */
  read(): Promise<ThreadPluginList>;
  /**
   * 前台自己清單上的列（列 id → 模組名）：啟動那一份、最近一次重讀、與現在重讀一次的聯集，掉了的列也算。
   * 認對話行程回報的列用（`front-plugin-failures.ts` 的 `wireFrontPluginFailures`）；重讀不動快照、不講警告。
   */
  knownRows(): Promise<ReadonlyMap<string, string>>;
  /**
   * 組裝之後交回這一條掉了的條目。啟動試組掉過的列，宣告改了重試又掉，新的宣告記成已知，之後的 thread 不再試。
   *
   * **同時記下每一列這一次組裝的結果**（掛上或掉了）：清單上沒停用、也不在 `dropped` 裡的列就是掛上了。
   * 「新掉」（上一次組裝或重讀還掛著、這一次掉了）要在更新之前算，所以由這裡一併回傳。
   *
   * @param list - 這一條用的那份（{@link read} 的回傳）。
   * @param dropped - 組裝時掉了的條目。
   * @returns 這一次**新掉**的列 id，交給變更紀錄的記錄器當 `newlyDropped`。
   */
  noteDropped(list: ThreadPluginList, dropped: readonly AssemblyDropInput[]): ReadonlySet<string>;
  /**
   * 組裝**失敗**（不能少掛的列掉了、拋之前）：算新掉的並記下它們掉了。
   *
   * 跟 {@link noteDropped} 分開：組裝沒走完，其餘的列掛沒掛上不知道，所以只改掉了的那幾列；也不動「已知組裝掉了」
   * 的重試記憶（重試的行為不改）。啟動試組掉過的列另外記成現在會擋對話，並重寫一次對照快照。
   *
   * @param list - 這一條用的那份（{@link read} 的回傳）。
   * @param dropped - `AssemblyDropError.dropped` 換成的 `assemblyDropsOf`。
   * @returns 這一次新掉的列 id。
   */
  noteAssemblyFailure(
    list: ThreadPluginList,
    dropped: readonly StartupDrop[],
  ): Promise<ReadonlySet<string>>;
  /** 前台用：收一個對話行程回報的組裝結果（{@link ThreadPluginListOptions.onResults}），收了就重寫快照。規則見檔頭。 */
  noteResults(results: AssemblyResults): Promise<void>;
  /** 前台用：一個對話行程沒回報結果就死了。看不出是哪一列，在那之前掛上的都不再算數，要等之後才讀清單的行程掛上並回報；有改變才重寫快照。 */
  noteLostProcess(): Promise<void>;
  /**
   * 「已儲存 vs 執行中」的對照。啟動時呼叫不帶引數：已儲存的就是啟動那一份，每一列都是 `same`。
   *
   * @param saved - 這一刻磁碟上的那一份；省略即啟動那一份。
   */
  snapshot(saved?: ThreadPluginList): PluginSnapshot;
  /**
   * 一條 thread **組裝成功之後**綁上它實際掛上的列，並把這一刻的快照寫一次。沒給 `liveVersions` 就什麼也不做。
   *
   * 寫的是**最近一次讀到的那一份**當「已儲存」，不是這條 thread 自己讀到的：兩條 thread 同時組裝時，慢的那一條不該把
   * 較新的那一份蓋回去。**只綁 root thread id**——子代理沿用 root 那一份，呼叫端不要替它們呼叫。
   *
   * @param threadId - root thread id。
   * @param list - 這條 thread 用的那份（{@link read} 的回傳）。
   * @param dropped - 這條 thread 組裝時掉了的條目（`built.dropped`）。
   * @returns 放掉：只動記憶體、不寫檔（關機時整批拆掉，不各自 fsync 一次）；呼叫第二次是空操作。
   */
  bindThread(
    threadId: string,
    list: ThreadPluginList,
    dropped: readonly AssemblyDropInput[],
  ): Promise<() => void>;
  /**
   * 把這一刻的快照再寫一次：閒置逐出放掉一條 thread 的 live 綁定之後呼叫，
   * 讓 `plugin-snapshot.json` 不再列這條 thread。沒給 `liveVersions`（快照裡本來就沒有 `live`）或還沒讀過清單就什麼也不做。
   *
   * 「已儲存」取最近一次 {@link read} 的那份，理由同 {@link bindThread}。**不拋**：寫檔失敗由寫檔那一支記一次警告、照常往下走
   * （`plugin-snapshot.ts` 的 `PluginSnapshotWriter.publish`），所以不會擋住逐出。
   */
  republishSnapshot(): Promise<void>;
  /**
   * 這條 thread 在這個行程裡綁著的那幾列：per-thread 的對話行程答前台用。組合模式的 MCP 列只講跟磁碟上這一刻的一不一樣，
   * 不帶網址，也不帶摘要。
   * 沒給 `liveVersions` 或還沒綁是 `undefined`。
   */
  liveBindings(threadId: string): readonly LiveRowBinding[] | undefined;
  /**
   * 綁上**別的行程**組裝的 thread：per-thread 的前台拿對話行程回報的 {@link liveBindings}，快照照樣列它。
   * 沒給 `liveVersions` 不維護表（快照沒有 `live`），但照樣讀一次磁碟、講該講的話、寫快照。
   *
   * 組合模式的 MCP 列（帶 `onDisk`）用 `ask` 再問一次，回「跟磁碟上一樣」就認成這個前台讀到的那一份。回不一樣、問不到，
   * 或問的前後磁碟變了，就是認不出來：配自己的代號、不是 current，之後每次重寫快照前再問，設定改回來就認得回來。
   *
   * @param ask - 再問一次那條 thread；問不到回 `undefined`，不拋。
   * @returns 放掉並重寫快照；呼叫第二次是空操作。
   */
  bindElsewhere(
    threadId: string,
    bindings: readonly LiveRowBinding[],
    ask?: () => Promise<readonly LiveRowBinding[] | undefined>,
  ): Promise<() => Promise<void>>;
}

/** 前台看過它掉的一列：兩步各自最後一次失敗的時間，與最後收下的那次掛上（之後又失敗也留著）。 */
interface WatchedRow {
  tree: number;
  thread: number;
  mounted?: { readonly tree: number; readonly thread: number };
}

const NEVER = -1;

interface TreeState {
  /** 列 id 加宣告；掉在 `requires` 的再加 `acceptedSeq`。 */
  readonly key: string;
  readonly mounted: boolean;
  /** 掛著的是最早從什麼時候起，掉了的是什麼時候知道的。 */
  readonly at: number;
}

/** 宣告是啟用、也沒掉，交給組裝的那一顆卻停用的列：插件自己停用的，與已知組裝掉了的。 */
function turnedOffOf(loaded: LoadedPluginConfig, plugins: readonly PluginEntry[]): Set<string> {
  const off = new Set<string>();
  for (const entry of plugins) {
    const id = loaded.rows.get(entry)?.id;
    if (id === undefined || entry.disabled !== true) continue;
    if (loaded.entries[loaded.ids.indexOf(id)]?.disabled !== true) off.add(id);
  }
  for (const { id } of loaded.dropped) off.delete(id);
  return off;
}

/** 宣告是啟用、這一份卻沒掛的列，各掉在哪一步。{@link turnedOffOf} 的沒有掉法，算 `apply`。 */
function notMountedOf(
  loaded: LoadedPluginConfig,
  plugins: readonly PluginEntry[],
): Map<string, StartupDrop['stage']> {
  const stages = new Map<string, StartupDrop['stage']>();
  for (const id of turnedOffOf(loaded, plugins)) stages.set(id, 'apply');
  for (const { id, stage } of loaded.dropped) stages.set(id, stage);
  return stages;
}

/** 前台綁著、但還有 MCP 列認不出是哪一份的一條 thread。 */
interface UnsettledThread {
  readonly ask: () => Promise<readonly LiveRowBinding[] | undefined>;
  /** 認不出來的列用的代號。 */
  readonly variant: string;
  release: () => void;
}

/**
 * 一列的「掉法」，跟上一次讀清單的一樣就不在日誌重講：列 id 加宣告。掉在 `requires` 的再加上原因，因為它跟著別的列變：
 * 先是掛失敗、之後提供者被拿掉，宣告沒變也要講缺哪個服務。
 */
function toldKey(loaded: LoadedPluginConfig, drop: StartupDrop): string {
  const key = rowKey(loaded, drop.id);
  return drop.stage === 'requires' ? `${key}\n${drop.message}` : key;
}

const KERNEL_HOST_SERVICE_IDS: ReadonlySet<string> = new Set(
  KERNEL_HOST_SERVICES.map(({ name }) => name),
);

function gapsOf(dropped: readonly StartupDrop[]): readonly RowGap[] {
  return dropped
    .filter(({ missing, refused }) => missing !== undefined || refused === true)
    .map(({ id, missing }) => ({ id, services: missing ?? [] }));
}

/** `single` 下「已儲存，待重啟」講的生效時機。 */
const SINGLE_STARTUP_READ_EFFECT = '這一列在啟動時讀一次，新對話照舊用啟動時的值';

/**
 * 建一支每條 thread 重讀清單的讀取器。
 *
 * @param options - 啟動那一份、試組掉了的列、起動期讀的列、伺服器日誌。
 */
export function createThreadPluginList(options: ThreadPluginListOptions): ThreadPluginReader {
  const { startup, audit, log } = options;
  const logWarn = options.warn ?? log;
  // 讀清單時掉的列由 `loadDefaultPlugins` 自己標成停用，這裡只管講不講：`told` 是上一次讀清單掉了的那幾列（{@link toldKey}）。
  // 試組在組裝時才掉的（`knownAssembly`）要這裡標成停用，以後的 thread 才不重試。
  let told = new Set(startup.dropped.map((drop) => toldKey(startup, drop)));
  for (const { id, missing } of startup.dropped) {
    if (missing !== undefined) options.toldGaps?.claim(id, missing);
  }
  const knownAssembly = new Set<string>();
  // **掉在 `requires` 的那幾格當時紀錄裡最新一筆被接受的 `seq`**：鍵同 `knownAssembly`（列 id 加宣告），沒有那一格
  // 的就是掉在別的階段（`module`、`config`、`apply`），宣告不變就一直算沒掛。有那一格的，讀清單時紀錄裡最新被接受的
  // `seq` 跟它不同，就不標成停用、讓下一條 thread 組裝它一次。
  const requiresSeq = new Map<string, number | null>();
  // 啟動試組掉過的列 id：只有它們重試又掉時記新的宣告。
  const assemblyIds = new Set<string>();
  // **現在會擋對話的列**，鍵是列 id 加宣告：組裝失敗就記那一條讀到的那一格，組裝成功而它掛上了就拿掉。
  // 不當成已知，每條 thread 都再組裝它一次。只收啟動試組掉過的列（`assemblyIds`），與前台看過它掉的列（`watched`）。
  const closing = new Set<string>();
  // 樹上掉了、但對話行程回報掛上了的列：鍵同上，快照不照樹上的寫。
  const recovered = new Set<string>();
  const clock = options.clock ?? resultClock;
  const watched = new Map<string, WatchedRow>();
  function watch(id: string): WatchedRow {
    let row = watched.get(id);
    if (row === undefined) watched.set(id, (row = { tree: NEVER, thread: NEVER }));
    return row;
  }
  // 每一列在這個行程的樹上掛著沒有、從什麼時候起：樹不重掛宣告沒變的列，所以之後每次讀到的都是同一次的結果。
  // 掉在 `requires` 的跟著別的列變，紀錄有新的被接受改動就算另一次。
  const onTree = new Map<string, TreeState>();
  function observeTree(
    loaded: LoadedPluginConfig,
    time: { readonly startedAt: number; readonly endedAt: number },
    atStartup = false,
  ): void {
    const before = new Map(onTree);
    onTree.clear();
    const failed = notMountedOf(loaded, loaded.plugins);
    for (const id of loaded.ids) {
      const stage = failed.get(id);
      const seq = stage === 'requires' ? loaded.acceptedSeq : null;
      const key = `${String(seq)}\0${rowKey(loaded, id)}`;
      const same = before.get(id);
      const mounted = stage === undefined;
      const settled = mounted || options.kernelRows !== true;
      if (settled && same?.key === key && same.mounted === mounted) {
        onTree.set(id, same);
        continue;
      }
      onTree.set(id, { key, mounted, at: mounted ? time.startedAt : time.endedAt });
      if (mounted) continue;
      recovered.delete(rowKey(loaded, id));
      const row = watch(id);
      // 前台的樹上沒有只有內核給的服務（例如 `memory`），缺服務時對話行程說了算：只在啟動時拿它擋掉前台重起之前的舊結果。
      if (stage !== 'requires' || atStartup) row.tree = time.endedAt;
    }
  }
  const createdAt = clock();
  if (options.kernelRows !== true) {
    observeTree(startup, options.startupTime ?? { startedAt: createdAt, endedAt: createdAt }, true);
  }
  /** 讀一次清單，順便記下樹上的結果。 */
  async function load(warn: PluginConfigWarn): Promise<LoadedPluginConfig> {
    const startedAt = clock();
    const loaded = await options.load(warn);
    observeTree(loaded, { startedAt, endedAt: clock() });
    return loaded;
  }
  /** 一條 thread 的清單是什麼時候開始讀的：它那次組裝從這時算起。 */
  const readAt = new WeakMap<ThreadPluginList, number>();
  function sendResults(loaded: LoadedPluginConfig, rows: readonly RowResult[]): void {
    if (options.onResults === undefined) return;
    // 摘要看不出 MCP 網址改了沒：磁碟上已經是別的網址，就不回這一列。
    let onDisk: ReadonlySet<string> | undefined;
    const current = rows.filter(({ id }) => {
      const digest = mcpDigestAt(loaded, loaded.ids.indexOf(id));
      return digest === undefined || (onDisk ??= digestsOnDisk()).has(digest);
    });
    options.onResults({ acceptedSeq: loaded.acceptedSeq, rows: current });
  }
  const trialDropById = new Map((options.trialDrops ?? []).map((drop) => [drop.id, drop]));
  for (const entry of options.trialDropped) {
    const id = startup.rows.get(entry)?.id;
    if (id === undefined) continue;
    assemblyIds.add(id);
    const key = rowKey(startup, id);
    const closes = trialDropById.get(id)?.fatal === true;
    // 出貨的 mcp 連不上不擋對話，還是攔工具的列：照可少掛的列不重試，快照跟著回報走。
    if (closes || startup.rows.get(entry)?.fatal === true) {
      closing.add(key);
      watch(id).thread = clock();
    }
    if (closes) continue;
    knownAssembly.add(key);
    if (trialDropById.get(id)?.stage === 'requires') requiresSeq.set(key, startup.acceptedSeq);
  }
  /** 這一格在這一份清單上還算不算「已知組裝掉了」：掉在 `requires` 的，紀錄有新的被接受改動就不算。 */
  function stillKnownAssembly(
    loaded: Pick<LoadedPluginConfig, 'acceptedSeq'>,
    key: string,
  ): boolean {
    if (!knownAssembly.has(key)) return false;
    return !requiresSeq.has(key) || requiresSeq.get(key) === loaded.acceptedSeq;
  }
  // **每一列上一次組裝或重讀的結果**：鍵是列 id，值是掛上（`mounted`）或掉了（`dropped`）。起點是啟動那一份。
  // 「新掉」就是這裡是 `mounted`、這一次掉了。**跟 `told` 不是同一件事**：`told` 只管日誌講不講（鍵含宣告），
  // 這裡要能在掛回來之後再掉一次還算新掉。重讀只會把掉了的列記成 `dropped`，不會把列記成 `mounted`：純相容層的列
  // 掛不掛得上要等組裝才知道，重讀把它當掛上的話，組裝又掉就每條 thread 都算新掉、歸因到無關的最新一筆。
  const lastResult = new Map<string, 'mounted' | 'dropped'>();
  const startupDroppedIds = new Set(startup.dropped.map((drop) => drop.id));
  for (const entry of startup.plugins) {
    const id = startup.rows.get(entry)?.id;
    if (id === undefined) continue;
    if (startupDroppedIds.has(id) || assemblyIds.has(id)) lastResult.set(id, 'dropped');
    else if (entry.disabled !== true) lastResult.set(id, 'mounted');
  }
  for (const id of startupDroppedIds) lastResult.set(id, 'dropped');
  for (const id of assemblyIds) lastResult.set(id, 'dropped');
  /** 這幾列這一次掉了：回新掉的（上一次還是 `mounted`），並記成掉了。 */
  function noteDroppedIds(ids: Iterable<string>): Set<string> {
    const fresh = new Set<string>();
    for (const id of ids) {
      if (lastResult.get(id) === 'mounted') fresh.add(id);
      lastResult.set(id, 'dropped');
    }
    return fresh;
  }
  // 試組掉了的列掉在哪一步：只給對照快照用（`dropStage`）。鍵同 `knownAssembly`，宣告一改就是另一格。
  const assemblyStage = new Map<string, StartupDrop['stage']>();
  // 同一格的原因原文，只給變更紀錄的 `failed` 用。
  const assemblyMessage = new Map<string, string>();
  for (const id of assemblyIds) {
    const trial = trialDropById.get(id);
    assemblyStage.set(rowKey(startup, id), trial?.stage ?? 'apply');
    if (trial?.message !== undefined) assemblyMessage.set(rowKey(startup, id), trial.message);
  }
  const now = options.now ?? (() => new Date());
  // 讀清單的警告，同一句只記一次。
  const warned = new Set<string>();
  const warn: PluginConfigWarn = (message) => {
    if (warned.has(message)) return;
    warned.add(message);
    logWarn(`[清單] ${message}`);
  };
  // `--patch` 蓋到哪幾列（不經過紀錄，稽核看不到）要讓人在伺服器日誌看得到：啟動那一刻講一次，之後每次重讀只在內容變了才再講。
  const reportedLayers = new Set<string>();
  function reportLayers(layers: LoadedPluginConfig['layers']): void {
    for (const overlay of layers.overlays) {
      if (overlay.rows.length === 0) continue;
      const line =
        `有未稽核的覆蓋層在作用：--patch ${overlay.file} 指到 ${overlay.rows.join('、')}` +
        '（這一層不經過變更紀錄，稽核看不到；開關回 overridden、設定被它蓋掉的改設定會被拒）';
      if (reportedLayers.has(line)) continue;
      reportedLayers.add(line);
      logWarn(`[清單] ${line}`);
    }
  }
  reportLayers(startup.layers);
  const running = options.startupRead.map((plugin) => ({
    plugin,
    snapshot: snapshotOf(startup.plugins, plugin),
  }));
  // 已經講過「待重啟」的那個值，同一個值不再講；改回執行中的值就清掉。
  const reported = new Map<string, unknown>();
  // 啟動時那一份的「執行中」：讀清單那一步掉的，加試組那一步掉的。
  const runningSource: SnapshotSource = {
    entries: startup.entries,
    ...(startup.mcpDeclarationDigests !== undefined && {
      mcpDeclarationDigests: startup.mcpDeclarationDigests,
    }),
    ids: startup.ids,
    plugins: startup.plugins,
    rows: startup.rows,
    drops: [
      ...startup.dropped.map(({ id, stage }) => ({ id, stage })),
      ...[...assemblyIds].map((id) => ({
        id,
        stage: assemblyStage.get(rowKey(startup, id)) ?? 'apply',
      })),
    ],
    layers: startup.layers,
  };
  /** 一份讀出來的清單換成快照的來源：讀清單那一步掉的，加已知組裝掉了的（`plugins` 裡被標成停用、宣告沒寫停用的）。 */
  function savedSourceOf(list: ThreadPluginList): SnapshotSource {
    const { loaded } = list;
    const back = new Set(
      loaded.dropped.flatMap(({ id }) => (recovered.has(rowKey(loaded, id)) ? [id] : [])),
    );
    // 好了的列，樹上那一顆是停用的：拿掉，快照才不會寫成停用。
    const plugins = list.plugins.filter((entry) => !back.has(loaded.rows.get(entry)?.id ?? ''));
    const droppedIds = new Set(loaded.dropped.map((drop) => drop.id));
    const drops = loaded.dropped.flatMap(({ id, stage }) => (back.has(id) ? [] : [{ id, stage }]));
    for (const entry of plugins) {
      const row = loaded.rows.get(entry);
      if (row === undefined || droppedIds.has(row.id)) continue;
      if (entry.disabled !== true && !closing.has(rowKey(loaded, row.id))) continue;
      const declared = loaded.entries.find((candidate) => candidate.id === row.id);
      if (declared?.disabled === true) continue;
      const stage = assemblyStage.get(rowKey(loaded, row.id));
      if (stage !== undefined) drops.push({ id: row.id, stage });
    }
    return {
      entries: loaded.entries,
      ...(loaded.mcpDeclarationDigests !== undefined && {
        mcpDeclarationDigests: loaded.mcpDeclarationDigests,
      }),
      ids: loaded.ids,
      plugins,
      rows: loaded.rows,
      drops,
      layers: loaded.layers,
    };
  }
  // 活著的設定版本：表在行程記憶體裡，沒給 `liveVersions` 就不維護。
  const liveTable = options.liveVersions === undefined ? undefined : createLiveVersionTable();
  // 組合模式的 MCP 列是哪一份：宣告的 HMAC → 隨機代號，只在這個行程的記憶體裡。
  const variants = new Map<string, string>();
  function variantOf(digest: string): string {
    let variant = variants.get(digest);
    if (variant === undefined) variants.set(digest, (variant = randomUUID()));
    return variant;
  }
  /** 這個行程自己組裝的 thread 綁著的列，MCP 列帶著 HMAC。 */
  const assembledHere = new Map<string, readonly LiveRowBinding[]>();
  const unsettled = new Map<string, UnsettledThread>();
  function digestsOnDisk(): ReadonlySet<string> {
    try {
      return options.mcpDigestsOnDisk?.() ?? new Set();
    } catch {
      return new Set();
    }
  }
  /** 前台重寫快照：先把還認不出來的 thread 再問一次，讀磁碟，認得出來的綁上這一份的代號。 */
  async function publishFromFront(): Promise<void> {
    const asked = [...unsettled];
    const before = asked.length === 0 ? new Set<string>() : digestsOnDisk();
    const answers = await Promise.all(asked.map(([, thread]) => thread.ask()));
    const saved = await savedOnDisk();
    for (const [index, [threadId, thread]] of asked.entries()) {
      const answer = answers[index];
      // 問不到、問的時候放掉了，或同一個 id 換了一條。
      if (answer === undefined || unsettled.get(threadId) !== thread) continue;
      let settled = true;
      const bindings = answer.map((binding): LiveRowBinding => {
        if (binding.onDisk === undefined) return binding;
        const position = saved?.loaded.ids.indexOf(binding.id) ?? -1;
        const digest = saved === undefined ? undefined : mcpDigestAt(saved.loaded, position);
        // 問之前與之後讀到的是同一份，中間那個「一樣」講的才是它。
        const known = binding.onDisk && digest !== undefined && before.has(digest);
        if (!known) settled = false;
        return {
          id: binding.id,
          signature: withVariant(binding.signature, known ? variantOf(digest) : thread.variant),
        };
      });
      thread.release = liveTable?.bind(threadId, bindings) ?? thread.release;
      if (settled) unsettled.delete(threadId);
    }
    await options.publishSnapshot?.(snapshotFor(saved));
  }
  /** 前台要講的那一份：只留對話裡也缺、而且還沒講過的服務；沒有要講的是 `undefined`。沒有共用那一份時原樣。 */
  function untoldOf(drop: StartupDrop): StartupDrop | undefined {
    const { missing } = drop;
    if (missing === undefined || options.toldGaps === undefined) return drop;
    // 前台的樹上沒有只有內核給的服務（例如 `memory`），對話裡有。
    const inThreads = missing.filter(
      (service) => options.composition !== true || !KERNEL_HOST_SERVICE_IDS.has(service),
    );
    const fresh = options.toldGaps.claim(drop.id, inThreads);
    if (fresh.length === 0) return undefined;
    return { ...drop, message: `等不到 ${fresh.join('、')}`, missing: fresh };
  }
  /** 每讀一次清單叫一次：講跟上一次不一樣的掉法，並記下這一次的。這次沒掉的列不留，之後再掉會再講。 */
  function reportDrops(loaded: LoadedPluginConfig): void {
    const dropped = new Map(loaded.dropped.map((drop) => [toldKey(loaded, drop), drop]));
    for (const [key, drop] of dropped) {
      if (told.has(key)) continue;
      const untold = untoldOf(drop);
      if (untold === undefined) continue;
      const until = drop.stage === 'requires' ? '它或它依賴的列改了' : '它的設定改了';
      logWarn(`[清單] 這一列沒掛上，之後的 thread 也不掛，直到${until}：${describeDrop(untold)}`);
    }
    told = new Set(dropped.keys());
  }
  // 最近一次 `read()` 回的那一份：綁定之後重寫快照時當「已儲存」（見 {@link ThreadPluginReader.bindThread}）。
  let latestRead: ThreadPluginList | undefined;
  async function readDisk(): Promise<ThreadPluginList> {
    const loaded = await load(warn);
    reportDrops(loaded);
    reportStartupDrift(loaded.plugins);
    reportLayers(loaded.layers);
    return { loaded, plugins: loaded.plugins, optionalEntries: optionalEntriesOf(loaded, audit) };
  }
  const savedOnDisk = (): Promise<ThreadPluginList | undefined> =>
    readDisk().catch(() => latestRead);
  function snapshotFor(saved?: ThreadPluginList): PluginSnapshot {
    return buildPluginSnapshot({
      running: runningSource,
      saved: saved === undefined ? runningSource : savedSourceOf(saved),
      generatedAt: now(),
      ...(options.composition === true && { composition: true }),
      ...(liveTable !== undefined &&
        options.liveVersions?.sign !== undefined && {
          live: { rows: liveTable.rows(), sign: options.liveVersions.sign, variantOf },
        }),
    });
  }

  return {
    async read() {
      const startedAt = clock();
      const loaded = await load(warn);
      options.onGaps?.(gapsOf(loaded.dropped));
      try {
        auditStartupEntries(loaded, audit);
      } catch (error) {
        // 必掛的列掉了，這一條 thread 建不起來：先把那一筆記進紀錄，再拋（等鎖上限 2 秒）。
        if (error instanceof StartupError) {
          sendResults(loaded, notMountedResults(loaded, loaded.plugins));
          const fresh = noteDroppedIds(error.dropped.map((drop) => drop.id));
          options.recorder?.note(failedRowsOf(error.dropped, fresh), 'reread');
          await options.recorder?.flush();
        }
        throw error;
      }
      const toRecord: FailedRow[] = [];
      // **新掉照字面算**：上一次組裝或重讀還掛著、這一次掉了；跟下面「日誌講不講」的 `told` 不是同一把尺。
      const newlyDropped = noteDroppedIds(loaded.dropped.map((drop) => drop.id));
      for (const drop of loaded.dropped) {
        toRecord.push({
          id: drop.id,
          module: drop.module,
          stage: drop.stage,
          message: drop.message,
          newlyDropped: newlyDropped.has(drop.id),
        });
      }
      reportDrops(loaded);
      const rows = new Map(loaded.rows);
      const plugins = loaded.plugins.map((entry) => {
        const row = loaded.rows.get(entry);
        if (row === undefined || entry.disabled === true) return entry;
        const key = rowKey(loaded, row.id);
        if (!stillKnownAssembly(loaded, key)) return entry;
        const off: PluginEntry = { ...entry, disabled: true };
        rows.set(off, row);
        // 已知組裝掉了、這一條沒有重試的列：照樣交給紀錄，原因取它掉的那一次。
        toRecord.push({
          id: row.id,
          module: row.module,
          stage: assemblyStage.get(key) ?? 'apply',
          message: assemblyMessage.get(key) ?? '',
          newlyDropped: false,
        });
        return off;
      });
      options.recorder?.note(toRecord, 'reread');
      reportStartupDrift(plugins);
      reportLayers(loaded.layers);
      const view: LoadedPluginConfig = { ...loaded, plugins, rows };
      const list: ThreadPluginList = {
        loaded: view,
        plugins,
        optionalEntries: optionalEntriesOf(view, audit),
      };
      latestRead = list;
      readAt.set(list, startedAt);
      await options.publishSnapshot?.(snapshotFor(list));
      return list;
    },
    async knownRows() {
      const known = new Map<string, string>();
      const fresh = await options.load(() => undefined).catch(() => undefined);
      for (const loaded of [options.startup, latestRead?.loaded, fresh]) {
        if (loaded === undefined) continue;
        for (const row of loaded.rows.values()) known.set(row.id, row.module);
        for (const drop of loaded.dropped) known.set(drop.id, drop.module);
      }
      return known;
    },
    async bindThread(threadId, list, dropped) {
      if (liveTable === undefined) return () => undefined;
      const assembled = liveBindingsOf(list, dropped);
      assembledHere.set(threadId, assembled);
      const release = liveTable.bind(
        threadId,
        assembled.map(({ id, signature, digest }) => ({
          id,
          signature: digest === undefined ? signature : withVariant(signature, variantOf(digest)),
        })),
      );
      await options.publishSnapshot?.(snapshotFor(latestRead ?? list));
      return () => {
        if (assembledHere.get(threadId) === assembled) assembledHere.delete(threadId);
        release();
      };
    },
    liveBindings(threadId) {
      const assembled = assembledHere.get(threadId);
      if (assembled?.some(({ digest }) => digest !== undefined) !== true) return assembled;
      const now = digestsOnDisk();
      return assembled.map(({ id, signature, digest }) => ({
        id,
        signature,
        ...(digest !== undefined && { onDisk: now.has(digest) }),
      }));
    },
    async bindElsewhere(threadId, bindings, ask = () => Promise.resolve(undefined)) {
      const variant = randomUUID();
      const thread: UnsettledThread = {
        ask,
        variant,
        release:
          liveTable?.bind(
            threadId,
            bindings.map(({ id, signature, onDisk }) => ({
              id,
              signature: onDisk === undefined ? signature : withVariant(signature, variant),
            })),
          ) ?? (() => {}),
      };
      unsettled.delete(threadId);
      if (liveTable !== undefined && bindings.some(({ onDisk }) => onDisk !== undefined)) {
        unsettled.set(threadId, thread);
      }
      await publishFromFront();
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        if (unsettled.get(threadId) === thread) unsettled.delete(threadId);
        thread.release();
        await publishFromFront();
      };
    },
    async republishSnapshot() {
      if (liveTable === undefined || latestRead === undefined) return;
      await options.publishSnapshot?.(snapshotFor(latestRead));
    },
    noteDropped(list, dropped) {
      const droppedIds = new Set<string>();
      for (const { entry, drop } of dropped) {
        const id = drop?.origin?.id ?? list.loaded.rows.get(entry)?.id;
        if (id !== undefined) droppedIds.add(id);
        const rowId = list.loaded.rows.get(entry)?.id;
        if (rowId === undefined || !assemblyIds.has(rowId)) continue;
        const key = rowKey(list.loaded, rowId);
        knownAssembly.add(key);
        const stage = drop?.stage ?? assemblyStage.get(key) ?? 'apply';
        assemblyStage.set(key, stage);
        // 掉在 `requires`：用**這一條 thread 讀到的**那個 `seq` 記住，紀錄再有新的被接受改動才又試一次；
        // 這一次掉在別的階段，就只看宣告。
        if (stage === 'requires') requiresSeq.set(key, list.loaded.acceptedSeq);
        else requiresSeq.delete(key);
        if (drop?.message !== undefined) assemblyMessage.set(key, drop.message);
      }
      const fresh = noteDroppedIds(droppedIds);
      const results = notMountedResults(list.loaded, list.plugins);
      for (const id of droppedIds) {
        const stage = dropped.find(({ drop }) => drop?.origin?.id === id)?.drop?.stage ?? 'apply';
        results.push(lateResult(list.loaded, id, stage));
      }
      // 清單上沒停用、這一次也沒掉的列就是掛上了。
      for (const entry of list.plugins) {
        const id = list.loaded.rows.get(entry)?.id;
        if (id === undefined || entry.disabled === true || droppedIds.has(id)) continue;
        lastResult.set(id, 'mounted');
        closing.delete(rowKey(list.loaded, id));
        const mountedAt = onTree.get(id);
        const thread = readAt.get(list);
        if (mountedAt === undefined || thread === undefined) continue;
        const digest = declarationDigest(list.loaded, id);
        results.push({ id, digest, kind: 'mounted', tree: mountedAt.at, thread });
      }
      sendResults(list.loaded, results);
      return fresh;
    },
    async noteAssemblyFailure(list, dropped) {
      for (const { id, stage } of dropped) {
        if (!assemblyIds.has(id)) continue;
        const key = rowKey(list.loaded, id);
        closing.add(key);
        assemblyStage.set(key, stage);
      }
      sendResults(list.loaded, [
        ...notMountedResults(list.loaded, list.plugins),
        ...dropped.map(({ id, stage }) => lateResult(list.loaded, id, stage)),
      ]);
      const fresh = noteDroppedIds(dropped.map(({ id }) => id));
      await options.publishSnapshot?.(snapshotFor(latestRead ?? list));
      return fresh;
    },
    async noteResults({ acceptedSeq, rows }) {
      if (!rows.some(({ id }) => watched.has(id))) return;
      // 讀不起來就不知道磁碟現在是哪一份，不收。
      const saved = await readDisk().catch(() => undefined);
      if (saved === undefined || saved.loaded.acceptedSeq !== acceptedSeq) return;
      const now = clock();
      const off = turnedOffOf(saved.loaded, saved.plugins);
      for (const result of rows) {
        const row = watched.get(result.id);
        if (row === undefined || declarationDigest(saved.loaded, result.id) !== result.digest) {
          continue;
        }
        const key = rowKey(saved.loaded, result.id);
        if (result.kind === 'mounted') {
          const { tree, thread } = result;
          // 還沒到的時間是對話行程亂寫的：收了之後，真的失敗就再也蓋不過它。
          if (tree <= row.tree || thread <= row.thread || Math.max(tree, thread) > now) continue;
          // 晚送到的舊的那次不頂替新的：兩次之間的失敗會被當成最新的。
          if (row.mounted !== undefined && row.mounted.thread > thread) continue;
          row.mounted = { tree, thread };
          closing.delete(key);
          recovered.add(key);
          continue;
        }
        if (result.at > now) continue;
        row[result.step] = Math.max(row[result.step], result.at);
        // 比那次掛上還早的失敗，不改結果。
        if (row.mounted !== undefined && row.mounted[result.step] > result.at) continue;
        recovered.delete(key);
        // 前台自己也停用它：快照寫停用，不寫掉了。
        if (off.has(result.id)) continue;
        closing.add(key);
        assemblyStage.set(key, result.stage);
      }
      await options.publishSnapshot?.(snapshotFor(saved));
    },
    async noteLostProcess() {
      // 還沒有列掛上過也要記：更早綁上的成功可能還在路上。
      for (const row of watched.values()) row.tree = clock();
      if (recovered.size === 0) return;
      for (const key of recovered) {
        closing.add(key);
        assemblyStage.set(key, 'apply');
      }
      recovered.clear();
      await options.publishSnapshot?.(snapshotFor(await savedOnDisk()));
    },
    snapshot: snapshotFor,
  };

  function notMountedResults(
    loaded: LoadedPluginConfig,
    plugins: readonly PluginEntry[],
  ): RowResult[] {
    return [...notMountedOf(loaded, plugins)].map(([id, stage]): RowResult => {
      const at = onTree.get(id)?.at ?? clock();
      return {
        id,
        digest: declarationDigest(loaded, id),
        kind: 'dropped',
        step: 'tree',
        stage,
        at,
      };
    });
  }

  /** 組 thread 時才掉的一列，就是現在。 */
  function lateResult(
    loaded: LoadedPluginConfig,
    id: string,
    stage: StartupDrop['stage'],
  ): RowResult {
    const digest = declarationDigest(loaded, id);
    return { id, digest, kind: 'dropped', step: 'thread', stage, at: clock() };
  }

  function reportStartupDrift(plugins: readonly PluginEntry[]): void {
    for (const { plugin, snapshot } of running) {
      const next = snapshotOf(plugins, plugin);
      if (!snapshotsDiffer(snapshot, next)) {
        reported.delete(plugin.name);
        continue;
      }
      if (reported.has(plugin.name) && !snapshotsDiffer(reported.get(plugin.name), next)) continue;
      reported.set(plugin.name, next);
      log(
        `[清單] 「${plugin.name}」改了，已儲存，待重啟：${options.startupReadEffect ?? SINGLE_STARTUP_READ_EFFECT}`,
      );
    }
  }
}
