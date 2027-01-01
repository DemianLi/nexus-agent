/**
 * 啟動時哪幾列掉了要整個起不來：**必掛名單**與那一段警告（[#751](https://github.com/DemianLi/nexus-agent/issues/751)）。
 *
 * ## 載入器不管嚴不嚴，嚴格的語意由用它的那一方持有
 *
 * 載入器一列起不來、其他列照樣起來；在全部結算之後套一份**寫死在程式裡**的必掛名單：
 * 名單上的條目掛了就一定要起來，起不來就釋放資源、以 `StartupError` 拒絕，訊息連可少掛的失敗一起列；
 * 只有可少掛的沒起來時印一段警告、繼續。**比對用條目的 id**，名單不分入口；沒掛或被關掉的不影響啟動。
 *
 * 掉了哪幾列分兩次知道：
 *
 * 1. **讀完清單、還沒建任何東西**（{@link auditStartupEntries}）：`loadPluginConfig` 交出模組載不進來與設定驗不過的列，
 *    必掛的掉了就在這裡起不來——早於建模型、讀或建瀏覽器會話密鑰、綁 port。
 * 2. **組裝**（CLI 的那一次、serve 的那一次試組）：只有清單交出來、又不在必掛名單上的條目可以少掛
 *    （{@link optionalEntriesOf}），補上 `apply` 失敗、`requires` 缺件、撞名掉的列（{@link assemblyDropsOf}）。
 *    不能少掛的掉了，組裝拋 `AssemblyDropError`，換成跟第一次同一種 `StartupError`（{@link startupErrorFrom}）。
 *
 * 兩次合起來印一段（{@link startupWarning}），只印一次。
 *
 * ## Cordis 樹上的列（#1401）
 *
 * serve 與 CLI 以 Cordis 為根之後（`cordis-root.ts`），樹上另有相容層與入口那兩列。{@link auditTreeEntries} 在
 * `loader.await()` 之後結算它們：不是 ACTIVE 的一律列出，FAILED 等一次
 * `fiber.await()` 拿回原始錯誤，PENDING 列出缺哪些服務；必掛的沒起來就拋同一種 {@link StartupError}。兩張名單分開
 * （{@link REQUIRED_TREE_ENTRY_IDS}）：清單的列 id 由使用者的 patch 決定，`insert` 一列 id 叫 `serve` 的不該因此變成必掛。
 *
 * ## 名單是 `browser-session`、`system-prompt`、`background-subagents`、`permission-presets`、`goal-round-cap`、`turn-timeout`、`session-reference` 與 `turn-stats`
 *
 * 下面三類裡只有最後一類是清單上的一列：
 *
 * | 類別 | 我們對應的是 | 是清單上的一列嗎 |
 * |---|---|---|
 * | 共用的 agent 執行 | 組裝本身（`createNexusAgent`、折疊、deepagents） | 不是 |
 * | 應用的對外端點 | serve 的 HTTP 伺服器、CLI 的對話迴圈 | 不是 |
 * | web 的啟動與傳輸 | `browser-session`（瀏覽器會話 cookie 的有效期） | **是** |
 *
 * 不是清單上的列的那幾樣（組裝本身、入口自己的程式碼、組裝點自己加的外掛），失敗照舊一律起不來，不經過這裡。
 *
 * **`system-prompt` 也在名單上**（[#720](https://github.com/DemianLi/nexus-agent/issues/720)，偏離登記）：我們的載入器把 `apply` 拋的錯變成「那一列掉了」，
 * 不列進名單的話，前綴寫了個打錯字的 `{{modle}}` 只換來一行警告，模型靜靜少了身分與 persona 照樣跑——比大聲失敗更糟。
 * #1477 之後的理由是：**我們在掛載當下驗語法與名字，不是渲染時才拋**（這一列自己登記
 * `model`、`cwd` 兩個變數名，`apply` 裡走一遍前後綴，寫壞的設定當場拋；值每次模型呼叫才取）。所以讓這一列掉了就整個起不來。
 *
 * **已知缺口（#1477 Q3，這張不修）**：樹上自我停用（#1424，verdict `off`）的必掛列不進 `dropped`，這份名單接不住它。`off` 只會來自插件
 * 自己呼叫自我停用，`system-prompt` 沒有這種呼叫；必掛列自我停用的語意（行程內停著還是起不來）是 #1424 的延伸題，不夾在遷移卡裡定。
 * `startup-audit.test.ts` 有一條測試把現況釘住，註明是已知缺口；補上的那天這條會紅，是補完的訊號，不是壞了。
 *
 * **`background-subagents` 是第三個**（[#707](https://github.com/DemianLi/nexus-agent/issues/707)，偏離登記），理由與 `system-prompt` 同型但方向相反：
 * 它帶著子代理的 `toolFilter`，那是一道**限制**。這一列設定驗不過就掉，掉了的後果是「沒有過濾」——部署方寫了 `deny: [write_file]`、
 * 寫錯一個字，換來一行警告和一個什麼都能寫的子代理，是 fail-open。我們的前景 `task` 是基座的，不跟這一列一起掉，所以讓這一列掉了就整個起不來。
 * 代價是 `maxActiveSubagents` 寫壞也起不來（以前是警告加預設值）。
 *
 * **`goal-round-cap` 同一型**（[#1623](https://github.com/DemianLi/nexus-agent/issues/1623)，沿用 #707 那筆登記）：它是目標續行的操作者上限，
 * 也是一道**限制**。寫壞就掉、掉了上限就沒了，部署方打錯一個字就回到模型自己挑上限，是 fail-open。**它關得掉**（不在
 * `PROTECTED_ENTRY_NAMES` 上）：`disabled: true` 是部署方明講只留目標自己那條，不是寫壞，照常起來；這份名單只管「掉了」。
 *
 * **`turn-timeout` 也同一型**（[#1624](https://github.com/DemianLi/nexus-agent/issues/1624)，沿用 #707 那筆登記）：它是一輪的時鐘，寫壞就掉、
 * 掉了一輪就沒有時鐘，是 fail-open。同樣關得掉：`disabled: true` 是部署方明講不限。
 *
 * **`session-reference` 也同一型，方向是「寫壞靜靜變回不合需求的預設」**（[#1573](https://github.com/DemianLi/nexus-agent/issues/1573) N0862，
 * 沿用 #707 那筆登記，偏離理由 2）：四個上限寫壞時 schema 驗不過，
 * 那一列就掉了，掉了之後 `startupSetting` 回 schema 的預設
 * （`referenceContextFraction` 0.2）。出廠把比例調低到 0.1 是因為中文三條 0.2 的來源逼近摘要門檻
 * （`cordis.yml` 那一列），打錯一個字就靜靜回到 0.2。這一列**同時關不掉**（`PROTECTED_ENTRY_NAMES`）：兩道一起，寫壞與關掉都不會讓出廠的比例消失。
 *
 * **`turn-stats` 同 `session-reference`**（[#3951](https://github.com/DemianLi/nexus-agent/issues/3951)）：它只講統計的日期照哪個時區切，寫壞或關掉都會悄悄回到
 * 預設的時區，數字看起來正常卻切在別的地方。
 *
 * **它跟「關不掉」的名單（`plugin-config.ts` 的 `PROTECTED_ENTRY_NAMES`）是兩回事**：那一份只管能不能寫
 * `disabled: true`，以 `name` 為鍵；這一份管掉了要不要整個起不來，以 id 為鍵。以 id 為鍵繞不過去：patch
 * 改不動既有列的 id（`applyEntryPatches` 的解構），出貨那一列也關不掉；`insert` 一列同 `name`、換個 id 的，
 * 設定寫壞只是那一列掉，出貨那一列照樣在、照樣被 `startupSetting` 讀到。
 *
 * **兩個入口共用一份清單，所以 `browser-session` 寫壞連 CLI 也起不來**（偏離登記）：名單用條目 id 比、不分入口，方向是起不來，不是放行。
 *
 * ## 帶 `--live` 時 `live-model` 也要在
 *
 * 不是名單的一員，是連鎖：可少掛的提供方掉了會讓必掛的使用方起不來。
 * 使用方是帶 `--live` 的那次組裝。
 * **不退回設定格式的預設值**：那份預設的網址是對外的公開端點，會連同金鑰一起送出去。沒帶 `--live` 時那份值沒人用，
 * 印警告就好。
 *
 * @module
 */

import type Loader from '@nexus/cordis-plugin-loader';
import type { NexusPlugin, PluginEntry, PluginWarning } from '@nexus/core';
import { FIBER_STATE, missingServices } from '@nexus/sdk';

import type { AssemblyDrop, AssemblyDropError } from './agent-factory.js';
import { BUILTIN_ROW_IDS } from './builtin-rows.js';
import { PluginConfigError } from './plugin-config.js';
import { ROW_RULES } from './plugin-row-rules.js';
import type { IgnoredConfig, LoadedPluginConfig, StartupDrop } from './plugin-config.js';

/**
 * 必掛的條目 id，對到出貨清單（`harness/apps/harness/cordis.yml`）上那一列的 `id:`。
 */
export const REQUIRED_ENTRY_IDS: ReadonlySet<string> = new Set(
  ROW_RULES.filter((rule) => rule.startupFailure === 'always').map((rule) => rule.id),
);

const LIVE_ENTRY_IDS: readonly string[] = ROW_RULES.filter(
  (rule) => rule.startupFailure === 'live',
).map((rule) => rule.id);

/** 組裝點自己加的外掛不是清單上的列，警告裡模組那一格寫這個。 */
const ASSEMBLY_POINT = '組裝點';

/** 有必掛的列掉了：整個起不來。訊息連可少掛的一起列。 */
export class StartupError extends PluginConfigError {
  /** 這一次掉了的全部，必掛與可少掛都在。 */
  readonly dropped: readonly StartupDrop[];

  constructor(message: string, dropped: readonly StartupDrop[]) {
    super(message);
    this.name = 'StartupError';
    this.dropped = dropped;
  }
}

/** 判定要用到的這一次呼叫的事。 */
export interface StartupAuditOptions {
  /** 帶了 `--live`：那時 `live-model` 那一列掉了也整個起不來。 */
  readonly live: boolean;
  /**
   * serve 啟動那一次：擋得住工具的列掉了照樣起來，讓管理員進得去修；每條對話開之前再判，那時不開。
   */
  readonly serveStartup?: true;
}

/**
 * 第一次判定：讀完清單時有必掛的掉了就拋。可少掛的掉了在這裡不印，等組裝完跟那一次的合成一段
 * （{@link startupWarning}）。
 *
 * @param loaded - `loadDefaultPlugins` 的結果。
 * @param options - 這一次呼叫的事。
 * @throws {StartupError} 有必掛的列掉了。
 */
export function auditStartupEntries(
  loaded: Pick<LoadedPluginConfig, 'dropped'>,
  options: StartupAuditOptions,
): void {
  const required =
    options.serveStartup === true
      ? requiredIds(options)
      : withFatal(requiredIds(options), loaded.dropped);
  const count = loaded.dropped.filter((drop) => required.has(drop.id)).length;
  if (count > 0) {
    throw new StartupError(startupDiagnostic(loaded.dropped, required, count), loaded.dropped);
  }
}

/**
 * 組裝時可以少掛的條目：清單交出來的列裡，不在必掛名單上的那些。
 *
 * **只有清單交出來的列照名單判**（[#751](https://github.com/DemianLi/nexus-agent/issues/751)）：組裝點自己加的外掛（`host-services`、`file-reference`……）不在
 * {@link LoadedPluginConfig.rows} 裡，所以不在這份裡，掉了照舊整個起不來。
 */
export function optionalEntriesOf(
  loaded: Pick<LoadedPluginConfig, 'rows'>,
  options: StartupAuditOptions,
): ReadonlySet<PluginEntry> {
  const required = requiredIds(options);
  return new Set(
    [...loaded.rows]
      .filter(([, row]) => !required.has(row.id) && row.fatal !== true)
      .map(([entry]) => entry),
  );
}

/** 把組裝時掉了的列換成跟讀清單那一次同一種形狀：id 與模組名從清單查，組裝點的外掛查不到。 */
export function assemblyDropsOf(
  loaded: Pick<LoadedPluginConfig, 'rows'>,
  dropped: readonly AssemblyDrop[],
): StartupDrop[] {
  return dropped.map(({ entry, drop }) => ({
    id: drop.origin.id,
    module: loaded.rows.get(entry)?.module ?? ASSEMBLY_POINT,
    stage: drop.stage,
    message: drop.message,
    ...(loaded.rows.get(entry)?.restrictsInKernel === true && { inComposition: 'closes' as const }),
    entry,
  }));
}

/**
 * 組裝時有不能少掛的掉了：換成跟第一次同一種 {@link StartupError}，讀清單那一次掉的與組裝這一次掉的一起列，
 * 不能少掛的標出來。
 */
export function startupErrorFrom(
  loaded: Pick<LoadedPluginConfig, 'dropped' | 'rows'>,
  error: AssemblyDropError,
  options: StartupAuditOptions,
): StartupError {
  const all = [...loaded.dropped, ...assemblyDropsOf(loaded, error.dropped)];
  const fatal = new Set(
    error.dropped.filter(({ entry }) => error.fatal.has(entry)).map(({ drop }) => drop.origin.id),
  );
  const required = new Set([...requiredIds(options), ...fatal]);
  const count = all.filter((drop) => required.has(drop.id)).length;
  return new StartupError(startupDiagnostic(all, required, count), all);
}

/**
 * Cordis 樹上必須起來的列（#1401）：相容層與入口那一列。字面值同 `cordis-root.ts` 的列 id。
 */
export const REQUIRED_TREE_ENTRY_IDS: ReadonlySet<string> = new Set([
  'nexus-compat',
  'cli',
  'serve',
  // 樹上的內建列與 Include：它們起不來，函式插件沒有地方掛，整個起不來。
  ...BUILTIN_ROW_IDS,
  'include',
]);

/** 上游 `FiberState` 的值：從 `@nexus/sdk` 取，那裡抄了一份（它是 `const enum`，宣告檔讀不到執行期的物件）。 */
const FIBER_PENDING = FIBER_STATE.PENDING;
const FIBER_ACTIVE = FIBER_STATE.ACTIVE;
const FIBER_FAILED = FIBER_STATE.FAILED;

/**
 * 結算 Cordis 樹上的列：在 `loader.await()` 之後呼叫，不是 ACTIVE 的列一律列出；
 * 有必掛的就拋。只有可少掛的沒起來時交回它們，由呼叫端決定怎麼講（今天樹上沒有可少掛的列）。
 *
 * @param loader - 已結算的那顆 Loader。
 * @returns 沒起來的可少掛列。
 * @throws {StartupError} 有必掛的列沒起來，訊息指名那一列與原因，可少掛的一起列。
 */
export async function auditTreeEntries(loader: Loader): Promise<readonly StartupDrop[]> {
  const drops: StartupDrop[] = [];
  for (const entry of loader.entries()) {
    const { id, name: module } = entry.options;
    try {
      if (entry.disabled) continue;
    } catch (error) {
      drops.push({
        id,
        module,
        stage: 'config',
        message: messageOf(error),
        detail: formatActivationError(error),
      });
      continue;
    }
    // `entry.fiber` 是 `registry.plugin()` 回的包裝，真的 Fiber 在 `.ctx.fiber`（探針 `tree.ts` 的 `fiberOf`）。
    const fiber = entry.fiber?.ctx.fiber;
    if (fiber === undefined) {
      drops.push({ id, module, stage: 'module', message: '模組載不進來' });
      continue;
    }
    if (fiber.state === FIBER_ACTIVE) continue;
    if (fiber.state === FIBER_FAILED) {
      const error = await fiber.await().then(
        () => new Error('狀態是 FAILED，卻沒有記下錯誤'),
        (reason: unknown) => reason,
      );
      drops.push({
        id,
        module,
        stage: 'apply',
        message: messageOf(error),
        detail: formatActivationError(error),
      });
    } else if (fiber.state === FIBER_PENDING) {
      const missing = missingServices(fiber);
      drops.push({
        id,
        module,
        stage: 'requires',
        message: `等不到 ${missing.join('、') || '（不明）'}`,
      });
    } else {
      drops.push({ id, module, stage: 'apply', message: `fiber 狀態停在 ${String(fiber.state)}` });
    }
  }
  const count = drops.filter((drop) => REQUIRED_TREE_ENTRY_IDS.has(drop.id)).length;
  if (count > 0) {
    throw new StartupError(startupDiagnostic(drops, REQUIRED_TREE_ENTRY_IDS, count), drops);
  }
  return drops;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 一個被拋出的值連同 `cause` 鏈與 `AggregateError` 的成員，每個 `Error` 一份堆疊，同一顆只出現一次（`seen` 防循環）。
 * **插件在 `apply` 裡常把錯誤包一層
 * 再丟**（`new Error('外層', { cause })`），只取 `message` 的話真正的原因就丟了。
 *
 * @param error - catch 到的值。
 * @returns 多行文字，第一行是最外層。
 */
export function formatActivationError(error: unknown): string {
  const details: string[] = [];
  const seen = new Set<Error>();
  const visit = (value: unknown): void => {
    if (!(value instanceof Error)) {
      details.push(String(value));
      return;
    }
    if (seen.has(value)) return;
    seen.add(value);
    details.push(value.stack ?? value.message);
    if (value.cause !== undefined) visit(value.cause);
    if (value instanceof AggregateError) value.errors.forEach(visit);
  };
  visit(error);
  return details.join('\n');
}

/**
 * 根沒建起來時要拋的那句：`${階段}：${原因}`，原因後面接最深那一顆 `cause` 的堆疊。`StartupError` 不經這裡，原樣拋。
 *
 * @param stage - 失敗在哪一段（根準備、插件樹）。
 * @param cause - 原本拋的值。
 */
export function bootFailure(stage: string, cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause);
  // 包一層的錯誤，真正的原因與堆疊在最深那一顆。
  let deepest: unknown = cause;
  const seen = new Set<Error>();
  while (deepest instanceof Error && !seen.has(deepest) && deepest.cause !== undefined) {
    seen.add(deepest);
    deepest = deepest.cause;
  }
  const stack =
    deepest instanceof AggregateError
      ? `\n${deepest.stack ?? deepest.message}\n${deepest.errors.map((error) => formatActivationError(error)).join('\n')}`
      : deepest instanceof Error && deepest !== cause
        ? `\n${deepest.stack ?? deepest.message}`
        : '';
  return new Error(`${stage}：${detail}${stack}`, { cause });
}

/**
 * 兩次合起來要印的那一段（可能是空的）。**呼叫端只印一次**：CLI 印到標準錯誤，
 * serve 印到伺服器日誌、在綁 port 之前。外掛在 `apply` 裡交出的警告（`registry.logger`）也印在同一段（卡上第 7 項）。
 *
 * @param loaded - `loadDefaultPlugins` 的結果。
 * @param assembled - 組裝那一次掉的（{@link assemblyDropsOf}）。
 * @param warnings - 組裝那一次外掛交出的警告。
 * @returns 那一段警告的每一行；沒有要講的就是空陣列。
 */
export function startupWarning(
  loaded: Pick<LoadedPluginConfig, 'dropped' | 'ignoredConfig' | 'rows' | 'closingInComposition'>,
  assembled: readonly StartupDrop[],
  warnings: readonly PluginWarning[] = [],
  options: WarningOptions = {},
): readonly string[] {
  const lines = [
    ...activationWarning(
      [
        ...loaded.dropped,
        ...assembled,
        ...(options.composition === true ? (loaded.closingInComposition ?? []) : []),
      ],
      loaded.ignoredConfig,
      options,
    ),
  ];
  if (warnings.length > 0) {
    lines.push(`警告：${String(warnings.length)} 則外掛掛上時交出的話：`);
    for (const line of describeWarnings(loaded, warnings)) lines.push(`  ${line}`);
  }
  return lines;
}

/** 啟動警告要知道的事。 */
export interface WarningOptions {
  /** serve 的對話跑在組合模式：送進內核的列掛不上，整份提交退回，對話開不起來。 */
  readonly composition?: boolean;
  /** 這個行程看不到內核那一邊的列（組合模式的對話行程起動時）：標頭不講其餘的列怎樣。 */
  readonly partial?: boolean;
}

/**
 * 掉了這一列，之後開對話會怎樣。`fatal` 同 {@link auditStartupEntries} 在開對話時用的那一格；`inComposition` 照
 * 內核提交收的那幾列填（`plugin-host.ts` 的 `kernelRowsToSend`）。
 */
function effectOnThreads(
  drop: StartupDrop,
  options: WarningOptions,
): 'closes' | 'unjudged' | 'none' {
  // 判不了排在 `fatal` 前面：那一列在內核裡掛得上的話，會攔工具的列也不擋對話。
  if (options.composition === true && drop.inComposition === 'unjudged') return 'unjudged';
  if (drop.fatal === true) return 'closes';
  return options.composition === true ? (drop.inComposition ?? 'none') : 'none';
}

/** 外掛交出的每一則警告一行（不帶縮排）：是誰（id 與模組名）、說了什麼。 */
export function describeWarnings(
  loaded: Pick<LoadedPluginConfig, 'rows'>,
  warnings: readonly PluginWarning[],
): readonly string[] {
  const modules = new Map([...loaded.rows.values()].map((row) => [row.id, row.module]));
  return warnings.map(
    ({ origin, message }) =>
      `${origin.id}（${modules.get(origin.id) ?? ASSEMBLY_POINT}）：${message}`,
  );
}

/**
 * 讀清單那一次掉了的、屬於這顆 plugin 的列，每列一行（不帶縮排）。
 *
 * 給組裝之前就要拋的錯自己帶上原因：那時合成的那一段警告還沒印（要等組裝完），錯誤只講「那一列沒掛上」的話，
 * 使用者看不到為什麼。
 */
export function dropReasonsOf<T>(
  loaded: Pick<LoadedPluginConfig, 'dropped'>,
  plugin: NexusPlugin<T>,
): readonly string[] {
  // 以名字比，同 `startupEntryMounted`：那一支判「沒掛」用的就是名字。
  return loaded.dropped.filter((drop) => drop.entry?.plugin.name === plugin.name).map(describeDrop);
}

/** 一列掉了的那一行，不帶縮排。serve 每條對話組裝時才掉的列用它記進伺服器日誌。 */
export function describeDrop(drop: StartupDrop): string {
  return dropLine(drop, false).trimStart();
}

/** 必掛名單：這幾列掉了就起不來；`live` 時另含模型那一列。 */
export function requiredIds(options: StartupAuditOptions): ReadonlySet<string> {
  return options.live ? new Set([...REQUIRED_ENTRY_IDS, ...LIVE_ENTRY_IDS]) : REQUIRED_ENTRY_IDS;
}

/** 必掛名單，加上這一次掉了、自己標著不能少的列。 */
function withFatal(
  required: ReadonlySet<string>,
  dropped: readonly StartupDrop[],
): ReadonlySet<string> {
  return new Set([...required, ...dropped.filter((drop) => drop.fatal).map((drop) => drop.id)]);
}

/** 起不來那一則：必掛的標出來，可少掛的一起列。 */
function startupDiagnostic(
  dropped: readonly StartupDrop[],
  required: ReadonlySet<string>,
  requiredCount: number,
): string {
  const lines = [`起不來：${String(requiredCount)} 列必掛的沒有掛上。這一次掉了的全部：`];
  for (const drop of dropped) {
    lines.push(dropLine(drop, required.has(drop.id)));
    // 帶堆疊與 cause 鏈的全文縮排接在底下；只給管理者看的這一則用，
    // 回到網頁的路徑（`describeDrop`、失敗列的 `message`）仍是一行。
    if (drop.detail !== undefined) {
      lines.push(...drop.detail.split('\n').map((line) => `    ${line}`));
    }
  }
  return lines.join('\n');
}

/** 可少掛的沒起來、或寫了沒作用的 `config` 時那一段。 */
function activationWarning(
  dropped: readonly StartupDrop[],
  ignored: readonly IgnoredConfig[],
  options: WarningOptions,
): readonly string[] {
  const lines: string[] = [];
  if (dropped.length > 0) {
    const effects = dropped.map((drop) => effectOnThreads(drop, options));
    const count = `警告：${String(dropped.length)} 列沒有掛上`;
    const unjudged =
      '標〔啟動時判不了〕的列要到對話行程裡才知道掛不掛得上：掛得上就沒事，掛不上則所有對話都打不開';
    if (effects.includes('closes')) {
      const rest = effects.includes('unjudged') ? `；${unjudged}` : '';
      lines.push(`${count}。在修好或停用標〔擋對話〕的列之前，所有對話都打不開${rest}：`);
    } else if (effects.includes('unjudged')) {
      lines.push(`${count}。${unjudged}：`);
    } else if (options.partial === true) {
      lines.push(`${count}：`);
    } else {
      lines.push(`${count}，其餘照樣起來：`);
    }
    for (const [index, drop] of dropped.entries()) {
      const effect = effects[index];
      const mark =
        effect === 'closes' ? '〔擋對話〕' : effect === 'unjudged' ? '〔啟動時判不了〕' : '';
      lines.push(dropLine(drop, false, mark));
    }
  }
  if (ignored.length > 0) {
    lines.push(
      `警告：${String(ignored.length)} 列寫的 config 沒有作用——那顆 plugin 沒有設定格式，那一列照樣掛：`,
    );
    for (const row of ignored) lines.push(`  ${row.id}（${row.module}）`);
  }
  return lines;
}

const STAGE_LABEL: Readonly<Record<StartupDrop['stage'], string>> = {
  module: '模組載不起來',
  config: '設定驗不過',
  apply: '掛上時失敗',
  requires: '要用的服務沒人提供',
};

function dropLine(drop: StartupDrop, required: boolean, mark = ''): string {
  return `  ${drop.id}（${drop.module}）${required ? '〔必掛〕' : mark}${STAGE_LABEL[drop.stage]}：${drop.message}`;
}
