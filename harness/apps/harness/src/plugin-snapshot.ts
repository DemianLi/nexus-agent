/**
 * 「已儲存」與「執行中」的逐列對照，寫成 home 底下一份 JSON 快照檔。
 *
 * ## 回答什麼
 *
 * `--dump-config` 只印磁碟上疊出來的那一份。用 `plugin` 寫入口改了變更紀錄，新對話吃得到組裝期的設定，但
 * 起動期讀一次的那幾列要重啟。管理員看不出「現在跑著的是哪一份」，也看不出哪些已儲存、還沒生效。這份快照逐列回答：
 *
 * | `sync` | 意思 |
 * |---|---|
 * | `same` | 已儲存的跟執行中的沒有差別 |
 * | `next-thread` | 已儲存，新對話生效 |
 * | `restart` | 已儲存，待重啟 |
 *
 * 組合模式開著時，MCP 列只要沒停用而宣告跟啟動時啟用的那一份不同（改了、新增、啟用了啟動時停用的）就是 `restart`：
 * 宿主只照啟動時的名單連。名單同名只取第一列，所以同名的第一列停用或改名之後，接手的那一列即使宣告沒改也是 `restart`。
 *
 * 分類見 `plugin-row-classes.ts`，「待重啟」的判定與日誌那一句共用 `plugin-row-state.ts`。
 *
 * ## 「執行中」是什麼
 *
 * **serve 啟動時讀進去、試組過的那一份**（`startup` ＋試組掉的列）。對起動期讀的那幾列，這就是現在實際生效的；對組裝期
 * 讀的列，它是「啟動時的樣子」，已儲存的那一份已經在新對話生效（`sync` 是 `next-thread`）。
 *
 * ## 不帶什麼
 *
 * **不帶設定值，也不帶 drop 訊息原文。** 一列的 `config` 可能放了秘密，而這台主機是多人共用、瀏覽器會話沒有角色概念。
 * 每列只有 `id`、`module`、`running`、`saved`、`sync`（與下面兩個選填的 `unaudited`、`live`），`running`／`saved` 裡只有
 * `state` 與 `dropStage`。drop 的原文只進伺服器日誌
 * （`startup-audit.ts` 的 `describeDrop`）。
 *
 * ## 「已儲存」含變更紀錄
 *
 * 「已儲存」就是這一刻 `loadDefaultPlugins` 疊出來的那一份，而它的第二層是變更紀錄折出來的（`plugin-journal.ts`），
 * 所以寫入口追加一筆之後，下一次重讀的快照自然反映它，不另算一套。另外多兩樣、**同樣不帶設定值**；**兩樣都在沒東西可講
 * 的時候整個不出現**（紀錄是空的或不在、沒有 `--patch`）：
 *
 * - `layers.journal`：紀錄檔路徑、幾筆、最後序號。
 * - `layers.overlays` 與每列的 `unaudited: true`：**`--patch` 是一條不經過紀錄的路**，它蓋到的列標出來，稽核看得到
 *   「這幾列的值有一部分不是紀錄說了算」。
 *
 * ## 「活著的設定版本」
 *
 * 每列選填的 `live`：哪些 thread 還握著這一列哪一版的宣告。**沒有任何 thread 綁著那一列時整格省略**，所以剛開機、還沒組裝任何
 * thread 的快照沒有這一格。一項是 `{ version, current, threads }`：
 *
 * - `version`：那一份宣告（列 id、模組名、設定）的帶鍵雜湊，`hmac-sha256:` 加 16 個十六進位字元，**同
 *   `config-hash-key.json` 那把鍵與 `configHash` 的寫法**（`session-header-metadata.ts`）。不含設定值；設定改了又改回來
 *   是同一版。組合模式的 MCP 列不拿網址去算，見 `plugin-live-versions.ts` 的 `mcpVariantSignature`，
 *   所以上一句對它不成立，新舊只看 `current`：前台重起後，還沒認出來的舊對話各自一個代號，同一份設定會列成好幾版，
 *   代號之後不用再重起也會換（`thread-plugin-list.ts` 的 `publishFromFront`）。
 * - `current`：「下一條新 thread 會拿到的就是這一版」——**寫這份快照當下**清單上那一列的那一版，**而且那一列在已儲存的
 *   那份上是掛上的**。停用的、或掉了而且不會重試的列，沒有任何一版是 current（要找「還握著一列已停用設定的 thread」，
 *   就是找 `current` 為 `false` 的）。**跟 `saved` 同一個時間點**：寫入口改設定不會重寫快照（快照只有 serve 一個寫者；
 *   由 home 鎖保證同一個 home 只起得了一個 serve），所以改完之後、下一條 thread 組裝之前，檔上的 `current` 還指著舊版。
 * - `threads`：綁著它的 root thread id（已排序）。**thread id 進檔擴大了上面的揭露白名單**：它也經
 *   `GET /threads` 給每個登入的人看，快照檔是 0600；做逐人可見之後這個前提不成立，要重審。
 *
 * 綁定的規則（只綁實際掛上的列、組裝成功才綁、thread 拆掉才放、子代理只綁 root）見 `plugin-live-versions.ts`。
 *
 * ## 偏離登記
 *
 * 1. **出口是主機端的檔，不是給 trusted client 的 inventory。** 我們沒有管理員身分，表達不出 trusted；wire 的 `/threads`
 *    底下每個登入的人都看得到。所以退到寫成 home 底下的檔，只有進得了主機的人讀得到，跟 `--dump-config` 同一群人。
 *    管理員身分落地後改成走那道閘的只讀路由。
 * 2. **「執行中」不從 Loader 讀。** 我們的清單由變更紀錄
 *    導出，但清單上的列不在 Loader 的樹上，因為插件還在相容層（`cordis-root.ts` 偏離登記），退到啟動那一份
 *    `LoadedPluginConfig` 加試組結果。列隨著逐顆搬出相容層上樹之後，應改回讀 Loader。
 * 3. **沒有 `fiberPhase`**：清單上的列沒有各自的 fiber，用 `mounted`／`disabled`／`dropped`／`absent` 四態取代，掉在哪一步用
 *    `dropStage`。
 * 4. **`dropStage` 在 `running` 與 `saved` 各一份**，不是一個平的欄位：啟動時掉了、改設定之後重試掉在別一步，兩邊會不同。
 *
 * @module
 */

import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { PluginEntry } from '@nexus/core';

import { writeAtomic } from './atomic-file.js';
import { hostListedEntries, MCP_PLUGIN_NAME, mcpServerName } from './host-mcp-servers.js';
import { resolveHarnessHome } from './harness-home.js';
import { mcpDeclarationDigest } from './plugin-config.js';
import type { ConfigEntry, LayerReport, StartupDrop } from './plugin-config.js';
import { classOfRow, STARTUP_READERS } from './plugin-row-classes.js';
import type { RowClass } from './plugin-row-classes.js';
import { mcpVariantSignature } from './plugin-live-versions.js';
import type { LiveVersionRows } from './plugin-live-versions.js';
import { declarationSignature, rowKey, snapshotOf, snapshotsDiffer } from './plugin-row-state.js';

/** 快照檔在 harness home 底下的檔名。 */
export const PLUGIN_SNAPSHOT_FILE_NAME = 'plugin-snapshot.json';

/** 快照檔的格式版本。 */
export const PLUGIN_SNAPSHOT_VERSION = 1;

/**
 * 快照檔的路徑。
 *
 * @param env - 決定 harness home 落在哪。
 * @returns 絕對路徑。
 */
export function pluginSnapshotPath(env: Readonly<Record<string, string | undefined>>): string {
  return join(resolveHarnessHome(env), PLUGIN_SNAPSHOT_FILE_NAME);
}

/** 一列在某一份清單上的狀態。`absent`＝那一份上沒有這一列。 */
export type RowState = 'mounted' | 'disabled' | 'dropped' | 'absent';

/** 掉在哪一步，同 {@link StartupDrop.stage}。 */
export type DropStage = StartupDrop['stage'];

/** 這一列已儲存的跟執行中的差在哪。 */
export type RowSync = 'same' | 'next-thread' | 'restart';

/** 一列在一份清單上的樣子。**不帶設定值，不帶 drop 原文。** */
export interface PluginSnapshotSide {
  readonly state: RowState;
  /** 只在 `state` 是 `dropped` 時有。 */
  readonly dropStage?: DropStage;
}

export interface PluginSnapshotRow {
  readonly id: string;
  /** 模組 specifier（那一列的 `name`）。 */
  readonly module: string;
  /** 啟動時讀進去、試組過的那一份。 */
  readonly running: PluginSnapshotSide;
  /** 這一刻磁碟上的那一份。 */
  readonly saved: PluginSnapshotSide;
  readonly sync: RowSync;
  /** 有 `--patch` 的 patch 指到這一列（未經稽核的覆蓋層）。沒有就省略。 */
  readonly unaudited?: true;
  /** 還有 thread 握著這一列的哪幾版宣告。沒有 thread 綁著就省略。 */
  readonly live?: readonly LiveVersion[];
}

/** 一列的一版宣告，與還握著它的 thread。**不帶設定值**：`version` 是帶鍵雜湊。 */
export interface LiveVersion {
  /** `hmac-sha256:<16 個十六進位字元>`。 */
  readonly version: string;
  /** 下一條新 thread 會不會拿到這一版：清單上那一列是這一版、而且掛上了（時間點同 `saved`）。停用或掉了的列一律 `false`。 */
  readonly current: boolean;
  /** 綁著這一版的 root thread id，已排序。 */
  readonly threads: readonly string[];
}

/** 算 `live` 要的東西：那張表的內容，與「簽章 → 帶鍵雜湊」。 */
export interface LiveVersionInput {
  readonly rows: LiveVersionRows;
  /** 簽章（含設定明文）→ 寫進檔的版本字串。 */
  readonly sign: (signature: string) => string;
  /** 組合模式的 MCP 列：宣告的 HMAC → 這個行程替那一份配的代號，見 {@link mcpVariantSignature}。 */
  readonly variantOf?: (digest: string) => string;
}

export interface PluginSnapshot {
  readonly version: typeof PLUGIN_SNAPSHOT_VERSION;
  /** 這一份是什麼時候算的（ISO 8601）。 */
  readonly generatedAt: string;
  /** 各種 `sync` 幾列。 */
  readonly summary: Readonly<Record<RowSync, number>>;
  readonly rows: readonly PluginSnapshotRow[];
  /** 各層的報告：變更紀錄與未稽核的覆蓋層。**不帶設定值。** 來源沒給就省略。 */
  readonly layers?: LayerReport;
  /** 啟動那一份清單讀到的變更紀錄最後序號：serve 跑著的是到這一筆為止的樣子。啟動時紀錄是空的就是 0；來源沒給紀錄那一層才省略。 */
  readonly runningJournalSeq?: number;
}

/** 一份清單（啟動那一份，或這一刻磁碟上的那一份）。 */
export interface SnapshotSource {
  /** `LoadedPluginConfig.entries`：磁碟上疊完的宣告，掉了的列也在。 */
  readonly entries: readonly ConfigEntry[];
  /** `LoadedPluginConfig.mcpDeclarationDigests`：有就用它比宿主名單，`entries` 上的 MCP 網址是換掉過的。 */
  readonly mcpDeclarationDigests?: readonly (string | undefined)[];
  /** `LoadedPluginConfig.ids`：`entries` 每一列解析後的 id，一格對一格。 */
  readonly ids: readonly string[];
  /** 交給組裝的清單。 */
  readonly plugins: readonly PluginEntry[];
  /** `plugins` 每一顆的 id 與模組名。 */
  readonly rows: ReadonlyMap<PluginEntry, { readonly id: string; readonly module: string }>;
  /** 掉了的列：讀清單那一步與組裝那一步都在。 */
  readonly drops: readonly Pick<StartupDrop, 'id' | 'stage'>[];
  /** 這一份清單各層的報告（`LoadedPluginConfig.layers`）。 */
  readonly layers?: LayerReport;
}

interface SideRow {
  readonly module: string;
  readonly state: RowState;
  readonly dropStage?: DropStage;
  readonly entry?: PluginEntry;
}

function sideRows(source: SnapshotSource): Map<string, SideRow> {
  const drops = new Map(source.drops.map((drop) => [drop.id, drop.stage] as const));
  const entries = new Map<string, PluginEntry>();
  for (const entry of source.plugins) {
    const row = source.rows.get(entry);
    if (row !== undefined) entries.set(row.id, entry);
  }
  const result = new Map<string, SideRow>();
  for (const [index, declared] of source.entries.entries()) {
    const id = source.ids[index] ?? declared.id ?? declared.name;
    const stage = drops.get(id);
    const entry = entries.get(id);
    // 宣告是啟用、交給組裝的那一顆卻是停用的，而且沒掉：樹上自我停用過、宣告沒變的橋接列，快照照現有四種狀態
    // 顯示成 `disabled`；是誰停的看變更紀錄。
    // **快照版本的規則**：加選填欄位、舊讀者忽略也不會讀錯 → 不升；改了既有欄位的意思 → 升。
    const state: RowState =
      stage !== undefined
        ? 'dropped'
        : declared.disabled === true || entry?.disabled === true
          ? 'disabled'
          : 'mounted';
    result.set(id, {
      module: declared.name,
      state,
      ...(stage !== undefined && { dropStage: stage }),
      ...(entry !== undefined && { entry }),
    });
  }
  return result;
}

/**
 * 算一份快照。純函式：不讀檔、不寫檔、不看時鐘（時間由呼叫端給）。
 *
 * **列的全集從 `entries`／`ids` 走**，不從 `rows` 或 `plugins` 走：模組那一步掉了的列、與停用而且模組載不起來的列不在
 * 那兩份裡，從它們出發列數會跟 `--dump-config` 對不上。順序是啟動那一份的順序，之後才接磁碟上新出現的列。
 *
 * @param input.running - 啟動時讀進去、試組過的那一份。
 * @param input.saved - 這一刻磁碟上的那一份。
 * @param input.generatedAt - 算的時間。
 * @param input.classify - 一列屬於哪一類；省略即 {@link classOfRow}（出貨的表）。測試用它造 `mount-restart` 的列。
 * @param input.live - 活著的設定版本；`current` 以 `saved` 那一份清單上的宣告為準。
 * @returns 快照。
 */
export function buildPluginSnapshot(input: {
  readonly running: SnapshotSource;
  readonly saved: SnapshotSource;
  readonly generatedAt: Date;
  readonly classify?: (id: string, pluginName: string | undefined) => RowClass;
  /** serve 實際跑在組合模式。省略即否。 */
  readonly composition?: boolean;
  /** 活著的設定版本。省略就不帶 `live`。 */
  readonly live?: LiveVersionInput;
}): PluginSnapshot {
  const running = sideRows(input.running);
  const saved = sideRows(input.saved);
  const ids = [...running.keys(), ...[...saved.keys()].filter((id) => !running.has(id))];
  const rows = ids.map((id): PluginSnapshotRow => {
    const was = running.get(id);
    const now = saved.get(id);
    const pluginName = (now?.entry ?? was?.entry)?.plugin.name;
    const sync = syncOf({
      kind: (input.classify ?? classOfRow)(id, pluginName),
      id,
      pluginName,
      running: input.running,
      saved: input.saved,
      was,
      now,
      composition: input.composition === true,
    });
    return {
      id,
      module: (now ?? was)?.module ?? id,
      running: sideOf(was),
      saved: sideOf(now),
      sync,
    };
  });
  // **沒什麼好報的就不帶 `layers`**：沒有紀錄、沒有舊檔、沒有 `--patch` 的機器上，快照沒有 `layers` 這一格。
  const layers = reportable(input.saved.layers);
  const covered = new Set(layers?.overlays.flatMap((overlay) => overlay.rows) ?? []);
  // **`current` 的意思是「下一條新對話會拿到的就是這一版」**：這一列在已儲存的那份上不是掛上的狀態
  // （停用，或掉了而且不會重試）時，沒有任何一版是 current。只比宣告的話，用寫入口停用一列之後舊那一版仍是 `current`，
  // 「還在用一列已停用設定的對話」就列不出來。
  const currentSignature = (id: string): string | undefined => {
    if (saved.get(id)?.state !== 'mounted') return undefined;
    const index = input.saved.ids.indexOf(id);
    const declared = index < 0 ? undefined : input.saved.entries[index];
    if (declared === undefined) return undefined;
    const digest = input.composition === true ? mcpDigestAt(input.saved, index) : undefined;
    return digest !== undefined && input.live?.variantOf !== undefined
      ? mcpVariantSignature(id, declared, input.live.variantOf(digest))
      : declarationSignature(id, declared.name, declared.config);
  };
  const marked = rows.map((row) => {
    const live =
      input.live === undefined ? undefined : liveOf(row.id, input.live, currentSignature(row.id));
    return {
      ...row,
      ...(covered.has(row.id) && { unaudited: true as const }),
      ...(live !== undefined && { live }),
    };
  });
  const runningJournal = input.running.layers?.journal;
  const runningJournalSeq =
    runningJournal === undefined ? undefined : (runningJournal.lastSeq ?? 0);
  const summary: Record<RowSync, number> = { same: 0, 'next-thread': 0, restart: 0 };
  for (const row of marked) summary[row.sync] += 1;
  return {
    version: PLUGIN_SNAPSHOT_VERSION,
    generatedAt: input.generatedAt.toISOString(),
    summary,
    rows: marked,
    ...(layers !== undefined && { layers }),
    ...(runningJournalSeq !== undefined && { runningJournalSeq }),
  };
}

/** 第 `index` 列 MCP 宣告的 HMAC；不是 MCP 列就是 `undefined`。網址換掉過的清單用換掉之前算的那一份。 */
export function mcpDigestAt(
  source: Pick<SnapshotSource, 'entries' | 'mcpDeclarationDigests'>,
  index: number,
): string | undefined {
  const entry = source.entries[index];
  return entry === undefined
    ? undefined
    : (source.mcpDeclarationDigests?.[index] ?? mcpDeclarationDigest(entry));
}

/** 一列的 `live`；沒有 thread 綁著就是 `undefined`（整格省略）。 */
function liveOf(
  id: string,
  live: LiveVersionInput,
  current: string | undefined,
): readonly LiveVersion[] | undefined {
  const versions = live.rows.get(id);
  if (versions === undefined || versions.size === 0) return undefined;
  return [...versions].map(([signature, threads]) => ({
    version: live.sign(signature),
    current: signature === current,
    threads: [...threads].sort(),
  }));
}

/** 各層報告裡有東西可講才回它，否則 `undefined`：紀錄是空的（或不在）、沒有 `--patch` 就是「沒有」。 */
function reportable(layers: LayerReport | undefined): LayerReport | undefined {
  if (layers === undefined) return undefined;
  const journal = layers.journal;
  const quiet = layers.overlays.length === 0 && (journal === undefined || journal.records === 0);
  return quiet ? undefined : layers;
}

function sideOf(row: SideRow | undefined): PluginSnapshotSide {
  if (row === undefined) return { state: 'absent' };
  return {
    state: row.state,
    ...(row.dropStage !== undefined && { dropStage: row.dropStage }),
  };
}

function syncOf(input: {
  readonly kind: RowClass;
  readonly id: string;
  readonly pluginName: string | undefined;
  readonly running: SnapshotSource;
  readonly saved: SnapshotSource;
  readonly was: SideRow | undefined;
  readonly now: SideRow | undefined;
  readonly composition: boolean;
}): RowSync {
  const { id, was, now, kind } = input;
  if (kind === 'startup-read') {
    // 起動期讀進去的是**值**：比解析後的值與掛沒掛，不比宣告字串（明寫一個等於預設的值不算變）。
    // 判定與日誌那一句同一支（`snapshotsDiffer`），不另算一套。
    const plugin = STARTUP_READERS.find((candidate) => candidate.name === input.pluginName);
    if (plugin === undefined) return 'same';
    return snapshotsDiffer(
      snapshotOf(input.running.plugins, plugin),
      snapshotOf(input.saved.plugins, plugin),
    )
      ? 'restart'
      : 'same';
  }
  if (input.composition && hostListStale(input.running, input.saved, id)) return 'restart';
  const mountedBefore = was?.state === 'mounted';
  const mountedAfter = now?.state === 'mounted';
  if (kind === 'mount-restart' && mountedBefore !== mountedAfter) return 'restart';
  const declaredSame = rowKey(input.running, id) === rowKey(input.saved, id);
  const same = declaredSame && was?.state === now?.state && was?.dropStage === now?.dropStage;
  return same ? 'same' : 'next-thread';
}

/**
 * 已儲存的這一列是啟用的 MCP 列，而啟動時那一份沒有它、停用它、設定跟現在不同，或宿主名單上這個名字是另一列、
 * 現在換它排第一。看的是兩份疊完所有層的清單。
 */
function hostListStale(running: SnapshotSource, saved: SnapshotSource, id: string): boolean {
  const declaredIn = (
    source: SnapshotSource,
  ):
    | { readonly disabled: boolean; readonly name: string; readonly signature: string }
    | undefined => {
    const index = source.ids.indexOf(id);
    const entry = source.entries[index];
    if (entry === undefined) return undefined;
    return {
      disabled: entry.disabled === true,
      name: entry.name,
      signature:
        source.mcpDeclarationDigests?.[index] ?? declarationSignature(id, entry.name, entry.config),
    };
  };
  const now = declaredIn(saved);
  if (now?.name !== MCP_PLUGIN_NAME || now.disabled) return false;
  const was = declaredIn(running);
  if (was === undefined || was.disabled || was.signature !== now.signature) return true;
  const entry = saved.entries[saved.ids.indexOf(id)]!;
  const serverName = mcpServerName(entry);
  if (serverName === undefined || hostListedEntries(saved.entries).get(serverName) !== entry) {
    return false;
  }
  const listed = hostListedEntries(running.entries).get(serverName);
  return listed !== undefined && running.ids[running.entries.indexOf(listed)] !== id;
}

/** 伺服器日誌那一行摘要。 */
export function describeSnapshot(snapshot: PluginSnapshot, path: string): string {
  const { same, restart } = snapshot.summary;
  const next = snapshot.summary['next-thread'];
  return (
    `[對照快照] ${String(snapshot.rows.length)} 列，與執行中相同 ${String(same)}、` +
    `新對話生效 ${String(next)}、待重啟 ${String(restart)}；寫在 ${path}`
  );
}

export interface PluginSnapshotWriter {
  /**
   * 把一份快照寫進檔。**寫失敗不拋**（記一次警告）：這是給管理員看的對照，不能因為它寫不出來讓 serve 起不來或讓一條
   * thread 建不起來。
   *
   * @param snapshot - 這一次算出來的。
   * @param options.announce - 要不要在這一次記那一行摘要（預設要）。啟動時寫在印出網址之前，摘要留到啟動那幾行
   *   印完再自己記（{@link describeSnapshot}），不插在網址前面；這一次當作「已經講過」，之後只在 `sync` 變了才記。
   * @returns 寫成功了就是 `true`。
   */
  publish(snapshot: PluginSnapshot, options?: { readonly announce?: boolean }): Promise<boolean>;
}

/**
 * 建寫檔的那一支。
 *
 * - **原子**：`atomic-file.ts` 的 `writeAtomic`——先寫暫存檔、
 *   `sync`、再 `rename` 蓋過去、fsync 目錄，讀的人只會看到完整的舊檔或完整的新檔，斷電也不會退回上一版。
 * - **暫存檔隨機名、`wx` 排他建立**：兩次寫入不會搶同一個暫存檔，也不跟隨預先放在那個名字上的連結。
 * - **寫入排成一條鏈**：同時開兩條對話會同時重讀，後來的先落地的話新結果會被舊的蓋掉；排隊之後，檔案裡留下的是
 *   最後一次 `publish` 的那份。
 * - 檔案模式 0600，目錄 0700：只有進得了主機的那個使用者讀得到。
 * - 日誌那一行：第一次一定記（帶路徑），之後只在哪一列的 `sync` 變了才記，不讓每條 thread 都洗一行。
 *
 * @param options.path - 快照檔路徑。
 * @param options.log - 伺服器日誌（info）。
 * @param options.warn - 寫不進去那一句的出口（warn）；省略就走 `log`。
 * @returns 寫檔那一支。
 */
export function createPluginSnapshotWriter(options: {
  readonly path: string;
  readonly log: (line: string) => void;
  readonly warn?: (line: string) => void;
}): PluginSnapshotWriter {
  const { path, log } = options;
  const warn = options.warn ?? log;
  let tail: Promise<void> = Promise.resolve();
  let lastDigest: string | undefined;
  const warned = new Set<string>();

  async function write(snapshot: PluginSnapshot, announce: boolean): Promise<boolean> {
    try {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeAtomic(path, `${JSON.stringify(snapshot, null, 2)}\n`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!warned.has(message)) {
        warned.add(message);
        // 目錄 fsync 失敗時 rename 已經做了：檔上可能已是這一份，只是還沒落盤。
        warn(`[對照快照] 寫不進或沒落盤 ${path}：${message}（serve 照常，下一次重讀再試）`);
      }
      return false;
    }
    const digest = snapshot.rows.map((row) => `${row.id}:${row.sync}`).join('\n');
    if (digest !== lastDigest) {
      lastDigest = digest;
      if (announce) log(describeSnapshot(snapshot, path));
    }
    return true;
  }

  return {
    publish(snapshot, publishOptions = {}) {
      const result = tail.then(() => write(snapshot, publishOptions.announce ?? true));
      tail = result.then(() => undefined);
      return result;
    },
  };
}
