/**
 * 後台插拔的寫入口：停用、啟用、整份替換一列的設定、恢復成繼承值，每一次追加一筆進變更紀錄。
 *
 * 入口是主機端的 `plugin-cli.ts`。沒有管理員身分，所以不開 wire 路由（見 `plugin-snapshot.ts` 偏離登記第 1 條同一個理由）；
 * 進得了主機的人本來就能手改紀錄檔或換 `--patch`，這裡沒有放寬任何權限，只是把改動記下來。
 *
 * ## 被更高層（`--patch`）蓋掉時
 *
 * | 操作 | 結果 |
 * |---|---|
 * | 停用／啟用 | **照寫、回報 `overridden`** |
 * | 改設定／恢復 | **寫入前就拒絕** |
 *
 * 新值**等於繼承值**時拿掉那一列的覆蓋，不抄一份：紀錄裡記成恢復、帶 `requested: 'config-set'`。
 *
 * ## 寫入前先驗
 *
 * 只增不改沒有回滾，所以驗證在追加之前、**在同一把鎖裡**（兩個寫入口同時進來，後拿到鎖的驗證時已經看得到前一筆）：
 * 折完、疊完（含 `--patch`）、`validateEntries`（關不掉的名單）、那一列的設定格式、模組載得進來。驗不過就**在同一把鎖裡
 * 追加一筆 `rejected`**（操作者、要做的操作、列 id、原因原文，**不帶要寫入的值**），再拋 {@link PluginChangeRejected}；
 * 它不折，清單不變。「沒有改變任何東西，沒有寫」（已經是那個狀態）不是拒絕，什麼都不寫。
 *
 * **不拿走別的列還在用的服務**：改之前與改之後的清單各照宣告算一次（{@link lostServices}），有列的必要服務改之前有版本合的
 * 提供者、改之後沒有，就拒收。不靠試掛比對：試掛把缺服務當成在等提供者，而且那棵樹上沒有 `memory` 這類只有內核給的服務，
 * 靠它的列前後都在等，看不出差別。
 *
 * **不接出新的必要依賴圈**：寫下去之後多出一個全是必要依賴的圈就拒收（{@link introducedCycle}），哪一種操作都一樣。
 *
 * `apply` 裡才會發生的事（值檢查、`requires` 缺件、撞名）靠試掛（`plugin-trial.ts`）：照 serve 啟動試組那一次組一份寫下去之後的
 * 清單，有新冒出的失敗就拒收。「新」的判法：必掛的列一律算新；樹上的列缺服務是等提供者，不算；同一列、同一步、同一句原因、
 * 宣告也沒變的失敗不算。寫下去之後的那一份有列掉了，才再試掛一次現在的清單當基準。試掛的環境只有呼叫端給的 `--patch` 與
 * `--workspace`，只在 serve 環境裡掉的列在 thread 組裝時才掉（`thread-plugin-list.ts`）。
 *
 * **試掛在鎖外跑**：MCP 握手卡住時一次試掛實測約 120 秒，比紀錄鎖的等待上限長。所以先在鎖裡算出要寫的那一筆、
 * 記下最後一筆的序號，放開鎖去試掛，再進鎖核對序號與重算的那一筆：都沒變才照試掛的結果收或拒（紀錄只增不改，序號沒變
 * 就是試掛看到的那一份）；任一變了就放開鎖、照新的紀錄重試，累計重試 {@link TRIAL_RETRY_LIMIT} 次還是變了就拒收，請人重下。
 *
 * ## 偏離登記
 *
 * 1. **記「誰」**：這裡記主機帳號；sudo 前原本登入的帳號是從環境變數自報的，標在 `invokerSource`，不是身分認證。
 * 2. **變更歷史**：這是產品需求。
 * 3. **寫入回報帶 actor、序號、前後值**：CLI 與日誌**不印設定值**，只印哪幾個欄位變了。
 * 4. **沒有「寫入後協調失敗就寫回舊文件」**：
 *    我們的寫入口是另一個行程，樹在 serve 裡，下一條 thread 才重讀；紀錄追加之後沒有可以協調的對象，所以才把驗證全部
 *    搬到追加之前。
 * 5. **紀錄裡留著舊的 `disable`、而那一列後來改成關不掉時，救得回來**：
 *    找列與找繼承值不檢查保護名單，只有寫入之後的整份清單才檢查，所以 `enable` 寫得進去、新的 `disable` 照樣被拒；
 *    清單還壞著時別的改動也被拒，訊息帶 `plugin enable <id>` 那一句修法（`plugin-config.ts` 的 `assertNotProtected`）。
 *    這一條跟第 2 條同屬寫入口本身那條理由 2（稽核）。
 *
 * @module
 */

import { userInfo } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { resolveEntriesPerEntry } from '@nexus/core';
import semver from 'semver';

import { resolveHarnessHome } from './harness-home.js';
import {
  composeEntries,
  defaultSources,
  checkJournalFile,
  loadPluginConfig,
  PluginConfigError,
  prepareJournal,
  REMOVED_ENTRY_IDS,
  resolveEntryModule,
} from './plugin-config.js';
import type { ConfigEntry, RowServices } from './plugin-config.js';
import { KERNEL_HOST_SERVICES } from './kernel-tree.js';
import {
  appendJournalRecord,
  journalOverrideOf,
  PLUGIN_JOURNAL_FILE_NAME,
} from './plugin-journal.js';
import type { JournalActor, JournalBody, JournalRecord } from './plugin-journal.js';
import { pluginSnapshotPath } from './plugin-snapshot.js';
import type { PluginSnapshot } from './plugin-snapshot.js';
import { hostListedEntries, MCP_PLUGIN_NAME } from './host-mcp-servers.js';
import { processModelSetting } from './process-launcher.js';
import { compositionModeOn } from './settings/process-model.js';
import { classOfRow } from './plugin-row-classes.js';
import { ROW_RULES } from './plugin-row-rules.js';
import { trialMount } from './plugin-trial.js';
import type { TrialFailure } from './plugin-trial.js';

/** 一次變更。 */
export type PluginChange =
  | { readonly op: 'disable' | 'enable'; readonly id: string }
  | { readonly op: 'config-set'; readonly id: string; readonly config: Record<string, unknown> }
  | { readonly op: 'config-reset'; readonly id: string };

/**
 * 這一筆驗不過、沒有生效。訊息指名原因。
 *
 * 驗證那一段的拒絕會在同一把鎖裡追加一筆 `rejected`，{@link seq} 是那一筆的序號；
 * 還沒進到驗證的錯（參數解析、`--file` 讀不到、紀錄壞了）不是這個類別，也不記。
 */
export class PluginChangeRejected extends Error {
  /** 記進紀錄的那一筆 `rejected` 的序號；沒有記就 `undefined`。 */
  seq?: number;

  constructor(message: string) {
    super(message);
    this.name = 'PluginChangeRejected';
  }
}

/** 什麼時候生效。 */
export type ChangeEffect =
  /** 新對話生效。 */
  | 'next-thread'
  /** 已儲存，待重啟（起動期讀一次的列，或掛不掛要重啟的列）。 */
  | 'restart'
  /** 已儲存，待重啟：組合模式下的 MCP 列（停用除外）。照設定判斷，看不到 serve 的 `--process-model`。 */
  | 'restart-composition-mcp'
  /** `process-model` 有改動還沒重啟：MCP 列（停用除外）照哪個模式生效看 serve 實際跑的那一個。 */
  | 'process-model-pending'
  /** 被更高層（`--patch`）蓋掉，這一筆寫了但清單上看不到效果。 */
  | 'overridden';

/** {@link changePlugin} 的選項。 */
export interface PluginChangeOptions {
  /** 決定 harness home 落在哪，省略即 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv;
  /** serve 帶的 `--patch`，照命令列順序。不給就看不到那一層（偵測不到 `overridden`）。 */
  readonly patches?: readonly string[];
  /** 算 `at`，測試給固定的。 */
  readonly now?: () => Date;
  /** 誰寫的；省略即 {@link hostActor}。 */
  readonly actor?: JournalActor;
  /** 其他警告往哪裡講，省略即收進結果。 */
  readonly warn?: (message: string) => void;
  /** serve 帶的 `--workspace`：試掛時照它組。不給就照沒有 `--workspace` 的 serve 組。 */
  readonly workspace?: string;
  /** `--workspace` 的解析基準，省略即行程的工作目錄。 */
  readonly cwd?: string;
  /** 試掛那一步，省略即 {@link trialMount}。 */
  readonly trial?: typeof trialMount;
}

/** {@link changePlugin} 的結果。**record 裡有明文設定值，呼叫端不要印它。** */
export interface PluginChangeResult {
  readonly outcome: 'recorded' | 'unchanged';
  /** 紀錄檔的完整路徑。 */
  readonly path: string;
  /** 寫進去的那一筆；`unchanged` 時沒有。 */
  readonly record?: JournalRecord;
  /** 什麼時候生效；`unchanged` 時沒有。 */
  readonly effect?: ChangeEffect;
  /** 哪幾個欄位變了：開關是 `['disabled']`，設定是頂層鍵名，**不帶值**。 */
  readonly fields: readonly string[];
  /** `unchanged` 的原因，或 `recorded` 的補充（例如「新值等於繼承值，已記成恢復成繼承值」）。 */
  readonly notes: readonly string[];
  /** 要給操作的人看的警告。 */
  readonly warnings: readonly string[];
  /** 這個 home 底下有沒有 `plugin-snapshot.json`：沒有，這份紀錄可能不是 serve 在讀的那份。 */
  readonly snapshotPresent: boolean;
}

/**
 * 這個行程的主機帳號。`effective` 是作業系統給的有效帳號；`invoker` 是 sudo 之前的帳號，**從環境自報**。
 *
 * @param env - 讀 `SUDO_USER`、`LOGNAME`。
 * @param current - 有效帳號從哪來，測試換得掉。
 * @returns 要寫進紀錄的 actor。
 */
export function hostActor(
  env: NodeJS.ProcessEnv = process.env,
  current: () => string = () => userInfo().username,
): Extract<JournalActor, { kind: 'host-account' }> {
  const sudo = env['SUDO_USER'];
  const login = env['LOGNAME'];
  const fromSudo = sudo !== undefined && sudo.trim() !== '';
  const fromLogin = login !== undefined && login.trim() !== '';
  return {
    kind: 'host-account',
    effective: current(),
    invoker: fromSudo ? (sudo as string) : fromLogin ? (login as string) : null,
    invokerSource: fromSudo ? 'SUDO_USER' : fromLogin ? 'LOGNAME' : null,
  };
}

function isWorkspaceRequiredRow(id: string): boolean {
  return ROW_RULES.some((rule) => rule.id === id && rule.workspaceRequired !== undefined);
}

/** 疊好的設定開著組合模式嗎。那一列寫壞時 serve 起不來，這裡當沒開。 */
function configuresComposition(entries: readonly ConfigEntry[]): boolean {
  try {
    const setting = processModelSetting(entries);
    return compositionModeOn(setting.mode, setting);
  } catch {
    return false;
  }
}

/** `process-model` 待重啟時講生效時機的那一句：CLI 的「生效」行與停用的接手警告共用。 */
export const PROCESS_MODEL_PENDING_EFFECT =
  '已儲存，何時生效要看對照快照：process-model 有改動還沒重啟，serve 實際跑的行程模型可能跟設定不同' +
  '（下一條新對話之後，plugin-snapshot.json 裡這一列的 sync 是 restart 就要重啟 serve，其他值不用）';

/**
 * 停用之後換哪幾列當同名的第一列。serve 啟動時的清單這裡看不到，所以講成條件句。**只帶列 id 與 server 名，不帶設定值。**
 *
 * @param snapshotIds - `process-model` 待重啟時才給（`after` 每一列在對照快照裡的 id，一格對一格）：實際的行程模型
 *   不明，改請人看接手那一列的對照快照。
 */
function takeoverWarnings(
  before: readonly ConfigEntry[],
  after: readonly ConfigEntry[],
  snapshotIds: readonly string[] | undefined,
): string[] {
  const previous = hostListedEntries(before);
  return [...hostListedEntries(after)].flatMap(([serverName, entry]) => {
    const was = previous.get(serverName);
    if (was === undefined || was.id === entry.id) return [];
    if (snapshotIds !== undefined) {
      return [
        `停用 ${JSON.stringify(was.id)} 之後，同樣叫 ${JSON.stringify(serverName)} 的 ` +
          `${JSON.stringify(snapshotIds[after.indexOf(entry)])} 接手。${PROCESS_MODEL_PENDING_EFFECT}`,
      ];
    }
    return [
      `${JSON.stringify(entry.id ?? entry.name)} 與停用的 ${JSON.stringify(was.id)} 同樣叫 ${JSON.stringify(serverName)}：` +
        `組合模式下 MCP 只照 serve 啟動時的名單連，同名只收第一列。啟動時收的不是 ${JSON.stringify(entry.id ?? entry.name)} 的話，` +
        '它要重啟 serve 才會連到自己的網址，在那之前新對話連的是啟動時收的那一列的網址。',
    ];
  });
}

/**
 * `process-model` 那一列有沒有改動是 serve 還沒重啟套上的。比的是紀錄折到某一筆、再疊完 `--patch` 之後那一列實際的
 * `disabled` 與 `config`。快照看過的部分照它的 `sync`（serve 比的是實際的值）；快照之後紀錄讓那一列實際的值變了，才拿現在的
 * 比啟動時的。沒有快照、讀不懂就當沒有。
 *
 * `--patch` 檔改了 `process-model` 而 serve 還沒開新對話時看不出來：那一層不進紀錄，前後疊的都是檔案現在的內容。
 *
 * @param patches - 這次指令帶的 `--patch`。
 */
function processModelPending(
  env: NodeJS.ProcessEnv,
  records: readonly JournalRecord[],
  patches: readonly string[],
): boolean {
  try {
    const snapshot = JSON.parse(readFileSync(pluginSnapshotPath(env), 'utf8')) as PluginSnapshot;
    // 出貨清單上這一列的 id；`--patch` 只改得了它、拿不掉它。
    const id = 'process-model';
    const restart = snapshot.rows.some((row) => row.id === id && row.sync === 'restart');
    const rowAt = (upTo: number) => {
      const row = composeEntries(
        {
          ...defaultSources({ serve: true, env, patches, warn: () => {} }),
          // 空路徑讀不到檔：紀錄那一層只折手上到 `upTo` 為止的筆。
          journal: { path: '', pending: records.filter((entry) => entry.seq <= upTo) },
        },
        { allowDisabledProtected: true },
      ).find((entry) => entry.id === id);
      return { disabled: row?.disabled ?? false, config: row?.config };
    };
    const seen = snapshot.layers?.journal?.lastSeq ?? 0;
    const saved = rowAt(Number.MAX_SAFE_INTEGER);
    if (isDeepStrictEqual(rowAt(seen), saved)) return restart;
    // 沒有這一格是舊版 serve 寫的快照：啟動時是哪一份分不出來，請人看快照。
    const running = snapshot.runningJournalSeq;
    return running === undefined || !isDeepStrictEqual(rowAt(running), saved);
  } catch {
    return false;
  }
}

/** 試掛期間紀錄被追加時，最多重試幾次。 */
const TRIAL_RETRY_LIMIT = 5;

/** 同一列、同一步、同一句原因，宣告也沒變：不算新冒出的。 */
function sameFailure(previous: TrialFailure, failure: TrialFailure): boolean {
  return (
    previous.id === failure.id &&
    previous.stage === failure.stage &&
    previous.message === failure.message &&
    isDeepStrictEqual(previous.declaration, failure.declaration)
  );
}

/** `consumer` 必要的 `token`，原本由 `providers` 提供。 */
interface LostService {
  readonly consumer: string;
  readonly token: string;
  readonly providers: readonly string[];
}

/**
 * `before` 裡有版本合的提供者、`after` 裡沒有的那幾項，照 `after` 的清單順序。只算直接用它的列。
 * 提供者自己都要靠這個使用者才起得來的（必要依賴繞成一圈），那一項本來就拿不到，不算失去：不然圈上哪一列都停不掉。
 */
function lostServices(
  before: readonly RowServices[],
  after: readonly RowServices[],
): readonly LostService[] {
  const host = KERNEL_HOST_SERVICES.map(({ name, version }) => ({ token: name, version }));
  const providersIn = (
    rows: readonly RowServices[],
    { token, range }: RowServices['requires'][number],
  ): readonly string[] =>
    [{ id: '宿主', provides: host }, ...rows]
      .filter(({ provides }) =>
        provides.some((given) => given.token === token && semver.satisfies(given.version, range)),
      )
      .map(({ id }) => id);
  /** 改之前，少了 `consumer` 就起不來的列，含它自己；隔幾層的也算。 */
  const relyingOn = (consumer: string): ReadonlySet<string> => {
    const relying = new Set([consumer]);
    for (let size = 0; size < relying.size;) {
      size = relying.size;
      for (const { id, requires } of before) {
        const stuck = requires.some((need) => {
          const providers = providersIn(before, need);
          return providers.length > 0 && providers.every((provider) => relying.has(provider));
        });
        if (stuck) relying.add(id);
      }
    }
    return relying;
  };
  return after.flatMap(({ id, requires }) =>
    requires
      .filter((need) => providersIn(after, need).length === 0)
      .map((need) => ({ consumer: id, token: need.token, providers: providersIn(before, need) }))
      .filter(({ providers }) => {
        const relying = relyingOn(id);
        return providers.some((provider) => !relying.has(provider));
      }),
  );
}

/** 圈上的一列：`consumer` 必要的 `token` 由下一列 `provider` 提供。 */
interface CycleStep {
  readonly consumer: string;
  readonly token: string;
  readonly provider: string;
}

/** `rows` 之間的必要依賴邊：版本在範圍裡才算，自己提供自己要的不算。 */
function requiredEdges(rows: readonly RowServices[]): readonly CycleStep[] {
  return rows.flatMap(({ id: consumer, requires }) =>
    requires.flatMap(({ token, range }) =>
      rows
        .filter(
          ({ id, provides }) =>
            id !== consumer &&
            provides.some(
              (given) => given.token === token && semver.satisfies(given.version, range),
            ),
        )
        .map(({ id: provider }) => ({ consumer, token, provider })),
    ),
  );
}

/**
 * `after` 裡有、`before` 裡沒有的必要依賴圈（一個），沒有就是 `undefined`。
 *
 * 哪種圈開不了對話照組合模式（`harness/native/sandbox-spawner/host/src/kernel/cuts.rs`）：它只斷得開選配依賴，
 * 圈上全是必要依賴的那幾列永遠在等。兩邊傳進來的是送進內核的列；內核在 Rust、寫入口叫不到，所以邊照宣告另算。
 */
function introducedCycle(
  before: readonly RowServices[],
  after: readonly RowServices[],
): readonly CycleStep[] | undefined {
  const edges = requiredEdges(after);
  const old = requiredEdges(before);
  for (const added of edges.filter((edge) => !old.some((was) => isDeepStrictEqual(was, edge)))) {
    // 從新邊的提供者沿依賴走回它的使用者。
    const queue = [{ id: added.provider, path: [added] }];
    const seen = new Set([added.provider]);
    for (const { id, path } of queue) {
      for (const edge of edges.filter(({ consumer }) => consumer === id)) {
        if (edge.provider === added.consumer) return [...path, edge];
        if (seen.has(edge.provider)) continue;
        seen.add(edge.provider);
        queue.push({ id: edge.provider, path: [...path, edge] });
      }
    }
  }
  return undefined;
}

function changedKeys(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
): string[] {
  const left = before ?? {};
  const right = after ?? {};
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].filter((key) => !isDeepStrictEqual(left[key], right[key])).sort();
}

/**
 * 寫一次變更。
 *
 * **先 {@link prepareJournal}**：確保紀錄檔在，再追加。
 *
 * @param options - env、`--patch`、時間、誰。
 * @returns 結果；`recorded` 或 `unchanged`（沒有改變任何東西，沒寫）。
 * @throws {PluginChangeRejected} 驗不過：不存在的 id、關不掉的列、設定格式不合、被 `--patch` 蓋掉的設定、必要依賴會繞成一圈、別的列還在用的服務會沒有人提供、
 *   試掛時有新冒出的失敗。
 *   已記成 `rejected`。
 * @throws {PluginConfigError} 清單本身讀不了。
 * @throws {PluginJournalError} 紀錄壞了（不在壞掉的檔後面追加）、等不到鎖。
 */
export async function changePlugin(
  change: PluginChange,
  options: PluginChangeOptions = {},
): Promise<PluginChangeResult> {
  const env = options.env ?? process.env;
  const collected: string[] = [];
  const warn = options.warn ?? ((message: string) => void collected.push(message));
  const warnings: string[] = [];
  const notes: string[] = [];
  await prepareJournal({ env, warn });
  const path = join(resolveHarnessHome(env), PLUGIN_JOURNAL_FILE_NAME);
  const base = {
    serve: true,
    env,
    ...(options.patches !== undefined && { patches: options.patches }),
    warn,
  };

  const trial = options.trial ?? trialMount;
  const trialOptions = {
    env,
    cwd: options.cwd ?? process.cwd(),
    ...(options.workspace !== undefined && { workspace: options.workspace }),
  };
  // 試掛讀的是鎖裡讀過的同一份清單，警告由那一次收，這裡不重複收。
  const quiet = { ...base, warn: () => {} };
  /** 停用這一列之後它還開著的話，是 `--patch` 決定的。 */
  const heldByPatch = (id: string): boolean => {
    const own = composeEntries(defaultSources({ serve: true, env, warn: () => {} }), {
      allowDisabledProtected: true,
    }).find((entry) => entry.id === id);
    if (own === undefined) return true;
    return composeEntries(
      defaultSources({
        ...quiet,
        pending: [{ op: 'disable', id, name: own.name, before: false, after: true }],
      }),
      { allowDisabledProtected: true },
    ).some((entry) => entry.id === id && entry.disabled !== true);
  };
  const describeLost = (lost: readonly LostService[]): string[] =>
    lost.map(({ consumer, token, providers }) => {
      const from = providers.map((id) => JSON.stringify(id)).join('、');
      const line = `  ${JSON.stringify(consumer)} 要 ${token}（由 ${from} 提供）`;
      return heldByPatch(consumer)
        ? `${line}。這一列由 --patch 決定，nexus-plugin 停不了它，要改那個 --patch 檔`
        : line;
    });
  const introducedFailures = async (
    body: JournalBody,
    services: { readonly before: readonly RowServices[]; readonly after: readonly RowServices[] },
  ): Promise<{ rejection?: string }> => {
    const failing = (
      await trial(defaultSources({ ...quiet, pending: [body] }), trialOptions)
    ).filter((failure) => !failure.pending);
    if (failing.length === 0) return {};
    const before = await trial(defaultSources(quiet), trialOptions);
    const introduced = failing.filter(
      (failure) => failure.required || !before.some((previous) => sameFailure(previous, failure)),
    );
    if (introduced.length === 0) return {};
    const lost = lostServices(
      services.before,
      services.after.filter(({ id }) => !introduced.some((failure) => failure.id === id)),
    );
    return {
      rejection: [
        '這一筆寫下去之後，試掛時有新的列掛不上：',
        ...introduced.map(
          (failure) =>
            `  ${JSON.stringify(failure.id)}（${failure.stage}${failure.required ? '，必掛' : ''}）：${failure.message}`,
        ),
        ...(lost.length > 0 ? ['這些列要用掛不上的那幾列提供的服務：', ...describeLost(lost)] : []),
        'serve 帶了 --patch 或 --workspace 的話，這裡也要帶同一組，試掛的結果才對得上 serve。',
      ].join('\n'),
    };
  };

  let effect: ChangeEffect | undefined;
  let fields: string[] = [];
  let unchangedReason: string | undefined;
  // 驗不過的那一次：在鎖裡換成一筆 `rejected` 寫下去，寫完再拋這個錯。
  let rejection: PluginChangeRejected | undefined;
  // 上一次放開鎖時要試掛的那一筆，與當時最後一筆的序號。
  let pending:
    | {
        body: JournalBody;
        seq: number | undefined;
        services: { before: readonly RowServices[]; after: readonly RowServices[] };
      }
    | undefined;
  // 那一筆的試掛結果：有新冒出的失敗時是拒收訊息。
  let verdict: { body: JournalBody; seq: number | undefined; rejection?: string } | undefined;

  let record: JournalRecord | undefined;
  for (let pass = 0; ; pass += 1) {
    if (pending !== undefined) {
      verdict = { ...pending, ...(await introducedFailures(pending.body, pending.services)) };
      pending = undefined;
    }
    notes.length = 0;
    warnings.length = 0;
    record = await appendJournalRecord(
      path,
      {
        actor: options.actor ?? hostActor(env),
        ...(options.now !== undefined && { now: options.now }),
        warn: (message) => warnings.push(message),
        check: checkJournalFile,
      },
      async (records): Promise<JournalBody | undefined> => {
        // 驗不過不在這裡拋：換成一筆 `rejected` 交給 `appendJournalRecord` 寫進去，寫完才在下面拋。
        // 原文進紀錄（0600，前後值本來就是明文）；要寫入的值一個位元組都不進來。
        const reject = (message: string): JournalBody => {
          rejection = new PluginChangeRejected(message);
          return { op: 'rejected', requested: change.op, id: change.id, reason: message };
        };

        // 1. 這一列。用不含 `--patch` 的清單找：寫入口看的是「紀錄加出貨」。
        // **找列這一步不檢查保護名單**：紀錄裡留著一筆舊的 `disable`（那一列以前關得掉）時，這裡也拋的話連 `enable`
        // 都寫不進去，沒有任何指令救得回來。這一步只拿 target 與 name；寫入之後的整份清單照樣在第 3 步完整驗過。
        const own = defaultSources({ serve: true, env, warn });
        const current = composeEntries(own, { allowDisabledProtected: true });
        const target: ConfigEntry | undefined = current.find((entry) => entry.id === change.id);
        if (target === undefined) {
          const removed = REMOVED_ENTRY_IDS.get(change.id);
          if (removed !== undefined) {
            unchangedReason = `${removed}沒有寫。`;
            return undefined;
          }
          return reject(
            `沒有 id 為 ${JSON.stringify(change.id)} 的列。` +
              '清單上有哪些 id，用 `--dump-config`（serve 的清單另含 cordis.serve.yml 那幾列）。',
          );
        }
        const name = target.name;
        const override = journalOverrideOf(records, change.id, name);

        // 2. 這一筆長什麼樣、有沒有改變任何東西。
        let body: JournalBody | undefined;
        let inheritedConfig: Record<string, unknown> | undefined;
        const inheritedWithout = (): Record<string, unknown> => {
          if (inheritedConfig !== undefined) return inheritedConfig;
          // 同第 1 步：只拿繼承值，保護名單交給第 3 步（不然紀錄裡留著舊 `disable` 時，這裡拋的錯不會記成 `rejected`）。
          const without = composeEntries(
            defaultSources({
              serve: true,
              env,
              warn,
              pending: [{ op: 'config-reset', id: change.id, name, before: null, after: null }],
            }),
            { allowDisabledProtected: true },
          ).find((entry) => entry.id === change.id);
          inheritedConfig = without?.config ?? {};
          return inheritedConfig;
        };

        switch (change.op) {
          case 'disable':
          case 'enable': {
            const want = change.op === 'disable';
            if (override?.disabled === want) {
              unchangedReason = `紀錄裡這一列已經是${want ? '停用' : '啟用'}，沒有寫。`;
              return undefined;
            }
            body =
              change.op === 'disable'
                ? {
                    op: 'disable',
                    id: change.id,
                    name,
                    before: target.disabled === true,
                    after: true,
                  }
                : {
                    op: 'enable',
                    id: change.id,
                    name,
                    before: target.disabled === true,
                    after: false,
                  };
            fields = ['disabled'];
            break;
          }
          case 'config-set': {
            const inherited = inheritedWithout();
            if (isDeepStrictEqual(change.config, inherited)) {
              // 新值等於繼承值，就是拿掉那一列的覆蓋。
              if (override?.config === undefined) {
                unchangedReason = '新值等於繼承值，而紀錄裡這一列本來就沒有設定覆蓋，沒有寫。';
                return undefined;
              }
              body = {
                op: 'config-reset',
                id: change.id,
                name,
                before: override.config,
                after: inherited,
                requested: 'config-set',
              };
              fields = changedKeys(override.config, inherited);
              notes.push('新值等於繼承值，已記成「恢復成繼承值」。');
            } else {
              if (
                override?.config !== undefined &&
                isDeepStrictEqual(override.config, change.config)
              ) {
                unchangedReason = '新值與紀錄裡這一列的設定相同，沒有寫。';
                return undefined;
              }
              body = {
                op: 'config-set',
                id: change.id,
                name,
                before: target.config ?? null,
                after: change.config,
              };
              fields = changedKeys(target.config ?? null, change.config);
            }
            break;
          }
          case 'config-reset': {
            if (override?.config === undefined) {
              unchangedReason = '紀錄裡這一列沒有設定覆蓋，已經是繼承值，沒有寫。';
              return undefined;
            }
            const inherited = inheritedWithout();
            body = {
              op: 'config-reset',
              id: change.id,
              name,
              before: override.config,
              after: inherited,
            };
            fields = changedKeys(override.config, inherited);
            break;
          }
        }

        // `serve` 起不來的兩種寫法照收（紀錄看的是清單，不是入口），但當場講，不等下次啟動才發現。
        if (
          change.id === 'process-model' &&
          (change.op === 'disable' ||
            (change.op === 'config-set' && change.config['mode'] === 'single'))
        ) {
          warnings.push(
            'serve 下次啟動會起不來：沒有 single 行程模型，process-model 那一列不能停用。停用過的跑 `nexus-plugin enable process-model`，改過設定的跑 `nexus-plugin config reset process-model`，兩種都改過的兩個都跑。',
          );
        }

        // 3. 寫入前驗證：整份疊完（含 `--patch`）、驗形狀與關不掉的名單、那一列載得進來。
        let loaded;
        try {
          loaded = await loadPluginConfig(defaultSources({ ...base, pending: [body] }));
        } catch (error) {
          if (error instanceof PluginConfigError) return reject(error.message);
          throw error;
        }
        const drop = loaded.dropped.find((candidate) => candidate.id === change.id);
        if (drop !== undefined) {
          return reject(
            `這一筆寫下去之後，${JSON.stringify(change.id)} 會在「${drop.stage}」這一步掉：${drop.message}`,
          );
        }
        const composed = loaded.entries.find((entry) => entry.id === change.id);
        if (composed === undefined) {
          return reject(`疊完之後找不到 ${JSON.stringify(change.id)}，這一筆不會有作用。`);
        }
        // 停用的列不經過 `loadPluginConfig` 的設定驗證：新設定要照樣驗，不然寫進去的是下次啟用才爆的東西。
        let pluginName: string | undefined;
        try {
          const entry = await resolveEntryModule({ ...composed, disabled: false });
          pluginName = entry.plugin.name;
          if (body.op === 'config-set') {
            const [resolution] = resolveEntriesPerEntry([entry]);
            if (resolution?.configError !== undefined) {
              return reject(
                `新設定驗不過 ${JSON.stringify(change.id)} 的格式：${resolution.configError.message}`,
              );
            }
          }
        } catch (error) {
          if (error instanceof PluginConfigError) {
            if (body.op === 'config-set' || body.op === 'enable') return reject(error.message);
          } else {
            throw error;
          }
        }

        // 4. 被更高層蓋掉。
        const coveredBy = loaded.layers.overlays
          .filter((overlay) => overlay.rows.includes(change.id))
          .map((overlay) => overlay.file);
        let overridden = false;
        if (body.op === 'disable' || body.op === 'enable') {
          overridden = (composed.disabled === true) !== (body.op === 'disable');
        } else {
          const expected = body.op === 'config-set' ? body.after : inheritedWithout();
          if (!isDeepStrictEqual(composed.config ?? {}, expected)) {
            return reject(
              `${JSON.stringify(change.id)} 的設定被 --patch 蓋掉了` +
                `${coveredBy.length > 0 ? `（${coveredBy.join('、')}）` : ''}，` +
                '寫進紀錄也不會生效，所以沒寫。要改就改那個 --patch 檔。',
            );
          }
        }

        // 5. 拿走了別的列還在用的服務。現在的清單讀不起來（這一筆多半是在救它）就沒有「改之前」可比。
        const before = await loadPluginConfig(defaultSources(quiet)).catch((error: unknown) => {
          if (error instanceof PluginConfigError) return undefined;
          throw error;
        });
        const services = { before: before?.services ?? [], after: loaded.services };
        // 試掛看不到圈：缺服務在那裡算在等提供者。
        const cycle = before && introducedCycle(before.kernelServices, loaded.kernelServices);
        if (cycle !== undefined) {
          return reject(
            [
              '這一筆寫下去之後，必要依賴會繞成一圈，之後的新對話開不起來：',
              ...cycle.map(
                ({ consumer, token, provider }) =>
                  `  ${JSON.stringify(consumer)} 要 ${token}（由 ${JSON.stringify(provider)} 提供）`,
              ),
              '圈上要有一列停用著，或改插件把其中一項依賴宣告成選配。',
            ].join('\n'),
          );
        }
        const lost = lostServices(services.before, services.after);
        if (lost.length > 0) {
          return reject(
            [
              '這一筆寫下去之後，還有列要用的服務會沒有人提供：',
              ...describeLost(lost),
              '先停用這些列，再下這一筆。',
            ].join('\n'),
          );
        }

        // 6. 試掛：寫下去之後有沒有新冒出的失敗。試掛在鎖外，這裡只認同一份紀錄、同一筆的結果。
        const seq = records.at(-1)?.seq;
        if (
          verdict === undefined ||
          verdict.seq !== seq ||
          !isDeepStrictEqual(verdict.body, body)
        ) {
          if (pass > TRIAL_RETRY_LIMIT) {
            return reject(
              `試掛期間清單一直在變（重試 ${TRIAL_RETRY_LIMIT} 次），多半是有人同時在改插件設定。這一筆沒寫；等對方改完，照新的清單重下一次。`,
            );
          }
          pending = { body, seq, services };
          return undefined;
        }
        if (verdict.rejection !== undefined) return reject(verdict.rejection);

        // 7. 什麼時候生效。
        const kind = classOfRow(change.id, pluginName);
        const needsRestart =
          kind === 'startup-read' ||
          (kind === 'mount-restart' && (body.op === 'disable' || body.op === 'enable'));
        // 宿主的名單只在 serve 啟動時寫一次；停用不靠它，新對話照樣生效。
        const hostMatters = name === MCP_PLUGIN_NAME && body.op !== 'disable';
        const modelPending =
          hostMatters && processModelPending(env, records, options.patches ?? []);
        const hostListed = hostMatters && configuresComposition(loaded.entries);
        effect = overridden
          ? 'overridden'
          : needsRestart
            ? 'restart'
            : modelPending
              ? 'process-model-pending'
              : hostListed
                ? 'restart-composition-mcp'
                : 'next-thread';
        if (overridden) {
          warnings.push(
            `${JSON.stringify(change.id)} 的 disabled 被 --patch 蓋掉${coveredBy.length > 0 ? `（${coveredBy.join('、')}）` : ''}：` +
              '紀錄照寫，但清單上的效果不變。',
          );
        }
        if (body.op === 'disable') {
          const takeoverPending = processModelPending(env, records, options.patches ?? []);
          if (takeoverPending || configuresComposition(loaded.entries)) {
            const current = composeEntries(defaultSources(quiet));
            const ids = takeoverPending ? loaded.ids : undefined;
            warnings.push(...takeoverWarnings(current, loaded.entries, ids));
          }
        }
        if (body.op === 'disable' && isWorkspaceRequiredRow(change.id)) {
          warnings.push(
            `停用 ${change.id}：serve 帶 --workspace 時，之後每條新 thread 都會建不起來。` +
              '照寫了；要救回來就啟用它。',
          );
        }
        return body;
      },
    );
    if (pending === undefined) break;
  }
  if (rejection !== undefined) {
    if (record !== undefined) rejection.seq = record.seq;
    throw rejection;
  }

  const snapshotPresent = existsSync(pluginSnapshotPath(env));
  if (!snapshotPresent) {
    warnings.push(
      `${resolveHarnessHome(env)} 底下沒有 plugin-snapshot.json：serve 可能用的是另一個 home` +
        '（sudo 會改環境，NEXUS_AGENT_HOME 沒帶過去的話這裡就是預設位置）。紀錄寫了，但 serve 讀不讀得到這一份，請自己確認。',
    );
  }
  for (const message of collected) if (!warnings.includes(message)) warnings.push(message);

  if (record === undefined) {
    return {
      outcome: 'unchanged',
      path,
      fields: [],
      notes: unchangedReason === undefined ? [] : [unchangedReason],
      warnings,
      snapshotPresent,
    };
  }
  return {
    outcome: 'recorded',
    path,
    record,
    ...(effect !== undefined && { effect }),
    fields,
    notes,
    warnings,
    snapshotPresent,
  };
}
