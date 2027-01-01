/**
 * 從 YAML 組裝 plugin 清單：出貨的預設 ＋ 使用者的 patch 層。
 *
 * **`cli.ts` 與 `serve-run.ts` 的清單只有這一個來源**。兩個入口共用
 * {@link loadDefaultPlugins}，接線的實測在
 * [`plugin-config-wire.test.ts`](./plugin-config-wire.test.ts)。
 *
 * ## 兩種方言
 *
 * 出貨檔（`cordis.yml`）是**條目清單**，使用者的檔（`--patch`）是
 * **patch 清單**。
 *
 * ## 疊加順序
 *
 * 出貨預設 → **變更紀錄折出來的那一層**（`$NEXUS_AGENT_HOME/plugin-journal.jsonl`，見 {@link readJournalLayer}）→ 任意個
 * `--patch`，照命令列順序。**不從目前目錄讀**——那一份會跟著 clone 一起到來，而它能停用核准。
 *
 * **home 底下沒有 patch 檔這一層**：使用者在 home 的改動只走變更紀錄（`plugin` 寫入口）。`--patch` 是部署端在命令列給的，留著。
 *
 * ## 權限檢查只管使用者那兩層
 *
 * {@link assertPrivateFile} 跑在 home 那一層與 `--patch` 上，以及它們 `insert` 進來、指到檔案的
 * 模組上（{@link resolveEntryModule}），**不跑在出貨的 `cordis.yml` 上**。這不是漏掉：信任邊界劃在安裝目錄上——`cordis.yml` 跟著 `harness/apps/harness/` 一起來，
 * 別人動得了它就等於別人動得了整棵樹的原始碼，那時候檢查一個檔的模式位沒有任何意義。
 * 使用者那兩層不一樣：它們住在 home 底下，是安裝之後才出現、而且**預期會被編輯**的東西。
 *
 * ## 驗證排在疊加之後
 *
 * 條目的形狀（{@link entrySchema}）**在 patch 全部疊完之後才驗**。先驗再疊的話，一個 patch
 * 就能把不合法的欄位塞進一列已經驗過的條目裡，而那列不會再被看第二眼。代價是出貨檔自己的
 * 錯誤也要等到疊完才報——可以接受，因為錯誤訊息指得出是第幾列。
 *
 * plugin 自己的 `config` **不在這裡驗**：那是 `resolveEntries` 的事，而且要等 id 發完才有東西
 * 可以指名。這裡只驗「這一列長得像不像一個條目」。
 *
 * ## 這個模組住在 `harness/apps/harness/src/` 是承重的
 *
 * `name` 用動態 import 解析，而**裸 specifier 的解析錨點是做 import 的那個模組的位置**，
 * 不是 `process.cwd()`。實測：同一支探針放在 repo 外就 `Cannot find package '@nexus/...'`，
 * 放進 `harness/apps/harness/src/` 才解析得到（`@nexus/*` 全部是 `@nexus/harness` 的相依）。所以
 * 這裡不能改寫成一個吃路徑參數的泛用工具搬去別的地方。
 *
 * @module
 */

import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { StructuredTool } from '@langchain/core/tools';
import {
  CHANNEL_SERVICE,
  NEXUS_CORE_VERSION,
  resolveEntriesPerEntry,
  SESSION_PERSISTENCE_PLUGIN_NAME,
  summaryCutoffsOf,
} from '@nexus/core';
import type { NexusPlugin, PluginEntry, RegisterOptions } from '@nexus/core';
import { McpUnreachableError } from '@nexus/mcp-pool';
import { MODEL_CATALOG_SERVICE, MODEL_PROVIDER_SERVICE } from '@nexus/model';
import { ManifestError, contractOf, restrictsTools, validateManifest } from '@nexus/sdk';
import type { Manifest } from '@nexus/sdk';
import semver from 'semver';
import { runThreadSources } from '@nexus/tool-adapter';
import type { ThreadSourceOwner } from '@nexus/tool-adapter';

import { withMcpUrlsHeldByHost } from './composition-mcp-bridge.js';
import { isHostMountModule } from './host-mount.js';
import { resolveHarnessHome } from './harness-home.js';
import { MCP_PLUGIN_NAME } from './host-mcp-servers.js';
import { stableStringify } from './stable-stringify.js';
import { nextContextWindowOf } from './model-selection-host.js';
import { createPreStepMiddleware } from './pre-step-middleware.js';
import {
  createSystemPromptMiddleware,
  systemPromptDefaultsOf,
} from './system-prompt-middleware.js';
import { registryFsForThread, registryFsLookup } from './registry-fs-lookup.js';
import { ROW_RULES } from './plugin-row-rules.js';
import { assertPluginCompatible, PluginCompatibilityError } from './plugin-compatibility.js';
import {
  createJournalFile,
  foldJournal,
  isAcceptedRecord,
  PLUGIN_JOURNAL_FILE_NAME,
  PluginJournalError,
  readJournal,
  withFileLock,
} from './plugin-journal.js';
import type { JournalBody } from './plugin-journal.js';
import type { ContributionKey, RowContributions } from './plugin-contributions.js';
import {
  findJsExpr,
  isFunctionPluginModule,
  kernelRowsToSend,
  MODEL_ROW_SERVICES,
} from './plugin-host.js';
import { KERNEL_DURABLE_HOST_SERVICES, KERNEL_HOST_SERVICES } from './kernel-tree.js';
import type { ModelRowServices } from './plugin-host.js';
import { isV2Module } from './v2-module.js';
import type {
  FunctionPluginHost,
  FunctionPluginModule,
  RowVerdict,
  TreeInput,
  TreeRowInput,
  TreeSnapshot,
} from './plugin-host.js';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

/** 會話日誌落盤那一列的模組名。 */
export const SESSION_PERSISTENCE_ENTRY_NAME = '@nexus/core/session-persistence';

/** 出貨的預設清單，放在 `harness/apps/harness/` 底下。 */
export const SHIPPED_CONFIG_FILENAME = 'cordis.yml';

/**
 * serve 專屬的出貨層。疊在 {@link SHIPPED_CONFIG_FILENAME}
 * 之後、使用者的 patch 之前，**只有 serve 載**（`DefaultConfigOptions.serve`）；CLI 不載，`--dump-config` 也跟著入口走。
 *
 * **登記：我們沒有 profile／組合包，所以退到最接近的一個檔**——出貨層是兩個檔；層與層之間不能互相覆寫或刪列，
 * 只能追加列（patch 才能改列），所以它不是 profile 層。
 */
export const SERVE_SHIPPED_CONFIG_FILENAME = 'cordis.serve.yml';

/** 這個模組所有的失敗都是這個型別。訊息一律指得出是哪個檔、哪一列。 */
export class PluginConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PluginConfigError';
  }
}

/**
 * 指到檔案的那一列，它的模組檔別人動得了（或檢查不了）。
 *
 * **分成子類別是為了讓 {@link loadPluginConfig} 分得出兩種「那一列載不起來」**：模組真的載不進來，那一列掉了、其餘照樣起來；
 * 權限被拒整個起不來——理由跟 patch 檔那條是同一則偏離登記（見 {@link assertPrivateFile}），別人寫得動那個檔，
 * 就是別人替你決定跑什麼程式碼，不能降成「少掛一列」。{@link resolveEntryModule} 本身兩種都拋。
 */
export class PluginModuleAccessError extends PluginConfigError {
  constructor(message: string) {
    super(message);
    this.name = 'PluginModuleAccessError';
  }
}

/** 一列的 manifest 不合格。`fatal`：它宣告擋得住或藏得掉工具呼叫，少了它不能開對話。 */
class RowManifestError extends PluginConfigError {
  constructor(
    message: string,
    readonly fatal: boolean,
  ) {
    super(message);
    this.name = 'RowManifestError';
  }
}

/**
 * 一列條目。
 *
 * `name` 是模組 specifier（套件名或子路徑），`config` 原封不動交給 `resolveEntries` 去驗。
 * **`strictObject`**：多寫一個欄位是打錯字，不是擴充點——條目沒有 `inject`／
 * `intercept`／`isolate` 這幾個欄位，安靜吃掉會讓人以為設定生效了。
 */
export const entrySchema = z.strictObject({
  id: z.string().min(1, 'id 不能是空字串').optional(),
  name: z.string().min(1, 'name 要給一個模組 specifier'),
  // `config` 只在這裡確認它是一張表；內容歸 plugin 自己的 `Config` schema。`config: null`
  // （YAML 裡寫了 `config:` 卻沒給值）會落在這條，訊息指得出是哪一列。
  config: z.record(z.string(), z.unknown()).optional(),
  disabled: z.boolean().optional(),
});

export type ConfigEntry = z.infer<typeof entrySchema>;

/**
 * 關不掉的條目，以 `name` 為鍵。
 *
 * **鍵是 `name` 不是 `id`，而那是從 {@link applyEntryPatches} 的解構讀出來的**：
 * `const { id, name, insert, ...overrides } = patch` —— `id` 與 `name` 兩個都不在
 * `overrides` 裡，所以 patch 改不動它們（`name` 給了只是一句斷言，對不上就跳過整條）。
 * 兩個都釘得住，但 `name` 多守一條路：`insert` 進來的列一樣會走到
 * {@link validateEntries}，所以一列
 * `{ name: '@nexus/core/approval-gate', disabled: true }` 換個 id 插進來，以 `name` 為鍵
 * 擋得下，以 `id` 為鍵擋不下。今天那樣插一列不會有任何後果（閘門是
 * `foldApprovalGate` 無條件建的，不看清單），但鍵的選擇不應該靠「今天剛好沒有後果」。
 *
 * **為什麼要有這份名單**：一條指向不存在的 id 的 patch 是**警告不是失敗**
 * （見 {@link applyEntryPatches}），所以在 `approval-gate` 這一列存在之前，
 * `- id: approval-gate` ＋ `disabled: true` 的下場是一行 stderr、`exit 0`、而且
 * `--dump-config` 的輸出跟沒帶那份 patch 逐字相同——量過（2026-09-22）。核准其實照樣
 * 開著，但讀起來像成功關掉了。這個部署是完全內網、多人共用主機，那個誤會的代價由別人付。
 *
 * **名單裡只有核准閘門，而「圍堵不進來」是量過的結論不是疏漏。** 圍堵
 * （`@nexus/core` 的 `containment.ts`）**連 id 都不該有**：它是註冊表管線自己的 `catch`，
 * 不是一顆掛不掛隨人的
 * plugin，而且把它從兩個插入點拿掉的突變量到 **126 條紅**。沒有條目，就沒有「關得掉」
 * 這個問題要擋。
 *
 * **名單上其餘的列是只講設定的條目**——`#settings/*` 那幾列，這裡不寫顆數。理由跟核准閘門同形但不同源：
 * 它們**不裝任何東西**，所以「關掉」對它們沒有意義。名單擋的正是那個誤會。
 *
 * **`@nexus/core/session-persistence` 不在名單上，這是刻意的**：它**代表落盤本身**，
 * 關掉就是兩個入口都只在記憶體裡，一個位元組都不寫。
 *
 * **理由跟名字綁在同一張表上，不共用一段文字**：名單上的列不只一種，共用一段講核准閘門的說明，
 * 關掉 `#settings/thread-title` 的人會拿到一整段對他那一列完全是錯的理由。
 *
 * @see {@link assertNotProtected}
 */
export const PROTECTED_ENTRY_REASONS: ReadonlyMap<string, string> = new Map(
  ROW_RULES.flatMap((rule): [string, string][] =>
    rule.protectedReason === undefined ? [] : [[rule.specifier, rule.protectedReason]],
  ),
);

/**
 * 關不掉的那幾列。見 {@link PROTECTED_ENTRY_REASONS}——**這份名單從那張表導出**，所以兩者不會漂移。
 */
export const PROTECTED_ENTRY_NAMES: ReadonlySet<string> = new Set(PROTECTED_ENTRY_REASONS.keys());

/**
 * 一列 patch。
 *
 * **`looseObject` 而不是 `object`。** patch 的語意是「其餘欄位淺層覆寫上去」，
 * 所以未知欄位必須**活著走到疊完**，再由 {@link entrySchema} 的 `strictObject` 去擋——那時候
 * 才知道它蓋到了哪一列。zod 的 `z.object()` 會把未知鍵**安靜剝掉**，配上去的結果是一條
 * 寫錯欄位的 patch 完全沒有作用也完全沒有訊息。
 */
export const patchSchema = z.looseObject({
  id: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  insert: z.array(z.record(z.string(), z.unknown())).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  disabled: z.boolean().optional(),
});

export type ConfigPatch = z.infer<typeof patchSchema>;

/** 疊加時跳過某一條 patch 的說明，預設印到 stderr。 */
export type PluginConfigWarn = (message: string) => void;

const warnToStderr: PluginConfigWarn = (message) => {
  process.stderr.write(`${message}\n`);
};

/**
 * 把一份 YAML 讀成「頂層是一個陣列，每個元素是一張表」。
 *
 * 兩種方言共用這一段，因為它們的檔案層級規則一樣：**不是頂層陣列就是設定錯了，一律拋**。
 * 空檔與只有註解的檔會 parse 成 `null`，落在同一條——要停用某一層請寫 `[]`。
 *
 * @param source - 檔案全文。
 * @param label - 錯誤訊息裡怎麼稱呼這個檔（路徑）。
 * @returns 頂層的每一列，還沒驗過形狀。
 * @throws {PluginConfigError} YAML 壞了、不是陣列，或某一列不是一張表。
 */
export function parseRows(source: string, label: string): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = parseYaml(source) as unknown;
  } catch (error) {
    throw new PluginConfigError(`${label} 不是合法的 YAML：${String(error)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new PluginConfigError(
      `${label} 的頂層必須是一個陣列。空的檔案與只有註解的檔案都不算——` + '要停用這一層請寫 `[]`。',
    );
  }
  return parsed.map((row, index) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new PluginConfigError(
        `${label} 第 ${String(index + 1)} 列必須是一張表，實際是 ${describe(row)}。`,
      );
    }
    return row as Record<string, unknown>;
  });
}

/** 解析出貨那一份：頂層陣列，每一列之後會被當成條目驗。 */
export function parseEntryList(source: string, label: string): Record<string, unknown>[] {
  return parseRows(source, label);
}

/**
 * 解析使用者那一層。
 *
 * patch 的欄位在這裡就驗，因為它們**不會**被後面的疊加改變；條目的形狀才要等疊完。
 *
 * @param source - 檔案全文。
 * @param label - 路徑，寫進錯誤訊息。
 * @returns 這一層的 patch。
 * @throws {PluginConfigError} 形狀不合。
 */
export function parsePatchList(source: string, label: string): ConfigPatch[] {
  return parseRows(source, label).map((row, index) => {
    const result = patchSchema.safeParse(row);
    if (!result.success) {
      throw new PluginConfigError(
        `${label} 第 ${String(index + 1)} 列不是一條合法的 patch — ${formatIssues(result.error)}`,
      );
    }
    return anchorInsertedNames(result.data, label);
  });
}

/**
 * 把 `insert` 條目裡的檔案路徑錨在 patch 檔旁邊。
 *
 * 沒有它的話，`name: './probe.ts'` 會被
 * {@link resolveEntryModule} 的 `import()` 解析到 **`plugin-config.ts` 自己的位置**——因為裸
 * 的相對 specifier 錨在做 import 的那個模組上，不是使用者手上那個檔。實測的訊息是
 * `Cannot find module '…/harness/apps/harness/src/probe.ts'`，而那底下剛好有同名檔的時候，它會
 * **安靜地載錯一顆**。
 *
 * 做法：
 *
 * - 絕對路徑、以及相對 patch 檔的 `./` 與 `../`，轉成 file URL；
 * - **其餘原樣**——裸的套件名（`@nexus/plugin-echo`）要留給 Node 的解析器，轉成 URL 會讓
 *   它變成一個不存在的檔案路徑。
 * - **對既有條目的 `name` 斷言不動。** 那個欄位是拿來跟清單上的字串比的
 *   （{@link applyEntryPatches} 的 name mismatch 那一條），轉成 file URL 之後它永遠比不中，
 *   而失敗的樣子是「這條 patch 被靜靜跳過」——比載錯模組更難查。所以只動 `insert` 裡的。
 *
 * @param patch - 驗過的一條 patch。
 * @param file - 這條 patch 來自哪個檔，相對路徑錨在它旁邊。
 * @returns 同一條 patch，`insert` 裡的路徑換成 file URL。
 */
function anchorInsertedNames(patch: ConfigPatch, file: string): ConfigPatch {
  if (patch.insert === undefined) return patch;
  const base = dirname(resolve(file));
  return {
    ...patch,
    insert: patch.insert.map((row) => {
      const name = row['name'];
      if (typeof name !== 'string') return row;
      if (!isAbsolute(name) && !name.startsWith('./') && !name.startsWith('../')) return row;
      return { ...row, name: pathToFileURL(resolve(base, name)).href };
    }),
  };
}

const REMOVED_INVARIANT_IDS = [
  'core-invariant',
  'commands-invariant',
  'goal-invariant',
  'plan-mode-invariant',
  'present-invariant',
  'workspace-changes-invariant',
  'sandbox-policy-invariant',
  'todo-invariant',
] as const;

/**
 * 已移除的列與模組共用的一句：同一段訊息也會因為變更紀錄裡的舊筆而印出來，那裡沒有條目可刪，手刪紀錄檔的行會讓序號跳號、serve 起不來。
 */
const REMOVED_IN_JOURNAL_NOTE = `變更紀錄 ${PLUGIN_JOURNAL_FILE_NAME} 裡的舊筆不用動、也不要手刪，只是每次啟動多一行警告。`;

function removedNote(change: string, guide: string): string {
  return `${change}${REMOVED_IN_JOURNAL_NOTE}完整說明在 \`v0.7.0\` 標籤的 docs/upgrade-guide/${guide}/guide.md。`;
}

/**
 * 出貨清單上拿掉的列：id → 講給操作的人聽的那幾句（先講要改什麼，再講完整說明在哪個標籤的哪個檔）。兩個地方讀它，所以講法只有一份：
 *
 * - {@link applyEntryPatches}：patch 或變更紀錄指到這些 id 時，警告換成這一句，照樣跳過；
 * - `plugin-change.ts`：`plugin disable／enable／config-*` 指到這些 id 時回這一句，不寫紀錄、不報錯。
 *
 * 只在疊完之後找不到這個 id 時才用：自己的 patch 用同一個 id 插了別的列，照一般的列處理。
 */
export const REMOVED_ENTRY_IDS: ReadonlyMap<string, string> = new Map([
  [
    'plan-mode-model-call',
    removedNote(
      '`plan-mode-model-call` 這一列已移除，它做的事併進了 `plan-mode` 與 core（#2358）。' +
        'patch 檔裡有指到它的條目就刪掉；本來要關計劃模式的，改成關 `plan-mode`。',
      'v0.6.1/plan-mode-model-call',
    ),
  ],
  [
    'quickjs',
    removedNote(
      '`quickjs` 這一列已移除，`run_javascript` 工具不再提供（#3736）。' +
        'patch 檔裡有指到它的條目就刪掉，`insert` 它的那一列也一樣。',
      'v0.6.3/quickjs-plugin-removed',
    ),
  ],
  [
    'history-source',
    removedNote(
      '`history-source` 這一列已移除，模型歷史固定從會話日誌推（`log`），`state`、`shadow` 不再收。' +
        'patch 檔或自己那份 cordis.yml 裡有 `id: history-source` 的條目就整條刪掉。',
      'v0.6.4/history-source-state-shadow-removed',
    ),
  ],
  ...REMOVED_INVARIANT_IDS.map((id): [string, string] => [
    id,
    removedNote(
      `\`${id}\` 這一列已移除，執行期不再做不變量檢查（#3537）。` +
        'patch 檔裡有指到它的條目就刪掉。',
      'v0.6.3/invariant-companions-removed',
    ),
  ]),
]);

/**
 * 整個套件拿掉的模組名：載入器載不進來時，那一列掉了的訊息接上這幾句，講要改什麼與完整說明在哪。
 * 列 id 是使用者自己取的，所以認模組名。
 */
const REMOVED_MODULES: ReadonlyMap<string, string> = new Map([
  [
    '@nexus/plugin-quickjs',
    removedNote(
      '`@nexus/plugin-quickjs` 已移除，`run_javascript` 工具不再提供（#3736）。' +
        'patch 檔裡有 `name` 是它的 `insert` 列就整列刪掉，指到那一列 id 的覆寫也一起刪。',
      'v0.6.3/quickjs-plugin-removed',
    ),
  ],
]);

function withRemovedModuleNote(module: string, message: string): string {
  const note = REMOVED_MODULES.get(module);
  return note === undefined ? message : `${message}（${note}）`;
}

/**
 * 把 patch 疊到條目清單上。
 *
 * 規則：
 *
 * - 輸入不被改（深拷貝），所以同一份清單可以重放——重載時舊 patch 的值不會被烤進去。
 * - `insert` 不帶 `id` 就接在尾巴；**插進去的列當場進索引**，所以同一串裡後面的 patch
 *   指得到前面插的列：一層要能設定或停用
 *   前一層插進來的列，否則插進來的東西悄悄變成不可 patch 的。
 * - 非 `insert` 的 patch 沒有 `id` → 警告跳過。
 * - `id` 找不到 → 警告跳過，**不是失敗**：一份 overlay 給多個 surface 共用時不必每棵樹都命中。
 * - **`name` 是斷言不是選擇器**：給了而且對不上就警告跳過，原列一個字都不動。
 * - 其餘欄位**淺層覆寫**，所以 `config` 是整份替換不是深層合併：覆寫必須重述要保留的欄位。
 *
 * 條目沒有 `group`，所以索引不用遞迴——扁平一層。
 *
 * @param entries - 疊之前的清單（不會被改）。
 * @param patches - 全部層攤平成一串，照套用順序。
 * @param warn - 跳過某條 patch 時往哪裡講。
 * @returns 疊完的新清單。
 */
export function applyEntryPatches(
  entries: readonly Record<string, unknown>[],
  patches: readonly ConfigPatch[],
  warn: PluginConfigWarn = warnToStderr,
): Record<string, unknown>[] {
  const data = structuredClone(entries) as Record<string, unknown>[];
  if (patches.length === 0) return data;

  const index = new Map<string, Record<string, unknown>>();
  const remember = (rows: readonly Record<string, unknown>[]): void => {
    for (const row of rows) {
      const id = row['id'];
      if (typeof id === 'string') index.set(id, row);
    }
  };
  remember(data);

  for (const patch of patches) {
    const { id, name, insert, ...overrides } = patch;

    if (insert !== undefined) {
      const inserted = structuredClone(insert) as Record<string, unknown>[];
      data.push(...inserted);
      remember(inserted);
      continue;
    }

    if (id === undefined) {
      warn('patch：不是 insert 的 patch 一定要有 id，這一條跳過。');
      continue;
    }

    const target = index.get(id);
    if (target === undefined) {
      const removed = REMOVED_ENTRY_IDS.get(id);
      warn(
        removed === undefined
          ? `patch：找不到 id 為 ${JSON.stringify(id)} 的條目，這一條跳過。`
          : `patch：${removed}這一條跳過。`,
      );
      continue;
    }

    if (name !== undefined && target['name'] !== name) {
      warn(
        `patch：id ${JSON.stringify(id)} 的 name 對不上` +
          `（清單上是 ${JSON.stringify(target['name'])}，patch 寫的是 ${JSON.stringify(name)}），這一條跳過。`,
      );
      continue;
    }

    for (const [key, value] of Object.entries(overrides)) {
      target[key] = value;
    }
  }

  return data;
}

export interface ValidateEntriesOptions {
  /**
   * 疊完之後停用、而那個 `disabled: true` 來自變更紀錄的列：列 id → 紀錄檔的標籤。
   * 關不掉的列落在這裡時，訊息指名是紀錄關的、修法是 `plugin enable <id>`，不叫人去改出貨檔或 patch。見 {@link journalDisabledIds}。
   */
  readonly disabledByJournal?: ReadonlyMap<string, string>;
  /**
   * 不檢查保護名單。**只給寫入口找列用**：紀錄裡留著舊的 `disable`
   * （這一列以前關得掉）時，找列這一步也拋的話，連 `plugin enable` 都寫不進去，就沒有任何指令救得回來。寫入之後的整份清單
   * 照樣經完整的檢查（`plugin-change.ts` 的第 3 步）。
   */
  readonly allowDisabledProtected?: boolean;
}

/**
 * 疊完之後逐列驗形狀。
 *
 * @param rows - 疊完的清單。
 * @param label - 錯誤訊息裡怎麼稱呼這份清單。
 * @returns 驗過的條目。
 * @throws {PluginConfigError} 某一列不合 {@link entrySchema}，或兩列寫了同一個 id。
 */
export function validateEntries(
  rows: readonly Record<string, unknown>[],
  label: string,
  options: ValidateEntriesOptions = {},
): ConfigEntry[] {
  const entries = rows.map((row, position) => {
    const result = entrySchema.safeParse(row);
    if (!result.success) {
      throw new PluginConfigError(
        `${label} 疊完之後第 ${String(position + 1)} 列不是一個合法的條目 — ` +
          formatIssues(result.error),
      );
    }
    // **在這裡問，不是在迴圈後面。** 一份檔案同時寫壞了兩件事的時候，維運者要先看到的是
    // 關於核准的那一句，不是 id 撞號那一句。
    if (options.allowDisabledProtected !== true) {
      assertNotProtected(result.data, label, position, options.disabledByJournal);
    }
    return result.data;
  });

  // **id 重複在這裡就擋。** `resolveEntries` 也會擋，但它的訊息講的是 `plugins[3]` 這種
  // 陣列位置——設定檔的使用者手上沒有那個陣列，他手上有的是一個 id 與兩個檔案。
  const seen = new Map<string, number>();
  for (const [position, entry] of entries.entries()) {
    if (entry.id === undefined) continue;
    const owner = seen.get(entry.id);
    if (owner !== undefined) {
      throw new PluginConfigError(
        `${label} 的第 ${String(owner + 1)} 列與第 ${String(position + 1)} 列都寫了 ` +
          `id ${JSON.stringify(entry.id)}。id 是「哪一次掛載」的答案，兩個人共用它，` +
          '之後每一則訊息都會同時指向兩個。',
      );
    }
    seen.set(entry.id, position);
  }
  return entries;
}

/**
 * 保護名單上的條目不准被 `disabled: true` 關掉——**當場拋，而且在載入期**。
 *
 * **這個檢查住在 {@link validateEntries} 裡，而那個位置是被量具逼出來的、不是偏好。**
 * {@link renderConfigDump} 在印之前自己跑一次 `validateEntries`（「印一棵啟動不起來的樹，
 * 讀的人會以為問題在別的地方」），{@link composeEntries} 走同一支。所以放在這裡的檢查，
 * `--dump-config` 與真的啟動**兩條路都擋得到**。
 *
 * 放到 import／`apply` 那一層就只擋得到真的啟動：`--dump-config` 會高高興興印出
 * `disabled: true`，替錯的信念背書——而 `cordis.yml` 的檔頭正是叫人用 `--dump-config`
 * 看「這台機器上實際長什麼樣」。那等於把這整件事要消滅的病往上搬一層。
 *
 * **`disabled: false` 與沒寫都放行**，只有明著寫 `true` 才拋：擋的是「關掉」這個動作，
 * 不是「提到這一列」。
 *
 * @param entry - 驗過形狀的那一列。
 * @param label - 錯誤訊息裡怎麼稱呼這份清單。
 * @param position - 它在疊完的清單裡的索引（從 0 數）。
 * @param disabledByJournal - 見 {@link ValidateEntriesOptions.disabledByJournal}。
 * @throws {PluginConfigError} 這一列在 {@link PROTECTED_ENTRY_NAMES} 上而且被關掉了。
 */
function assertNotProtected(
  entry: ConfigEntry,
  label: string,
  position: number,
  disabledByJournal?: ReadonlyMap<string, string>,
): void {
  if (entry.disabled !== true) return;
  const reason = PROTECTED_ENTRY_REASONS.get(entry.name);
  if (reason === undefined) return;
  const journal = entry.id === undefined ? undefined : disabledByJournal?.get(entry.id);
  if (journal !== undefined && entry.id !== undefined) {
    // 紀錄裡的 `disable` 只可能是這一列還關得掉的時候寫進去的（之後寫入口會拒），所以是升級撞上的：講出處與那一句修法。
    throw new PluginConfigError(
      `變更紀錄 ${journal} 裡有一筆把 ${JSON.stringify(entry.name)}（id ${JSON.stringify(entry.id)}）停用了，` +
        '而這一列從這一版起關不掉。' +
        reason +
        `修法：跑 \`plugin enable ${entry.id}\`（寫進變更紀錄，不必改出貨檔或 patch）。`,
    );
  }
  throw new PluginConfigError(
    `${label} 疊完之後第 ${String(position + 1)} 列把 ${JSON.stringify(entry.name)} ` +
      '標成了 `disabled: true`，而這一列關不掉。' +
      reason +
      '把這一列的 `disabled` 拿掉（或寫成 `false`）再啟動。',
  );
}

/**
 * {@link assertPrivateFile} 在檢查哪一種檔：錯誤訊息要講得出是哪一個被拒、為什麼要緊。
 */
export interface PrivateFileRole {
  /** 訊息開頭怎麼稱呼它。 */
  readonly subject: string;
  /** 它被別人改掉的後果，接在「拒絕啟動。」之後。 */
  readonly why: string;
}

/** patch 檔：它決定這個行程載入哪些模組。 */
export const PATCH_FILE_ROLE: PrivateFileRole = {
  subject: 'patch 檔',
  why: '這個檔案改得動 plugin 清單，包括把核准關掉。',
};

/** 變更紀錄：它折出來的 patch 決定載入哪些模組，跟舊的 patch 檔同一條理由。 */
export const JOURNAL_FILE_ROLE: PrivateFileRole = {
  subject: '變更紀錄',
  why: '它折出來的 patch 改得動 plugin 清單，包括 insert 新模組進來。',
};

export const checkJournalFile = (path: string): void => assertPrivateFile(path, JOURNAL_FILE_ROLE);

/** `insert` 進來、指到檔案的模組。 */
export const PLUGIN_MODULE_ROLE: PrivateFileRole = {
  subject: 'plugin 模組',
  why: '這個模組會以你的身分在 harness 行程裡執行，比核准閘門、沙箱、圍堵都早。',
};

/**
 * 這個檔案只有目前使用者動得了。
 *
 * **判準**：
 * 一路走到根，任何祖先對群組或其他人可寫（`mode & 0o022`）就拒絕，**除非它帶 sticky 位**
 * （`/tmp` 底下的 per-process 目錄靠這一條才合法）；sticky 但下一層不是自己的，照樣拒絕。
 *
 * **這一條要登記**：我們把它用在 patch 檔上，因為這個部署是完全內網、多人共用主機，而一份 patch 檔**決定
 * 這個行程載入哪些模組**：`insert` 進來的列，它的 `name` 會被 `resolveEntryModule`
 * 直接 import，相對路徑還錨在 patch 檔自己旁邊。別人寫得動那個檔，就是別人替你決定跑
 * 什麼程式碼。
 *
 * **同一條理由也蓋住被 import 的那個模組檔**，
 * 所以 {@link resolveEntryModule} 對指到檔案的條目也跑這一條——射程往前推一跳，登記不變。
 *
 * **核准閘門關不掉，這條檢查照樣要**：`approval-gate` 那一列在 {@link PROTECTED_ENTRY_NAMES} 上、
 * `disabled: true` 當場拋，但 patch 檔照樣改得動其餘每一列的 `config`、關得掉名單外的條目，還能插新模組進來。
 *
 * **先 `realpath` 再檢查**：符號連結會讓「被檢查的路徑」與「真的被讀的檔」變成兩個，而
 * `readFileSync` 跟的是後者。
 *
 * 沒有 `geteuid` 的平台（Windows）直接放行——POSIX 的模式位在那邊沒有對應物，硬檢會變成
 * 一條看起來有在擋、其實在亂擋的規則。我們的部署是 Linux 與 macOS。
 *
 * @param path - 要檢查的檔案路徑。
 * @param role - 它是哪一種檔，只影響錯誤訊息。
 * @throws {PluginConfigError} 檔案或它的某個祖先別人動得了；訊息指名是哪一個。
 */
export function assertPrivateFile(path: string, role: PrivateFileRole = PATCH_FILE_ROLE): void {
  /* v8 ignore next -- Windows 沒有 geteuid，POSIX 的測試走下面那條。 */
  if (process.geteuid === undefined) return;
  const uid = process.geteuid();
  const resolved = realpathSync(path);

  const stats = lstatSync(resolved);
  if (stats.uid !== uid) {
    throw new PluginConfigError(
      `${role.subject} ${resolved} 不屬於目前的使用者（uid ${String(stats.uid)} ≠ ${String(uid)}），` +
        `拒絕啟動。${role.why}`,
    );
  }
  if ((stats.mode & 0o022) !== 0) {
    throw new PluginConfigError(
      `${role.subject} ${resolved} 群組或其他人可寫（mode ${formatMode(stats.mode)}），拒絕啟動。` +
        role.why,
    );
  }

  let child = resolved;
  let childStats = stats;
  for (;;) {
    const parent = dirname(child);
    if (parent === child) return;
    const parentStats = lstatSync(parent);
    const writableByOthers = (parentStats.mode & 0o022) !== 0;
    const sticky = (parentStats.mode & 0o1000) !== 0;
    if (writableByOthers && !sticky) {
      throw new PluginConfigError(
        `${role.subject} ${resolved} 的上層目錄 ${parent} 群組或其他人可寫` +
          `（mode ${formatMode(parentStats.mode)}），拒絕啟動——別人換得掉底下的檔案。${role.why}`,
      );
    }
    /* v8 ignore next 6 -- 要一個 sticky 目錄底下有別人擁有的祖先，測試造不出來。 */
    if (writableByOthers && childStats.uid !== uid) {
      throw new PluginConfigError(
        `${role.subject} ${resolved} 的上層目錄 ${parent} 是 sticky 的，但 ${child} 不屬於目前的` +
          `使用者，拒絕啟動。${role.why}`,
      );
    }
    child = parent;
    childStats = parentStats;
  }
}

/**
 * 讀使用者那一層，**檔案不在就是沒有這一層**。
 *
 * `ENOENT` 回
 * `undefined`，其餘讀取失敗與解析失敗一律拋——一份在那裡卻套不上去的 patch 是設定錯了，
 * 不是「沒有這一層」。
 *
 * @param path - patch 檔（`--patch`）的絕對路徑。
 * @returns 這一層的 patch，檔案不存在時 `undefined`。
 * @throws {PluginConfigError} 檔案在但讀不了、形狀不合，或別人動得了。
 */
export function loadOptionalPatches(path: string): ConfigPatch[] | undefined {
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return undefined;
    throw new PluginConfigError(`讀不到 ${path}：${String(error)}`);
  }
  assertPrivateFile(path);
  return parsePatchList(source, path);
}

/**
 * 讀一個被指名的 overlay，**檔案不在就是設定錯了**。
 *
 * 是呼叫方指名這個檔的，它不在代表路徑寫錯或檔案
 * 沒放上去，安靜跳過會讓人以為 patch 生效了。
 *
 * @param path - `--patch` 給的路徑。
 * @returns 這一層的 patch。
 * @throws {PluginConfigError} 讀不到、形狀不合，或別人動得了。
 */
export function loadOverlayPatches(path: string): ConfigPatch[] {
  let source: string;
  try {
    source = readFileSync(path, 'utf8');
  } catch (error) {
    throw new PluginConfigError(`讀不到 --patch 指定的 ${path}：${String(error)}`);
  }
  assertPrivateFile(path);
  return parsePatchList(source, path);
}

/**
 * 出貨那一份的絕對路徑。`harness/apps/harness/src/` 往上一層就是 `harness/apps/harness/`。
 *
 * **`fileURLToPath` 而不是 `.pathname`**：`.pathname` 不做百分號解碼，安裝路徑裡只要有一個
 * 空白就會變成 `%20`，而 `readFileSync` 開不了那個字面路徑。本機的路徑剛好沒有這種字元，
 * 所以這一格測不出來——它是讀出來的，不是量出來的。
 */
export function shippedConfigPath(): string {
  return fileURLToPath(new URL(`../${SHIPPED_CONFIG_FILENAME}`, import.meta.url));
}

/** serve 專屬出貨層的絕對路徑，見 {@link SERVE_SHIPPED_CONFIG_FILENAME}。 */
export function serveShippedConfigPath(): string {
  return fileURLToPath(new URL(`../${SERVE_SHIPPED_CONFIG_FILENAME}`, import.meta.url));
}

/**
 * 把一列條目變成一個可以載入的 `PluginEntry`。
 *
 * **`module.default ?? module`**：
 * 先看 default，沒有才退回 namespace。兩種形狀都接得住，是因為退路本來就是標準的一部分。
 *
 * **指到檔案的條目，import 之前先過 {@link assertPrivateFile}**。
 * 判別式是 `file:` 開頭：出貨清單的 `name` 全是裸 specifier，patch 裡只有 `insert` 生得出新 `name`，而
 * {@link anchorInsertedNames} 把 `./`、`../`、絕對路徑都轉成了 `file:`；直接寫 `file:///…` 的原樣也是。
 * 裸 specifier（`@nexus/*`、`#settings/*`、`node_modules`）不在射程內，理由同出貨的 `cordis.yml`：它們錨在
 * 安裝樹上，別人動得了那裡就等於動得了整棵樹的原始碼。
 *
 * **射程只到那一個檔**：模組自己再 import 的旁邊檔案不逐一檢查。祖先鏈擋得住別人換掉那個目錄裡的檔，擋不住
 * 旁邊一個 `0664` 的檔被改內容；要逐檔檢查得掛 loader hook，這裡不做。所以放 plugin 的目錄要整個
 * 私有（`docs/reference/plugin-files.md`〈檔案權限〉）。
 *
 * @param entry - 驗過的一列。
 * @param composition - 這一次讀清單的樹開著組合模式。
 * @returns 可以放進 `loadPlugins` 的條目。
 * @throws {PluginConfigError} 模組檔別人動得了、模組載不起來、它匯出的東西不是一顆 plugin，或插件名佔用了 `session-persistence`。
 */
export async function resolveEntryModule(
  entry: ConfigEntry,
  composition = false,
): Promise<PluginEntry> {
  if (entry.name.startsWith('file:')) {
    assertPrivateModule(entry);
    // **import 之前**判：不相容的模組主體一行都沒跑。掉的只有這一列，訊息指名 `套件@版本`、範圍與執行中的版本。
    try {
      assertPluginCompatible(fileURLToPath(entry.name), NEXUS_CORE_VERSION);
    } catch (error) {
      if (!(error instanceof PluginCompatibilityError)) throw error;
      throw new PluginConfigError(`條目 ${describeEntry(entry)} 不相容：${error.message}`);
    }
  }
  let module: Record<string, unknown>;
  try {
    module = (await import(entry.name)) as Record<string, unknown>;
  } catch (error) {
    throw new PluginConfigError(
      `條目 ${describeEntry(entry)} 載不起來：${String((error as Error).message)}`,
    );
  }
  // Include 的允許名單從走 `bridgeEntry` 的列（`isBridgeEntry`）算出來，所以兩邊不會漂移。
  const compatShell = !composition && isV2Module(module) && isPluginShaped(module['default']);
  if (isFunctionPluginModule(module) && !compatShell) {
    const bridged = bridgeEntry(entry, module);
    assertPersistenceNameFree(entry, bridged.plugin);
    return bridged;
  }
  const exported = (module['default'] ?? module) as unknown;
  if (!isPluginShaped(exported)) {
    throw new PluginConfigError(
      `條目 ${describeEntry(entry)} 的模組沒有匯出一顆 plugin——` +
        '要嘛 `export default` 那顆 `NexusPlugin`，要嘛把 `name` 與 `apply` 放在頂層。',
    );
  }
  assertPersistenceNameFree(entry, exported);
  return {
    plugin: exported,
    ...(entry.id === undefined ? {} : { id: entry.id }),
    ...(entry.disabled === undefined ? {} : { disabled: entry.disabled }),
    ...(entry.config === undefined ? {} : { config: entry.config }),
  };
}

/**
 * 插件名 `session-persistence` 只給 {@link SESSION_PERSISTENCE_ENTRY_NAME}。啟動器還沒 import 模組，只能照模組名判落盤掛不掛
 * （`process-launcher.ts` 的 `persistenceRowMounted`）；行程裡照插件名判（`settings/startup.ts` 的 `startupEntryMounted`）。
 * 別的模組用了這個名字，兩邊的答案就不同：日誌有寫，組合行程的 MCP 核准檢查卻沒開。
 */
function assertPersistenceNameFree(entry: ConfigEntry, plugin: PluginEntry['plugin']): void {
  if (
    plugin.name !== SESSION_PERSISTENCE_PLUGIN_NAME ||
    entry.name === SESSION_PERSISTENCE_ENTRY_NAME
  ) {
    return;
  }
  throw new PluginConfigError(
    `條目 ${describeEntry(entry)} 的插件名是 \`${SESSION_PERSISTENCE_PLUGIN_NAME}\`，這個名字只給 ${SESSION_PERSISTENCE_ENTRY_NAME}，所以不掛。` +
      `自己寫的插件請換一個名字；要開關會話日誌，改清單上 ${SESSION_PERSISTENCE_ENTRY_NAME} 那一列的 \`disabled\`。`,
  );
}

/** 橋接外殼上掛的記號：這顆 `NexusPlugin` 是樹上某顆函式插件在相容層的代表。 */
const BRIDGE = Symbol.for('nexus.plugin-bridge');

interface BridgeMeta {
  /** 函式插件的命名空間。 */
  readonly module: FunctionPluginModule;
  /** manifest 宣告提供的服務名（`provides[].token`）：宿主據此知道哪一列應該提供 `systemPrompt`。 */
  readonly provides: readonly string[];
  /** 模組 specifier（`cordis.yml` 的 `name`）：單獨掛上時據它查 `tools.threadSource` 的授權表。 */
  readonly specifier: string;
  readonly manifest: Manifest;
}

type BridgePlugin = NexusPlugin<unknown> & { readonly [BRIDGE]: BridgeMeta };

function bridgeOf(plugin: PluginEntry['plugin']): BridgeMeta | undefined {
  return (plugin as Partial<BridgePlugin>)[BRIDGE];
}

/**
 * 這一列是不是樹上的函式插件在相容層的橋接列。
 *
 * 橋接列跟 `NexusPlugin` 長一樣、佔同一個 id 與位置，`Config` 是 manifest 的 `config`，所以**設定驗證、停用、id 補號、
 * 快照、會話 header 都走相容層那條路**。它的 `apply` 自己不掛任何東西——真正的 `apply` 在樹上跑了一次；這裡只把
 * **登記者就是這一列**的工具折進這一條 thread 的 registry，排在它在清單上的位置（工具順序不變）。
 *
 * **過渡性質**：清單上其餘的列還是 `NexusPlugin`，它們跟 echo 要排在同一份清單、同一個順序裡，所以橋接留著。最後一顆搬出相容層時橋接連同整個相容層一起拿掉。
 */
export function isBridgeEntry(entry: PluginEntry): boolean {
  return bridgeOf(entry.plugin) !== undefined;
}

/**
 * 組裝時掉了、但不擋這條對話的那一種（[#4401](https://github.com/DemianLi/nexus-agent/issues/4401)）：出貨的 `mcp` 列，server 起不來
 * （`failOnStartupError` 管的那個出口）。它擋工具的接法只管自己那台的工具，那些工具本來就不在。
 *
 * **兩個條件都要**：錯是那一型，而且那一列載入的是出貨的模組。部署方自己的插件丟同一型也照「擋得住工具」算。
 *
 * @param entry - 掉了的那一列。
 * @param cause - 它掉的那個錯。
 */
export function dropsWithoutClosing(entry: PluginEntry, cause: unknown): boolean {
  return (
    cause instanceof McpUnreachableError &&
    bridgeOf(entry.plugin)?.specifier === '@nexus/plugin-mcp'
  );
}

function bridgeEntry(entry: ConfigEntry, module: FunctionPluginModule): PluginEntry {
  const row = describeEntry(entry);
  let manifest;
  try {
    manifest = validateManifest(module.manifest, entry.id ?? entry.name);
  } catch (error) {
    if (!(error instanceof ManifestError)) throw error;
    throw new RowManifestError(
      `條目 ${row} 的 manifest 不合格：${error.message}`,
      restrictsTools(module.manifest as { readonly hooks?: object } | undefined),
    );
  }
  if (typeof module.apply !== 'function' && !isHostMountModule(module)) {
    throw new PluginConfigError(`條目 ${row} 是函式插件（有 manifest）卻沒有具名匯出 apply`);
  }
  const plugin: BridgePlugin = {
    name: typeof module.name === 'string' && module.name !== '' ? module.name : manifest.id,
    Config: manifest.config,
    apply() {
      throw new Error(
        `橋接列 ${row} 還沒綁定到樹：只有 loadPluginConfig 交出來的清單上的條目能組裝`,
      );
    },
    [BRIDGE]: {
      module,
      provides: manifest.provides.map((provide) => provide.token),
      specifier: entry.name,
      manifest,
    },
  };
  return {
    plugin,
    ...(entry.id === undefined ? {} : { id: entry.id }),
    ...(entry.disabled === undefined ? {} : { disabled: entry.disabled }),
    ...(entry.config === undefined ? {} : { config: entry.config }),
  };
}

type FoldRegistry = Parameters<NexusPlugin<unknown>['apply']>[0];

interface FoldStep<K extends ContributionKey, Result = void> {
  readonly consumes: readonly K[];
  readonly run: (
    registry: FoldRegistry,
    contributions: Pick<RowContributions, K>,
    owner: ThreadSourceOwner,
  ) => Result;
}

function foldStep<const K extends ContributionKey, Result = void>(
  consumes: readonly K[],
  run: FoldStep<K, Result>['run'],
): FoldStep<K, Result> {
  return { consumes, run };
}

/**
 * 登記進相容層 registry 的工具是 `StructuredTool` 類別；契約上的 `StructuredToolInterface` 在執行期就是它（`tool()` 的回傳）。
 */
const FOLD_STEPS = [
  // 工具連同它登記時帶的選項（`rootOnly`、`outputSchema`）一起折：宿主不認得選項的語意，原樣轉交註冊點，由它
  // 與 fold 處理（子代理那份換成拒絕樁、成功輸出過校驗器）。`outputSchema` 在定義套件裡是「有 `safeParse` 的東西」，
  // 註冊點要的是 zod 型別——執行期是同一個物件。
  foldStep(['tools', 'toolOptions'], (registry, { tools, toolOptions }) => {
    for (const tool of tools) {
      const options = toolOptions.get(tool);
      registry.tools.register(
        tool as StructuredTool,
        options === undefined ? undefined : (options as RegisterOptions),
      );
    }
  }),
  // 核准閘門：**走 `registry.approvals` 的 `gate`／`rules`，來源就是這一列的橋接插件**——`approval-gate-order.test.ts` 的層一仍是
  // `submit-record (submit-record)`。函式閘門的形狀是結構型別（`@nexus/tools` 不 import core），與 core 的 `PreToolListener` 同形；規則閘門交的是資料。
  // 排在工具之後、投影之前：與相容層那一列「`apply` 裡先 `tools.register` 再 `approvals.gate`」同一個順序。
  foldStep(['gates'], (registry, { gates }) => {
    for (const gate of gates) {
      if (gate.ruleSet === undefined) registry.approvals.gate(gate.listener);
      else registry.approvals.rules(gate.ruleSet);
    }
  }),
  // `tools/result` 觀察者：走 `registry.events.on`，**和工具一起折進同一條 thread**——工具與觀察者共用同一個閉包（present 的
  // 交付表），兩者必須在同一條 thread 上成對存在，之後列被卸載也不拆開。事件的簽名由核心的事件表定（`Readonly<PipelineExecution>`、
  // `Readonly<PipelineResultView>`）；`@nexus/tools` 的 `ToolResultListener` 是它的窄視圖（`isError`、`blocks`、`content` 與 `signal`），結構上相容。
  foldStep(['resultListeners'], (registry, { resultListeners }) => {
    for (const listener of resultListeners) {
      registry.events.on('tools/result', listener as (...args: never[]) => void);
    }
  }),
  foldStep(['subscriptions'], (registry, { subscriptions }) => {
    for (const subscription of subscriptions) {
      registry.lifecycle.onDispose(subscription.attach(registry.events));
    }
  }),
  // `agent/pre-step` listener：**一位一顆 middleware**，名字用登記時給的名字、掛在 `beforeAgent`，走 `registry.middleware.use`
  // 且**不帶 `prepend`／`last`**——它在鏈上的位置就是這一列在出貨清單上的位置；一份實例走遍
  // root 與每個子代理（`fold.ts` 的 `pluginMiddleware`）。日誌用**這條 thread 自己的** `registry.sessions`（不走行程級的
  // `session-lookup`：那條多 thread 時可能 `ambiguous`）。細節見 `pre-step-middleware.ts`。
  foldStep(['preSteps'], (registry, { preSteps }) => {
    const cutoffs = summaryCutoffsOf(registry);
    for (const { name, listener } of preSteps) {
      registry.middleware.use(
        createPreStepMiddleware(
          name,
          listener,
          registry.sessions,
          (config, messages) => cutoffs.lookup(config, messages),
          // 每次呼叫才問：模型選擇那一列可能排在這一列之後才掛，使用者也可能在兩輪之間換模型。
          () => nextContextWindowOf(registry),
        ),
      );
    }
  }),
  // 系統提示詞：用快照建一顆 `nexusSystemPrompt` middleware，**帶 `last: true`**——排在每一顆會附加文字的 middleware 之後，後綴才在
  // 段的最後（前綴是前置，位置不影響）；記憶在基座最內層，接在後綴之後。origin 是這一列（`registry.enter` 設的），所以直接呼叫 `loadPlugins` 的測試也量得到它。
  // 預設的 model／cwd 走宿主內部的路（`system-prompt-middleware.ts` 的 `WeakMap`），不是 `NexusServices`；組裝點沒交就是這一列起不來
  // （不退到猜的值）。代入之後頭尾都是空的就不掛——條件不是「有沒有服務」。
  foldStep(['systemPrompt'], (registry, { systemPrompt }) => {
    if (systemPrompt === undefined) return;
    const defaults = systemPromptDefaultsOf(registry);
    if (defaults === undefined) {
      throw new Error(
        'system-prompt 需要組裝點交 model 與 cwd 的預設值（systemPromptDefaultsEntry），這次組裝沒有交：不退到猜的值',
      );
    }
    const middleware = createSystemPromptMiddleware(systemPrompt, defaults);
    if (middleware !== undefined) registry.middleware.use(middleware, { last: true });
  }),
  foldStep(['projections'], (registry, { projections }) => {
    for (const unit of projections) registry.projections.register(unit);
  }),
  // 會話參與者：**走 `registry.sessions.join`，位置就是這一列在清單上的位置**——日誌上 `approval/policy` → `sandbox/mode` →
  // `permission/preset` 的相對順序靠它。參與者安裝失敗只記 warn、
  // 已寫的收不回，與相容層參與者同一個語意（見 `@nexus/session` 的 `join`）。
  foldStep(['participants'], (registry, { participants }) => {
    for (const participant of participants) registry.sessions.join(participant);
  }),
  // 技能來源走 `registry.skills.addSource`，**照那一列登記的順序**：`sources` 依序即優先序（後面的來源贏過前面的同名 skill）。
  // 格式與重名在樹上的提供者登記時就驗過了，這一層的 `NamedEntries` 只是第二道（相容層的列也走它）。
  foldStep(['skillSources'], (registry, { skillSources }) => {
    for (const path of skillSources) registry.skills.addSource(path);
  }),
  foldStep(['memorySources'], (registry, { memorySources }) => {
    for (const path of memorySources) registry.memory.addSource(path);
  }),
  // 命令走 `registry.commands.register`（照登記順序；名字格式與重名在樹上的提供者登記時就驗過了，這一層的 `NamedEntries` 是
  // 第二道，相容層的列也走它——樹上的命令跟相容層的命令撞名要到這裡才掉，是已知的縫）。
  foldStep(['commands'], (registry, { commands }) => {
    for (const definition of commands) registry.commands.register(definition);
  }),
  // 服務走 `registry.services.provide`：同名只收一份，重名當場拋（相容層也提供同名服務時在這裡掉）。
  foldStep(['services'], (registry, { services }) => {
    for (const { name, value } of services) registry.services.provide(name, value);
  }),
] as const;

const THREAD_SOURCES_STEP = foldStep(
  ['threadSources'],
  (registry, { threadSources }, owner): Promise<void> | undefined => {
    if (threadSources.length === 0) return undefined;
    return runThreadSources(registry, threadSources, owner);
  },
);

type ConsumedKeys<Step> = Step extends { readonly consumes: readonly (infer K)[] } ? K : never;

const EVERY_CONTRIBUTION_CONSUMED: [
  Exclude<
    ContributionKey,
    ConsumedKeys<(typeof FOLD_STEPS)[number]> | ConsumedKeys<typeof THREAD_SOURCES_STEP>
  >,
] extends [never]
  ? true
  : {
      readonly missing: Exclude<
        ContributionKey,
        ConsumedKeys<(typeof FOLD_STEPS)[number]> | ConsumedKeys<typeof THREAD_SOURCES_STEP>
      >;
    } = true;

export function registerFolded(
  registry: FoldRegistry,
  contributions: RowContributions,
  owner: ThreadSourceOwner,
): Promise<void> | undefined {
  void EVERY_CONTRIBUTION_CONSUMED;
  for (const step of FOLD_STEPS) step.run(registry, contributions, owner);
  return THREAD_SOURCES_STEP.run(registry, contributions, owner);
}

function bindToTree(
  entry: PluginEntry,
  id: string,
  contributions: RowContributions & { readonly modelServices?: ModelRowServices },
): PluginEntry {
  const bridge = entry.plugin as BridgePlugin;
  const plugin: BridgePlugin & { [MODEL_SERVICES]?: BoundModelServices } = {
    ...bridge,
    apply(registry) {
      return registerFolded(registry, contributions, { id, module: bridge[BRIDGE].module });
    },
    ...(contributions.modelServices !== undefined && {
      [MODEL_SERVICES]: { rowId: id, config: entry.config, services: contributions.modelServices },
    }),
  };
  return { ...entry, plugin };
}

const MODEL_SERVICES = Symbol.for('nexus.model-row-services');

/** 樹上綁給某一列的模型服務，記著是綁給哪一列、照哪一份 config 建的。 */
interface BoundModelServices {
  readonly rowId: string;
  /** 綁定那一刻條目上的 config 物件：條目換了 config（同一個物件以外的任何值），這一份就不是它的。 */
  readonly config: unknown;
  readonly services: ModelRowServices;
}

/** 一列模型供應端：manifest id（認是哪一種供應端）與它提供的服務。 */
export interface ModelRow {
  readonly manifestId: string;
  readonly services: ModelRowServices;
}

/**
 * 這一列是不是模型供應端（manifest 宣告提供 `MODEL_ROW_SERVICES` 之一），是的話它的服務。
 *
 * - **樹上綁過的列**：組 thread 的臨界區裡取的那一份（`plugin-host.ts` 的 `assignModelServices`）。只認綁給同一個列 id、同一份 config 的。
 * - **沒有樹的清單**（手搭清單的測試、`shippedPlugins()`）：沒有樹可讀，就地呼叫模組的 `apply` 一次，設定照 manifest 的 `config` 解。
 *   這些供應端的 `apply` 不取 handle、不登記東西，只回服務。
 *
 * @param entry - 清單上的一列。
 * @returns 不是模型供應端就是 `undefined`。
 * @throws 沒有樹時那一列的設定驗不過，或 `apply` 是非同步的。
 */
export function modelRowOf(entry: PluginEntry): ModelRow | undefined {
  const meta = bridgeOf(entry.plugin);
  if (meta === undefined) return undefined;
  if (!MODEL_ROW_SERVICES.some(({ name }) => meta.provides.includes(name))) return undefined;
  const bound = (entry.plugin as { [MODEL_SERVICES]?: BoundModelServices })[MODEL_SERVICES];
  if (
    bound !== undefined &&
    bound.rowId === (entry.id ?? meta.manifest.id) &&
    bound.config === entry.config
  ) {
    return { manifestId: meta.manifest.id, services: bound.services };
  }
  const parsed = meta.manifest.config.safeParse(entry.config ?? {});
  if (!parsed.success) {
    throw new Error(
      `${entry.id ?? meta.manifest.id} 的 config 驗不過：${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(根)'} ${issue.message}`).join('；')}`,
    );
  }
  const config: unknown = parsed.data;
  const apply = meta.module['apply'] as (
    handles: object,
    config: unknown,
    signal: AbortSignal,
  ) => unknown;
  const provided = apply({}, config, new AbortController().signal);
  if (provided instanceof Promise) {
    throw new Error(`${meta.manifest.id} 的 apply 是非同步的，沒有樹的清單上建不了模型`);
  }
  const value = (name: string): object | undefined => {
    const found = (provided as Record<string, unknown> | undefined)?.[name];
    return typeof found === 'object' && found !== null ? found : undefined;
  };
  const provider = value(MODEL_PROVIDER_SERVICE.name);
  const catalog = value(MODEL_CATALOG_SERVICE.name);
  return {
    manifestId: meta.manifest.id,
    services: {
      ...(provider !== undefined && { provider }),
      ...(catalog !== undefined && { catalog }),
    },
  };
}

/** 沒有樹的呼叫端（手搭清單的測試、基準任務）：組裝時單獨掛一次、取工具、立刻卸載。 */
function bindDetached(entry: PluginEntry, id: string): PluginEntry {
  const meta = bridgeOf(entry.plugin);
  if (meta === undefined) return entry;
  const plugin: BridgePlugin = {
    ...(entry.plugin as BridgePlugin),
    async apply(registry) {
      // 答題管道：從組裝的 registry 讀 `channel` 服務（組裝根提供）。讀不到就是「沒有指定」，
      // 不提供。**每次單獨掛上各讀各的**：同一個行程裡兩份無樹組裝（一份 headless、一份有人在）各有各的值。
      const channel = registry.services.get(CHANNEL_SERVICE);
      // 有沒有圍堵：同樣從這一次組裝的 host 服務 `workspaceRoot` 有沒有值推（組裝點只在有 `--workspace` 時提供）。
      // 根本身是逐條 thread 的，不在這裡取：函式插件在呼叫當下經 `fs` 把手讀 `workspaceRoot()`。
      const contained = registry.services.get('workspaceRoot') !== undefined;
      const { mountDetached } = await import('./plugin-tree.js');
      const contributions = await mountDetached({
        id,
        module: meta.module,
        provides: meta.provides,
        config: entry.config,
        ...(channel === undefined ? {} : { channel }),
        ...(contained && { contained }),
        // 會話查找：**這一次組裝自己的 `registry.sessions`**，只看那一份。查找在呼叫當下才問、不在掛載當下
        // 快取，所以之後 `attachSession` 才綁上來的註冊表也看得到；同一個行程裡兩份無樹組裝各問各的、互不相見。
        sessionLookup: (config) => registry.sessions.forCall(config),
        // fs 查找：**這一次組裝自己的 host-services `fs` 服務**——就是這次組裝 fold 填值的那一格，不是另建的 backend。
        // 在呼叫當下才讀；無樹的組裝一份註冊表就一個 backend，所以不必依 thread 挑（見 `registry-fs-lookup.ts`）。
        fsLookup: registryFsLookup(registry),
        fsForThread: registryFsForThread(registry),
        specifier: meta.specifier,
      });
      await registerFolded(registry, contributions, { id, module: meta.module });
    },
  };
  return { ...entry, plugin };
}

/**
 * 指到檔案的那一列，它的模組檔只有自己動得了。
 *
 * **只有「檔案不在」放過**（`ENOENT`、路徑中間有一段不是目錄的 `ENOTDIR`），交給 `import` 講原本那句
 * 「載不起來」——不然使用者看到的是一個裸的 `ENOENT`，而不是哪一列寫錯了。其餘的解析失敗（讀不到上層目錄、
 * 連結繞圈、URL 不是本機路徑）一律拒絕：檢查不了的東西不能當成檢查過了。
 */
function assertPrivateModule(entry: ConfigEntry): void {
  const reject = (reason: string): never => {
    throw new PluginModuleAccessError(`條目 ${describeEntry(entry)}：${reason}`);
  };
  let path: string;
  try {
    path = realpathSync(fileURLToPath(entry.name));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    return reject(
      `檢查不了 plugin 模組 ${entry.name} 的權限（${String(error)}），拒絕啟動。${PLUGIN_MODULE_ROLE.why}`,
    );
  }
  try {
    assertPrivateFile(path, PLUGIN_MODULE_ROLE);
  } catch (error) {
    reject(error instanceof Error ? error.message : String(error));
  }
}

/** 變更紀錄那一層的來源。 */
export interface JournalSource {
  /** 紀錄檔的絕對路徑。 */
  readonly path: string;
  /** 還沒寫進紀錄的內容，接在已有的後面折：寫入前驗證「這一筆寫下去之後清單長什麼樣」用。 */
  readonly pending?: readonly JournalBody[];
}

/** 組裝一次要讀的東西。 */
export interface PluginConfigSources {
  /** 出貨那一份的路徑，省略即 {@link shippedConfigPath}。 */
  readonly shipped?: string;
  /**
   * 追加在出貨那一份**後面**、仍算出貨的檔（serve 專屬層，見 {@link SERVE_SHIPPED_CONFIG_FILENAME}），照給的順序。
   * 它們的列接在出貨列後面，dump 的來源註解標各自的檔；使用者的 patch 照樣疊在全部出貨列之上。
   */
  readonly shippedLayers?: readonly string[];
  /** 一份 patch 檔當一層（測試與函式庫層級用）；產品路徑不走它，走 {@link journal}。 */
  readonly userPatch?: string;
  /** 變更紀錄折出來的那一層，疊在出貨層之後、`--patch` 之前。 */
  readonly journal?: JournalSource;
  /** `--patch` 指定的檔，照命令列順序。 */
  readonly overlays?: readonly string[];
  /** 跳過某條 patch 時往哪裡講，省略即 stderr。 */
  readonly warn?: PluginConfigWarn;
}

/**
 * 疊完三層，但**還沒 import 任何模組**。
 *
 * 分出這一層是為了 `--dump-config`：它要印的是疊完的設定，而印設定不該需要
 * 把每一顆 plugin 都載起來。
 *
 * **所有層攤平成一次 {@link applyEntryPatches} 呼叫**，不是每層各呼叫一次——分層
 * 各呼叫一次會在層與層之間重建索引，印出一棵啟動從來不會掛的樹。
 *
 * @param sources - 三層的來源。
 * @returns 疊完並驗過的條目清單。
 * @throws {PluginConfigError} 任何一層讀不了、形狀不合，或疊完之後有壞掉的列。
 */
export function composeEntries(
  sources: PluginConfigSources = {},
  options: Pick<ValidateEntriesOptions, 'allowDisabledProtected'> = {},
): ConfigEntry[] {
  return composeEntriesWithReport(sources, options).entries;
}

/**
 * {@link composeEntries}，多交出各層的報告：變更紀錄有幾筆、`--patch` 蓋到哪幾列。
 *
 * @param sources - 各層的來源。
 * @param options - `allowDisabledProtected` 只給寫入口找列用，見 {@link ValidateEntriesOptions}。
 * @returns 疊完並驗過的條目清單，與各層的報告。
 * @throws {PluginConfigError} 任何一層讀不了、形狀不合，或疊完之後有壞掉的列。
 */
export function composeEntriesWithReport(
  sources: PluginConfigSources = {},
  options: Pick<ValidateEntriesOptions, 'allowDisabledProtected'> = {},
): {
  readonly entries: ConfigEntry[];
  readonly report: LayerReport;
  /** 疊之前的出貨列與全部層攤平後的 patch：樹上的插件從這裡讀，不另外再讀一次檔。 */
  readonly source: ComposeSource;
  /** 紀錄裡最後一筆被接受的改動的序號，跟這一份條目是同一次讀的。 */
  readonly acceptedSeq: number | null;
} {
  const { shipped, rows, rowOrigins, layers, report, acceptedSeq } = readLayers(sources);
  const patches = layers.flatMap((layer) => layer.patches);
  return {
    entries: validateEntries(applyEntryPatches(rows, patches, sources.warn), shipped, {
      ...options,
      disabledByJournal: journalDisabledIds(layers),
    }),
    report,
    source: { shipped, rows, rowOrigins, patches },
    acceptedSeq,
  };
}

/** {@link composeEntriesWithReport} 疊之前的原料。 */
export interface ComposeSource {
  /** 出貨 `cordis.yml` 的路徑。 */
  readonly shipped: string;
  /** 出貨列（出貨檔加 serve 專屬層），照順序。 */
  readonly rows: readonly Record<string, unknown>[];
  /** 每一列出貨列來自哪個檔，與 `rows` 同長同序。 */
  readonly rowOrigins: readonly string[];
  /** 各層攤平成一串、照套用順序的 patch。 */
  readonly patches: readonly ConfigPatch[];
}

/**
 * 各層的報告。**不帶設定值**：快照與日誌都從這裡取材。
 */
export interface LayerReport {
  /** 變更紀錄那一層；沒有給 `journal` 來源（測試、`--dump-default-config`）就沒有。 */
  readonly journal?: {
    readonly path: string;
    /** 紀錄檔在不在。 */
    readonly exists: boolean;
    /** 紀錄幾筆（不含還沒寫的）。 */
    readonly records: number;
    /** 最後一筆的序號。 */
    readonly lastSeq: number | null;
  };
  /**
   * 未稽核的覆蓋層：`--patch` 給的檔，與它們指到（改或插入）的列 id。這一層不經過變更紀錄，所以寫入口看不到它，
   * 稽核也看不到——這份報告就是讓它不要靜靜地在。
   */
  readonly overlays: readonly {
    readonly file: string;
    /** 這個檔的 patch 指到的列 id，依出現順序、不重複。 */
    readonly rows: readonly string[];
  }[];
}

/** 一層 patch 加上它在 dump 的來源註解裡叫什麼。 */
export interface ConfigLayer {
  /** 來源標籤，dump 的 `# ==` 註解印的就是這個。 */
  readonly label: string;
  readonly patches: readonly ConfigPatch[];
  /**
   * 只有變更紀錄那一層有：紀錄裡**已寫下的**筆（不含這次要寫的 `pending`）折完之後停用的列 id。
   * 分開算是因為 `pending` 跟紀錄折在同一層，而這次新寫的 `disable` 不是「紀錄關的」。
   */
  readonly recordedDisabled?: ReadonlySet<string>;
}

/**
 * 疊完之後哪幾列的 `disabled: true` 來自變更紀錄：列 id → 紀錄那一層的標籤。
 *
 * 照疊的順序走一遍，每一列取**最後一條**寫了 `disabled` 的 patch：它在紀錄那一層、而且是紀錄已寫下的筆關的，才算。
 * 之後的 `--patch` 又寫了 `disabled` 就以它為準。只看帶 `id` 的 patch，`insert` 進來的列不算。
 *
 * @param layers - 各層，照疊的順序。
 * @returns 列 id → 紀錄的標籤。
 */
function journalDisabledIds(layers: readonly ConfigLayer[]): Map<string, string> {
  const last = new Map<string, string | undefined>();
  for (const layer of layers) {
    for (const patch of layer.patches) {
      if (patch.id === undefined || patch.disabled === undefined) continue;
      const fromJournal = patch.disabled && layer.recordedDisabled?.has(patch.id) === true;
      last.set(patch.id, fromJournal ? layer.label : undefined);
    }
  }
  const result = new Map<string, string>();
  for (const [id, label] of last) if (label !== undefined) result.set(id, label);
  return result;
}

/**
 * 把三層讀進來，**還沒疊**。
 *
 * `composeEntries` 與 {@link renderConfigDump} 共用這一段，所以 dump 印出來的層與啟動真的
 * 疊的層是同一組：dump 不可能與實際啟動漂移，因為它復用掛載程式碼。
 *
 * @param sources - 三層的來源。
 * @returns 出貨檔的路徑、它的每一列，以及帶標籤的各層。
 * @throws {PluginConfigError} 任何一層讀不了或形狀不合。
 */
function readLayers(sources: PluginConfigSources): {
  shipped: string;
  rows: Record<string, unknown>[];
  /** 每一列出貨列來自哪個檔，與 `rows` 同長同序。 */
  rowOrigins: string[];
  layers: ConfigLayer[];
  report: LayerReport;
  /** 紀錄裡最後一筆被接受的改動的序號；沒有紀錄、或紀錄裡一筆都沒被接受就是 `null`。 */
  acceptedSeq: number | null;
} {
  const shipped = sources.shipped ?? shippedConfigPath();
  const rows: Record<string, unknown>[] = [];
  const rowOrigins: string[] = [];
  for (const path of [shipped, ...(sources.shippedLayers ?? [])]) {
    let source: string;
    try {
      source = readFileSync(path, 'utf8');
    } catch (error) {
      throw new PluginConfigError(`讀不到出貨的 ${path}：${String(error)}`);
    }
    for (const row of parseEntryList(source, path)) {
      rows.push(row);
      rowOrigins.push(path);
    }
  }

  const layers: ConfigLayer[] = [];
  if (sources.userPatch !== undefined) {
    const patches = loadOptionalPatches(sources.userPatch);
    if (patches !== undefined) layers.push({ label: sources.userPatch, patches });
  }
  let journalReport: LayerReport['journal'];
  let acceptedSeq: number | null = null;
  if (sources.journal !== undefined) {
    const read = readJournalLayer(sources.journal);
    if (read.patches.length > 0) {
      layers.push({
        label: read.label,
        patches: read.patches,
        recordedDisabled: read.recordedDisabled,
      });
    }
    journalReport = read.report;
    acceptedSeq = read.acceptedSeq;
  }
  const overlays: { file: string; rows: string[] }[] = [];
  for (const overlay of sources.overlays ?? []) {
    const patches = loadOverlayPatches(overlay);
    layers.push({ label: overlay, patches });
    overlays.push({ file: overlay, rows: rowsTouchedBy(patches) });
  }
  return {
    shipped,
    rows,
    rowOrigins,
    layers,
    report: { ...(journalReport !== undefined && { journal: journalReport }), overlays },
    acceptedSeq,
  };
}

/** 一批 patch 指到的列 id：`insert` 進來的用它的 id（沒寫就用 name），其餘用 patch 的 id。 */
function rowsTouchedBy(patches: readonly ConfigPatch[]): string[] {
  const ids = new Set<string>();
  for (const patch of patches) {
    if (patch.insert !== undefined) {
      for (const row of patch.insert) {
        const id = row['id'] ?? row['name'];
        if (typeof id === 'string') ids.add(id);
      }
    } else if (patch.id !== undefined) {
      ids.add(patch.id);
    }
  }
  return [...ids];
}

/**
 * 讀變更紀錄那一層，折成 patch。
 *
 * 紀錄檔**讀端不取鎖**：最後一行還沒寫完就略過（`plugin-journal.ts`）。紀錄檔不在就沒有這一層。權限檢查與 `--patch` 檔同一條
 * （{@link assertPrivateFile}）：它決定這個行程載入哪些模組，別人寫得動就是別人替你決定跑什麼。
 */
function readJournalLayer(source: JournalSource): {
  patches: ConfigPatch[];
  label: string;
  /** 已寫下的筆（不含 `pending`）折完之後停用的列 id，見 {@link ConfigLayer.recordedDisabled}。 */
  recordedDisabled: Set<string>;
  report: NonNullable<LayerReport['journal']>;
  acceptedSeq: number | null;
} {
  let contents;
  try {
    contents = readJournal(source.path, { check: checkJournalFile });
  } catch (error) {
    if (error instanceof PluginJournalError) throw new PluginConfigError(error.message);
    throw error;
  }
  const label = source.path;
  const bodies: JournalBody[] = [...(contents?.records ?? [])];
  const recordedDisabled = new Set<string>();
  for (const row of foldJournal(bodies)) {
    if (row['disabled'] === true && typeof row['id'] === 'string') recordedDisabled.add(row['id']);
  }
  bodies.push(...(source.pending ?? []));
  const patches = foldJournal(bodies).map((row, index) => {
    const result = patchSchema.safeParse(row);
    if (!result.success) {
      throw new PluginConfigError(
        `${label} 折出來的第 ${String(index + 1)} 條 patch 不合法 — ${formatIssues(result.error)}`,
      );
    }
    return result.data;
  });
  const records = contents?.records ?? [];
  return {
    patches,
    label,
    recordedDisabled,
    // 最後一筆**被接受的**改動的序號：`failed`、`rejected` 是只記不折的筆，不算。
    acceptedSeq: records.findLast((record) => isAcceptedRecord(record))?.seq ?? null,
    report: {
      path: source.path,
      exists: contents !== undefined,
      records: records.length,
      lastSeq: records.at(-1)?.seq ?? null,
    },
  };
}

/**
 * 把疊完的設定印成一份**讀得回來的** YAML。
 *
 * 規則：
 *
 * - **所有層攤平成一次 {@link applyEntryPatches} 呼叫**，跟啟動的呼叫形狀完全一樣。分層各
 *   呼叫一次會在層與層之間重建 id 索引，印出一棵啟動從來不會掛的樹。
 * - **來源是從前綴快照按位置 diff 出來的**：疊完第 1..k 層之後某一列的 JSON 變了，就算第 k
 *   層修過它；索引超出前一份快照長度的，是第 k 層插進來的。patch 演算法只會原地改寫或在
 *   尾巴追加，所以頂層索引在各快照之間指的是同一列。
 * - **每一段來源相同的連續列前面加一行 `# ==` 註解**，所以輸出既看得出哪一段來自哪個檔，
 *   又仍然是一份合法的 YAML 文件。
 * - **沒命中任何列的 patch 帶著層標籤報出去**，與啟動時的警告一致。早先那幾層在每一份含
 *   有它們的快照裡看到的前置狀態都一樣，所以每份快照的警告清單是前一份的延長，新增的尾巴
 *   屬於剛加進來的那一層。
 *
 * **不做黃金檔比對。** 測試驗的是結構性質。
 *
 * @param sources - 三層的來源。
 * @returns 一份 YAML 文件，帶來源註解。
 * @throws {PluginConfigError} 任何一層讀不了、形狀不合，或疊完之後有壞掉的列。
 */
export function renderConfigDump(sources: PluginConfigSources = {}): string {
  const { shipped, rows, rowOrigins, layers } = readLayers(sources);
  const warn = sources.warn ?? warnToStderr;

  // **每份快照都自己 clone 一份 patch**：`applyEntryPatches` 會把 `insert` 的列放進結果，
  // 共用同一批 patch 物件會讓後一份快照的改動漏進前一份的結果裡。
  const snapshot = (count: number, warnings: string[]): Record<string, unknown>[] =>
    applyEntryPatches(
      rows,
      structuredClone(layers.slice(0, count).flatMap((layer) => [...layer.patches])),
      (message) => warnings.push(message),
    );

  const origins = rowOrigins.map((origin) => ({ origin, patchedBy: [] as string[] }));
  let previous: Record<string, unknown>[] = rows;
  let previousWarnings: string[] = [];
  let composed: Record<string, unknown>[] = rows;

  for (const [index, layer] of layers.entries()) {
    const warnings: string[] = [];
    composed = snapshot(index + 1, warnings);
    for (const line of warnings.slice(previousWarnings.length)) warn(`[${layer.label}] ${line}`);

    const before = previous.map((row) => JSON.stringify(row));
    for (const [position, row] of composed.entries()) {
      if (position >= before.length) origins.push({ origin: layer.label, patchedBy: [] });
      else if (JSON.stringify(row) !== before[position])
        origins[position]?.patchedBy.push(layer.label);
    }
    previous = composed;
    previousWarnings = warnings;
  }

  // 疊完先驗過才印：印一棵啟動不起來的樹，讀的人會以為問題在別的地方。
  validateEntries(composed, shipped, { disabledByJournal: journalDisabledIds(layers) });
  return groupedDump(composed, origins);
}

/** 每一段來源相同的連續列，前面加一行 `# ==`。 */
function groupedDump(
  composed: readonly Record<string, unknown>[],
  origins: readonly { origin: string; patchedBy: string[] }[],
): string {
  const lines: string[] = [];
  let current: string | undefined;
  let group: Record<string, unknown>[] = [];
  const flush = (): void => {
    if (current === undefined || group.length === 0) return;
    lines.push(`# == ${current}`);
    lines.push(stringifyYaml(group).trimEnd());
    group = [];
  };
  for (const [index, row] of composed.entries()) {
    const record = origins[index];
    if (record === undefined) continue;
    const label =
      record.patchedBy.length === 0
        ? record.origin
        : `${record.origin}, patched by ${record.patchedBy.join(', ')}`;
    if (label !== current) {
      flush();
      current = label;
    }
    group.push(row);
  }
  flush();
  return `${lines.join('\n')}\n`;
}

/** 清單上的一列：掉了要照列 id 判，模組名給訊息用。 */
export interface ListRow {
  readonly id: string;
  readonly module: string;
  /** 不在必掛名單上、但組 thread 時掉了也不能開對話（擋得住或藏得掉工具呼叫的插件）。 */
  readonly fatal?: true;
  /**
   * 送進內核、擋得住或藏得掉工具呼叫的列：組合模式下它在組 thread 時才掉，那條對話也開不起來
   * （葉子的樹把這種列標成不能少掛）。
   */
  readonly restrictsInKernel?: true;
}

/**
 * 啟動時掉了的一列。讀清單那一次交出 `module`／`config`
 * 兩步，組裝那一次（`startup-audit.ts` 的 `assemblyDropsOf`）補上 `apply`／`requires` 兩步。
 */
export interface StartupDrop {
  /** 條目 id。沒寫 id 的列（只有 `insert` 進來的會這樣）：設定那一步是補過號的 id，模組那一步是模組 specifier。 */
  readonly id: string;
  /** 模組 specifier，即那一列的 `name`。組裝點自己加的外掛不是清單上的列，沒有這個名字，見 `startup-audit.ts`。 */
  readonly module: string;
  /**
   * 掉在哪一步：模組載不進來（或匯出的不是一顆 plugin、插件名佔用了 `session-persistence`）、設定驗不過，或組裝時 `apply` 失敗（含撞到基座保留的
   * 工具名）、`requires` 缺件。
   */
  readonly stage: 'module' | 'config' | 'apply' | 'requires';
  /** 指名那一列的原因，跟整個拋的那一句同一句。 */
  readonly message: string;
  /** 不在必掛名單上、但這一列裝不上也不能開對話（擋得住或藏得掉工具呼叫的插件）。 */
  readonly fatal?: true;
  /**
   * 組合模式下掉了這一列，之後開對話會怎樣；沒填是只少這一列（或由 {@link fatal} 決定）。`closes`：對話開不起來。
   * `unjudged`：缺的是只有對話行程才有的宿主服務（或提供者缺的是它），讀清單的這個行程判不了。
   */
  readonly inComposition?: 'closes' | 'unjudged';
  /**
   * 帶堆疊與 `cause` 鏈的全文（`formatActivationError`），多行。**只有 Cordis 樹的稽核（`auditTreeEntries`）填**，且只進起不來那則
   * 訊息（`startupDiagnostic`）；`message` 維持一行，回到網頁的路徑與警告一律只用 `message`。
   */
  readonly detail?: string;
  /**
   * 清單上那一列：設定那一步的已標成 `disabled: true`，組裝那兩步的是交給組裝的那一顆。模組那一步掉的沒有：它不在
   * 清單上，見 {@link loadPluginConfig}。
   */
  readonly entry?: PluginEntry;
}

/** 照樣掛上、但要警告的一列：這顆 plugin 沒有設定格式，那一列卻寫了 `config`。 */
export interface IgnoredConfig {
  readonly id: string;
  readonly module: string;
}

export interface LoadedPluginConfig {
  /**
   * 可以交給 `loadPlugins` 的清單。**設定驗不過的那一列還在，改成 `disabled: true`**：掉了的列算沒掛，
   * 標成停用，載入器才會記進 `disabledEntries`，折疊那側與 `startupSetting`／`startupEntryMounted` 都把它當沒掛。
   */
  readonly plugins: readonly PluginEntry[];
  /** 掉了哪幾列：模組那一步的在前、設定那一步的在後，各自依清單順序。哪幾列掉了要整個起不來由呼叫端判（`startup-audit.ts`）。 */
  readonly dropped: readonly StartupDrop[];
  /** 照樣掛上、但寫的 `config` 沒有作用的列。 */
  readonly ignoredConfig: readonly IgnoredConfig[];
  /**
   * 樹上起得來、組合模式的對話行程裡卻掛不上而且擋對話的列。只給啟動警告（`startup-audit.ts` 的 `startupWarning`）：
   * 這個行程照樣掛著它們，不算在 `dropped`。
   */
  readonly closingInComposition?: readonly StartupDrop[];
  /**
   * {@link plugins} 裡每一顆條目的 id 與模組名，以條目物件為鍵。組裝時掉了的列只帶著條目物件回來，警告要寫 id 與
   * 模組名、必掛名單要比 id，從這裡查（`startup-audit.ts`）。
   */
  readonly rows: ReadonlyMap<PluginEntry, ListRow>;
  /**
   * 疊完、驗過、**還沒 import 任何模組**的那份清單（{@link composeEntries} 的回傳值，原樣）——`--dump-config` 印的就是
   * 這一份（同一組層、同一次 {@link applyEntryPatches}、同一次 {@link validateEntries}）。會話日誌 header 的插件清單與
   * 設定雜湊從這裡投影（`session-header-metadata.ts`），
   * **不另外再疊一次**：兩次讀檔之間 patch 被改的話，header 會描述一棵沒有掛過的樹。
   *
   * 啟動時才掉的列（{@link dropped}）在這裡照宣告的樣子留著，同 `--dump-config`。
   */
  readonly entries: readonly ConfigEntry[];
  /**
   * MCP 列換掉網址**之前**那一份宣告的 HMAC，跟 {@link entries} 一格對一格，別的列是 `undefined`；只有組合模式的樹有
   * （那時 `entries` 的網址由宿主扣著，只看它分不出網址改了沒）。金鑰只在這個行程的記憶體裡。
   * 只拿來在行程內比對，**不寫檔、不進日誌**。
   */
  readonly mcpDeclarationDigests?: readonly (string | undefined)[];
  /**
   * {@link entries} 每一列解析後的 id，一格對一格。
   * 寫了 `id` 的列就是那個 id；沒寫的（只有 `insert` 進來的會這樣）是載入器補的那個號，跟 {@link rows}、
   * {@link StartupDrop.id} 同一套。模組載不進來的列載入器沒補過號，用 `id ?? name`，同 {@link StartupDrop.id} 的規則。
   * 「磁碟上有哪幾列」要從這裡走，不能從 {@link rows} 或 {@link plugins} 走：模組那一步掉了的列、與停用而且模組載
   * 不起來的列不在那兩份裡。
   */
  readonly ids: readonly string[];
  /**
   * 各層的報告：變更紀錄幾筆、舊 patch 檔有沒有被略過、`--patch` 蓋到哪幾列。**不帶設定值。**
   * 快照（`plugin-snapshot.ts`）與伺服器日誌從這裡取材。
   */
  readonly layers: LayerReport;
  /**
   * 變更紀錄裡**最後一筆被接受的**改動的序號（{@link isAcceptedRecord}），沒有就是 `null`。跟 {@link entries}
   * 是同一次讀的。放在這裡而不是 {@link layers}：`layers` 整份進快照檔，這個數字只給「試組掉在 `requires` 的列什麼時候
   * 重試」用（`thread-plugin-list.ts`），不屬於對外報的那份。
   */
  readonly acceptedSeq: number | null;
}

/**
 * 組裝：疊完、驗完，再把每一列的模組 import 進來，逐列驗一次設定。
 *
 * **一列自己的失敗只讓那一列掉**，
 * 掉了哪幾列交出去，哪幾列掉了要整個失敗由呼叫端拿必掛名單判（`startup-audit.ts`）：
 *
 * - **模組載不進來、匯出的不是一顆 plugin、或插件名佔用了 `session-persistence`**：那一列不在回傳的清單上，
 *   所以載入器標不到它，折疊那側會把它讀成「清單上沒有」而不是「關掉」。射程：出貨的列是 `@nexus/*`／`#settings/*`
 *   的裸 specifier，patch 又改不動既有列的 `name`（{@link applyEntryPatches} 的解構），所以只有 `insert` 進來的列
 *   或安裝壞掉才走得到這一格。停用的列模組載不起來時不算掉。
 * - **設定驗不過**：那一列留在清單上、改成 `disabled: true`（見 {@link LoadedPluginConfig.plugins}）。
 * - **沒有設定格式卻寫了 `config`**：不算掉，原樣交下去，記進
 *   {@link LoadedPluginConfig.ignoredConfig} 讓呼叫端印警告。
 *
 * 整份的錯整個拋：讀檔、疊層、條目形狀、重複 id、關不掉的列被關掉；
 * 權限被拒也整個拋（{@link PluginModuleAccessError}）。
 *
 * @param sources - 三層的來源。
 * @returns 清單、掉了的列、寫了沒作用的 `config` 的列。
 * @throws {PluginConfigError} 整份的錯，或權限被拒。
 */
export async function loadPluginConfig(
  sources: PluginConfigSources = {},
  options: LoadPluginConfigOptions = {},
): Promise<LoadedPluginConfig> {
  const { tree, checkKernelRows } = options;
  // 有樹的話，「讀清單 → 推給樹 → 等收斂 → 取工具快照」是一段臨界區（`plugin-tree.ts`）：兩條 thread 同時組裝時，
  // 各自拿到的工具跟自己讀到的清單相符。
  if (tree !== undefined) {
    return tree.run(() => loadPluginConfigOnce(sources, tree, checkKernelRows));
  }
  return loadPluginConfigOnce(sources, undefined, checkKernelRows);
}

export interface LoadPluginConfigOptions {
  /**
   * 產品路徑的樹（`cordis-root.ts` 的 `root.tree`）：函式插件的工具從這棵長壽的樹來。省略就是**沒有樹的呼叫端**
   * （手搭清單的測試、基準任務、驗證寫入用的疊檔）：函式插件的列在組裝時單獨掛一次，驗證寫入的疊檔路徑根本不組裝。
   */
  readonly tree?: FunctionPluginHost;
  /**
   * 內核會拒收的列（{@link checkKernelRow}）也算掉了，就算樹上起得來：試掛用的是 Cordis 樹，不經過內核。
   * 組合模式的樹（`leaf-tree.ts`）自己查，不用給。
   */
  readonly checkKernelRows?: true;
}

const MCP_DIGEST_KEY = randomBytes(32);

/** 一列 MCP 宣告的 HMAC，別的列是 `undefined`。只能跟同一個行程算的比，見 {@link LoadedPluginConfig.mcpDeclarationDigests}。 */
export function mcpDeclarationDigest(entry: ConfigEntry): string | undefined {
  if (entry.name !== MCP_PLUGIN_NAME) return undefined;
  return createHmac('sha256', MCP_DIGEST_KEY)
    .update(stableStringify({ id: entry.id, name: entry.name, config: entry.config ?? {} }))
    .digest('hex');
}

function deferred(verdict: RowVerdict): boolean {
  return verdict.kind === 'dropped' && verdict.deferredRegistration === true;
}

/**
 * 樹上掉了、但這裡判不了內核那一邊掛不掛得上的列。兩邊給 `apply` 的東西只有服務把手不同：葉子多幾個宿主服務、看得到依賴
 * 排序後才交出的服務，而且幾種登記延後做。所以判不了的是：`apply` 期間有延後登記拋過的列，以及它拿不到、內核那邊拿得到
 * 服務的列（必要的要缺的每一個都拿得到）。拿得到的服務：宿主只給內核的（落盤那幾個要清單掛著落盤）、樹上起來的列與判不了
 * 的列提供的。必要服務版本不合的一定掛不上，不算。
 */
function unjudgedRows(
  sent: ReturnType<typeof kernelRowsToSend>['sent'],
  snapshot: TreeSnapshot,
  durable: boolean,
): ReadonlySet<string> {
  const obtainable = new Map(
    [...KERNEL_HOST_SERVICES, ...(durable ? KERNEL_DURABLE_HOST_SERVICES : [])].map(
      ({ name, version }) => [name, version],
    ),
  );
  const offer = ({ provides }: Manifest): void => {
    for (const { token, version } of provides) obtainable.set(token, version);
  };
  const fits = (token: string, range: string): boolean => {
    const version = obtainable.get(token);
    return version !== undefined && semver.satisfies(version, range);
  };
  const unjudged = new Set<string>();
  for (const { row, manifest } of sent) {
    const verdict = snapshot.verdict(row.id);
    if (verdict.kind === 'active') offer(manifest);
    if (!deferred(verdict)) continue;
    unjudged.add(row.id);
    offer(manifest);
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const { row, manifest } of sent) {
      const verdict = snapshot.verdict(row.id);
      if (unjudged.has(row.id) || verdict.kind !== 'dropped') continue;
      const required = manifest.consumes.filter(({ optional }) => optional !== true);
      if (required.some(({ token, range }) => obtainable.has(token) && !fits(token, range))) {
        continue;
      }
      const missing = verdict.missing ?? [];
      const differs =
        missing.length > 0
          ? missing.every((name) => obtainable.has(name))
          : manifest.consumes.some(
              ({ token, range }) => verdict.absent?.includes(token) === true && fits(token, range),
            );
      if (!differs) continue;
      unjudged.add(row.id);
      offer(manifest);
      grew = true;
    }
  }
  return unjudged;
}

async function loadPluginConfigOnce(
  sources: PluginConfigSources,
  tree: FunctionPluginHost | undefined,
  checkKernelRows: true | undefined,
): Promise<LoadedPluginConfig> {
  const composed = composeEntriesWithReport(sources);
  const { report, source, acceptedSeq } = composed;
  const entries =
    tree?.composition === true ? withMcpUrlsHeldByHost(composed.entries) : composed.entries;
  const loaded: { readonly row: ConfigEntry; readonly entry: PluginEntry }[] = [];
  const dropped: StartupDrop[] = [];
  // `entries` 每一列解析後的 id：先放「宣告的 id 或模組名」，載進來的那幾列等載入器補完號再換成補過的那個。
  const ids = entries.map((row) => row.id ?? row.name);
  const loadedAt: number[] = [];
  for (const [position, row] of entries.entries()) {
    try {
      loaded.push({ row, entry: await resolveEntryModule(row, tree?.composition) });
      loadedAt.push(position);
    } catch (error) {
      if (error instanceof PluginModuleAccessError || !(error instanceof PluginConfigError)) {
        throw error;
      }
      if (row.disabled === true) continue;
      dropped.push({
        id: row.id ?? row.name,
        module: row.name,
        stage: 'module',
        message: withRemovedModuleNote(row.name, error.message),
        ...(error instanceof RowManifestError && error.fatal && { fatal: true as const }),
      });
    }
  }
  // 身分照載入器同一支算（補號、重複 id），訊息裡的 id 才跟組裝時對得上。
  const resolutions = resolveEntriesPerEntry(loaded.map(({ entry }) => entry));
  // 樹上的函式插件（橋接列）：先把 id 補完、位置記下，才知道要推什麼給樹。
  const bridged: TreeRowInput[] = [];
  loaded.forEach(({ row, entry }, index) => {
    const resolution = resolutions[index];
    const position = loadedAt[index];
    if (resolution === undefined) return;
    if (position !== undefined) ids[position] = resolution.origin.id;
    if (!isBridgeEntry(entry)) return;
    // 樹上的設定會過 Loader 的 `interpolate`，`__jsExpr` 在那裡是 `eval`：進樹之前整份拒絕，寫入前驗證也走這一條。
    const jsExpr = findJsExpr(entry.config, `${resolution.origin.id} 的 config`);
    if (jsExpr !== undefined) {
      throw new PluginConfigError(
        `${jsExpr} 帶了 \`__jsExpr\`：樹上的設定不接受表達式（Loader 會把它 eval 掉，` +
          '這裡刻意不接）。',
      );
    }
    bridged.push({
      id: resolution.origin.id,
      module: row.name,
      // 設定驗不過的列相容層標成停用，樹上也不該去掛它。
      disabled: resolution.disabled || resolution.configError !== undefined,
      ...(resolution.configError !== undefined && { configRejected: true as const }),
      config: entry.config,
      provides: bridgeOf(entry.plugin)?.provides ?? [],
      ...contractFields(entry),
    });
  });
  // 這一份清單掛不掛落盤：樹在推給 Include 之前據它掛上或拿掉 `session-durability`。判準同 `settings/startup.ts` 的
  // `startupEntryMounted`（名字對、沒停用），另加設定驗不過的也算沒掛（相容層會把它標成停用）。
  const durable = loaded.some(
    ({ entry }, index) =>
      entry.plugin.name === SESSION_PERSISTENCE_PLUGIN_NAME &&
      resolutions[index]?.disabled === false &&
      resolutions[index]?.configError === undefined,
  );
  const snapshot: TreeSnapshot | undefined =
    tree === undefined
      ? undefined
      : // 這時 `dropped` 裡只有模組載不進來的列。
        await tree.sync({ ...treeInputOf(source, ids, bridged), unloadable: dropped, durable });
  const toKernel = kernelRowsToSend(bridged, durable);
  const refused = new Map<string, RowVerdict>();
  // 組合模式的樹送進內核之前自己查過，結果在 `snapshot` 裡。
  if (tree?.composition !== true) {
    for (const [id, message] of toKernel.rejected) {
      refused.set(id, { kind: 'dropped', stage: 'apply', message });
    }
  }
  const unjudged =
    snapshot === undefined ? new Set<string>() : unjudgedRows(toKernel.sent, snapshot, durable);
  const sentIds = new Set(toKernel.sent.map(({ row }) => row.id));
  const ignoredConfig: IgnoredConfig[] = [];
  const closingInComposition: StartupDrop[] = [];
  const rows = new Map<PluginEntry, ListRow>();
  const plugins = loaded.map(({ row, entry }, index): PluginEntry => {
    const resolution = resolutions[index];
    if (resolution === undefined) return entry;
    const { origin, configError } = resolution;
    const restrictsInKernel =
      sentIds.has(origin.id) && restrictsTools(bridgeOf(entry.plugin)?.manifest);
    const recordRow = (handed: PluginEntry): PluginEntry => {
      rows.set(handed, {
        id: origin.id,
        module: row.name,
        ...(restrictsInKernel && { restrictsInKernel: true as const }),
      });
      return handed;
    };
    recordRow(entry);
    if (resolution.disabled) return entry;
    if (configError !== undefined) {
      const off = recordRow({ ...entry, disabled: true });
      dropped.push({
        id: origin.id,
        module: row.name,
        stage: 'config',
        message: configError.message,
        entry: off,
      });
      return off;
    }
    if (entry.plugin.Config === undefined && entry.config !== undefined) {
      ignoredConfig.push({ id: origin.id, module: row.name });
    }
    if (!isBridgeEntry(entry)) return entry;
    // 橋接列：樹上起來了就折它登記的工具；沒起來就跟設定驗不過同一個待遇——標成停用、記進 `dropped`，
    // 哪一步掉的取樹上的（FAILED／缺席是 `apply`，缺服務與契約不相容是 `requires`）。
    if (snapshot === undefined) return recordRow(bindDetached(entry, origin.id));
    const restricting = restrictsTools(bridgeOf(entry.plugin)?.manifest);
    const refusal = refused.get(origin.id);
    const onTree = snapshot.verdict(origin.id);
    // Cordis 樹不看這道檢查，起得來就照起；沒起來而且擋得住工具的，訊息要指名寫錯的欄位。
    const verdict =
      refusal !== undefined &&
      (checkKernelRows === true || (onTree.kind === 'dropped' && restricting))
        ? refusal
        : onTree;
    if (verdict.kind === 'dropped') {
      // 擋得住或藏得掉工具的列沒掛好，對話就不開：樹上的列不論怎麼掉、哪一種模式，都只在這裡標。
      const off = recordRow({ ...entry, disabled: true });
      dropped.push({
        id: origin.id,
        module: row.name,
        stage: verdict.stage,
        message: verdict.message,
        ...(restricting && { fatal: true as const }),
        ...(sentIds.has(origin.id) && {
          inComposition:
            unjudged.has(origin.id) && !(restricting && deferred(verdict))
              ? ('unjudged' as const)
              : ('closes' as const),
        }),
        entry: off,
      });
      return off;
    }
    if (verdict.kind === 'off') {
      // 樹上這一列自我停用過、宣告沒變：不是掉了，是它自己停的，行程裡一直停著。標成停用，不進 `dropped`，
      // 所以不會在紀錄裡多一筆 `failed`、也不會讓必掛名單把它當成掛不上。
      return recordRow({ ...entry, disabled: true });
    }
    // 這裡起得來、葉子那邊登記會失敗的列：會攔工具的話，那邊的對話開不起來。
    if (verdict.deferredFailure !== undefined && restrictsInKernel) {
      closingInComposition.push({
        id: origin.id,
        module: row.name,
        stage: 'apply',
        message: verdict.deferredFailure,
        inComposition: 'closes',
      });
    }
    const bound = bindToTree(entry, origin.id, verdict);
    rows.set(bound, {
      id: origin.id,
      module: row.name,
      ...(verdict.fatal && { fatal: verdict.fatal }),
      ...(restrictsInKernel && { restrictsInKernel: true as const }),
    });
    return bound;
  });
  return {
    plugins,
    dropped,
    ...(closingInComposition.length > 0 && { closingInComposition }),
    ignoredConfig,
    rows,
    entries,
    ...(tree?.composition === true && {
      mcpDeclarationDigests: composed.entries.map(mcpDeclarationDigest),
    }),
    ids,
    layers: report,
    acceptedSeq,
  };
}

/**
 * 這一份清單推給樹的是什麼。
 *
 * - **serve 專屬層裡走橋接的列當 `insert` 推**：Include 只讀出貨的 `cordis.yml`，不推的話那一列上不了樹。
 * - **只推走橋接的那幾列的 patch**：指到其他列的 patch 對樹沒有意義，也不該讓它們的內容（例如一顆舊插件的 `config`）
 *   過樹的 `__jsExpr` 掃描。目標 id 取自出貨列（含 serve 專屬層）與 `insert` 進來的橋接列。
 * - **插進來的列補上相容層解析後的 id**：Include 對沒有 id 的 `insert` 會補隨機 id，樹上那一列對不回相容層的列。
 *   `applyEntryPatches` 把 `insert` 的列接在尾巴、照 patch 順序，所以第 k 個插進來的列就是 `entries[出貨列數 + k]`。
 * - **出貨列沒寫 `config` 的補 `{}`**：Loader 對沒有 `config` 的列交 `undefined`，`strictObject` 收不下；相容層對沒寫的
 *   視同 `{}`（`resolveEntries`），樹這一側也要一致。
 * - **相容層標成停用的列，結尾補一條 `disabled: true`**：設定驗不過的列不該在樹上掛著。
 */
function treeInputOf(
  source: ComposeSource,
  ids: readonly string[],
  bridged: readonly TreeRowInput[],
): TreeInput {
  const modules = new Set(bridged.map((row) => row.module));
  const treeIds = new Set<string>();
  const patches: Record<string, unknown>[] = [];
  const layered: Record<string, unknown>[] = [];
  source.rows.forEach((row, index) => {
    const id = row['id'];
    const name = row['name'];
    if (typeof id !== 'string' || typeof name !== 'string' || !modules.has(name)) return;
    treeIds.add(id);
    if (source.rowOrigins[index] !== source.shipped) {
      layered.push({ ...structuredClone(row), id, config: row['config'] ?? {} });
      return;
    }
    if (row['config'] === undefined) patches.push({ id, config: {} });
  });
  // 排在使用者的 patch 之前：指到這些列的停用與改設定才落得到。
  if (layered.length > 0) patches.push({ insert: layered });
  let inserted = 0;
  for (const patch of source.patches) {
    if (patch.insert !== undefined) {
      const kept: Record<string, unknown>[] = [];
      for (const row of patch.insert) {
        const position = source.rows.length + inserted;
        inserted += 1;
        const name = row['name'];
        const id = ids[position];
        if (typeof name !== 'string' || !modules.has(name) || id === undefined) continue;
        treeIds.add(id);
        kept.push({ ...structuredClone(row), id, config: row['config'] ?? {} });
      }
      if (kept.length > 0) patches.push({ insert: kept });
      continue;
    }
    if (patch.id !== undefined && treeIds.has(patch.id)) patches.push(structuredClone(patch));
  }
  for (const row of bridged) {
    if (!treeIds.has(row.id)) continue;
    if (row.disabled) patches.push({ id: row.id, disabled: true });
    // 模型供應端的服務每列一個 isolate：好幾列提供同名的 `model.provider`，宿主照列 id 讀（`plugin-host.ts` 的 `MODEL_ROW_SERVICES`）。
    const isolated = MODEL_ROW_SERVICES.filter(({ name }) => row.provides.includes(name));
    if (isolated.length > 0) {
      patches.push({
        id: row.id,
        isolate: Object.fromEntries(isolated.map(({ name }) => [name, true])),
      });
    }
  }
  return { shipped: source.shipped, patches, rows: bridged };
}

function contractFields(
  entry: PluginEntry,
): Pick<TreeRowInput, 'contract' | 'manifest' | 'leafModule'> {
  const meta = bridgeOf(entry.plugin);
  if (meta === undefined) return {};
  if (contractOf(meta.manifest) !== 'v2') return {};
  return { contract: 'v2', manifest: meta.manifest, leafModule: meta.module };
}

/**
 * 產品路徑上那一次組裝：出貨預設 ＋ harness home 那一層 ＋ `--patch`。
 *
 * **`cli.ts` 與 `serve-run.ts` 共用這一個**，理由同 `parseSandboxMode`：兩份各寫一次的下場是
 * 有一天只有一邊讀得到 home 那一層，而那種缺陷在畫面上看不出來——少疊一層只是「我的設定
 * 沒有生效」，不會有任何東西變紅。
 *
 * @param options - `env` 決定 harness home 落在哪（省略即 `process.env`）；`patches` 是
 *   `--patch` 給的那幾個檔，照命令列順序；`warn` 省略即 stderr。
 * @returns 同 {@link loadPluginConfig}：清單、掉了的列、寫了沒作用的 `config` 的列。
 * @throws {PluginConfigError} 任何一層讀不了、形狀不合、別人動得了。
 */
export async function loadDefaultPlugins(
  options: DefaultConfigOptions = {},
  load: LoadPluginConfigOptions = {},
): Promise<LoadedPluginConfig> {
  return loadPluginConfig(defaultSources(options), load);
}

/** {@link loadDefaultPlugins} 與 {@link renderLayeredConfigDump} 共用的那幾格。 */
export interface DefaultConfigOptions {
  /**
   * 這是 serve 入口：多疊一層 serve 專屬的出貨清單（{@link SERVE_SHIPPED_CONFIG_FILENAME}）。省略／`false` 是 CLI。
   * **啟動與 `--dump-config`／`--dump-config-schema`／`--dump-default-config` 傳同一個值**，否則 dump 印的不是啟動會掛的樹。
   */
  readonly serve?: boolean;
  /** 決定 harness home 落在哪，省略即 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv;
  /** `--patch` 給的那幾個檔，照命令列順序。 */
  readonly patches?: readonly string[];
  /** 跳過某條 patch 時往哪裡講，省略即 stderr。 */
  readonly warn?: PluginConfigWarn;
  /** 還沒寫進變更紀錄的內容（寫入前驗證用），見 {@link JournalSource.pending}。 */
  readonly pending?: readonly JournalBody[];
}

/**
 * 產品路徑上那幾層的來源。
 *
 * **`--dump-config` 與啟動共用這一個**，所以 dump 印的層與啟動疊的層是同一組。各自算一次
 * 的下場是有一天 dump 說「你的 home patch 沒生效」而它其實生效了——那比沒有 dump 更糟。
 *
 * @param options - env、`--patch`、警告出口。
 * @returns 三層的來源。
 */
export function defaultSources(options: DefaultConfigOptions): PluginConfigSources {
  const home = resolveHarnessHome(options.env ?? process.env);
  return {
    ...(options.serve === true && { shippedLayers: [serveShippedConfigPath()] }),
    journal: {
      path: join(home, PLUGIN_JOURNAL_FILE_NAME),
      ...(options.pending !== undefined && { pending: options.pending }),
    },
    ...(options.patches !== undefined && { overlays: options.patches }),
    ...(options.warn !== undefined && { warn: options.warn }),
  };
}

/**
 * 產品路徑上那三層疊完的條目，**還沒 import 任何模組**——`--dump-config-schema` 收集規格表的起點。
 * 疊的層與 {@link renderLayeredConfigDump}、啟動是同一組（共用 `defaultSources`）。
 *
 * @param options - 與 {@link loadDefaultPlugins} 同一組。
 * @returns 疊完並驗過形狀的條目清單。
 * @throws {PluginConfigError} 任何一層讀不了、形狀不合，或疊完之後有壞掉的列。
 */
export function composeDefaultEntries(options: DefaultConfigOptions = {}): ConfigEntry[] {
  return composeEntries(defaultSources(options));
}

/**
 * 磁碟上這一刻每一列 MCP 宣告的 {@link mcpDeclarationDigest}。只疊檔，不 import 模組。
 *
 * @throws {PluginConfigError} 同 {@link composeDefaultEntries}。
 */
export function mcpDigestsOnDisk(options: DefaultConfigOptions): ReadonlySet<string> {
  const entries = composeDefaultEntries({ ...options, warn: () => {} });
  return new Set(entries.flatMap((entry) => mcpDeclarationDigest(entry) ?? []));
}

/**
 * 產品路徑上那三層疊完的樣子，印成 YAML。
 *
 * @param options - 與 {@link loadDefaultPlugins} 同一組。
 * @returns 一份帶來源註解的 YAML 文件。
 * @throws {PluginConfigError} 任何一層讀不了、形狀不合，或疊完之後有壞掉的列。
 */
export function renderLayeredConfigDump(options: DefaultConfigOptions = {}): string {
  return renderConfigDump(defaultSources(options));
}

/**
 * 只印出貨那一層的設定——`--dump-default-config`。
 *
 * **真的不讀**home 覆寫檔與 `--patch`，不是讀了再丟。
 * 它就是設計來救「`--patch` 檔或變更紀錄壞掉」的：壞掉的檔（權限錯、YAML 寫壞）不會被解析，所以 {@link renderLayeredConfigDump}
 * 印不出來的時候，這一份還印得出來，拿來跟壞掉的那份對照。
 *
 * **刻意不經過 `defaultSources`**：那條路一定帶變更紀錄那一層，也要解析 home 路徑；這裡直接給一份空來源，
 * 讀的只有 `shippedConfigPath()`。我們沒有 profile 也沒有組合包。
 *
 * @param options - `serve`：serve 入口，出貨層多一個 serve 專屬檔（同 {@link DefaultConfigOptions.serve}）。
 * @returns 一份帶來源註解的 YAML 文件。
 * @throws {PluginConfigError} 出貨檔讀不了、形狀不合，或有壞掉的列。
 */
export function renderShippedConfigDump(options: { readonly serve?: boolean } = {}): string {
  return renderConfigDump(
    options.serve === true ? { shippedLayers: [serveShippedConfigPath()] } : {},
  );
}

export interface PrepareJournalOptions {
  /** 決定 harness home 落在哪，省略即 `process.env`。 */
  readonly env?: NodeJS.ProcessEnv;
  /** 做不成時往哪裡講，省略即 stderr。 */
  readonly warn?: PluginConfigWarn;
  /**
   * 紀錄檔不在的時候要不要建一個空的，省略即 `true`。
   *
   * serve 與寫入口要建（那是「第一次啟動」的界線，見 {@link prepareJournal}）；**一次性的 CLI 傳 `false`**：
   * 落盤關掉的那一次、預設根被拒絕的那一次，承諾的是「home 連目錄都不建」（`session-log-durability.test.ts`），建一個空紀錄檔就破了它。
   * 讀端本來就把「沒有紀錄檔」當成沒有這一層。
   */
  readonly createWhenAbsent?: boolean;
}

export type PrepareJournalResult =
  | { readonly status: 'present'; readonly path: string }
  | { readonly status: 'absent'; readonly path: string }
  | { readonly status: 'created'; readonly path: string }
  | { readonly status: 'unavailable'; readonly path: string; readonly reason: string };

/**
 * 啟動步驟：確保變更紀錄存在。
 *
 * **serve 與 CLI 啟動、寫入口寫之前都先呼叫它**；`--dump-config` 不呼叫（它只讀，紀錄檔不在就沒有這一層）。
 *
 * - 紀錄檔不在就建一個空的（`createWhenAbsent: false` 的一次性 CLI 除外，回 `absent`）。
 * - **整件事在 `plugin-journal.jsonl.lock` 裡做，拿到鎖後再查一次紀錄檔在不在**：serve 與 CLI 同時第一次啟動，只有一個
 *   建，另一個看到的是 `present`。
 *
 * 建不出紀錄檔（唯讀的 home、等不到鎖）不拋，回 `unavailable`，並用 `warn` 講原因；紀錄檔已經 rename 進位、只有目錄
 * fsync 失敗時同樣回 `unavailable`，但警告說的是「已建好、沒能確認落盤」：讀端每次讀時才看紀錄檔在不在，回傳值不影響讀哪一份。
 *
 * @param options - env、警告出口。
 * @returns 做了什麼。
 */
export async function prepareJournal(
  options: PrepareJournalOptions = {},
): Promise<PrepareJournalResult> {
  const home = resolveHarnessHome(options.env ?? process.env);
  const path = join(home, PLUGIN_JOURNAL_FILE_NAME);
  if (existsSync(path)) return { status: 'present', path };
  if (options.createWhenAbsent === false) return { status: 'absent', path };
  const warn = options.warn ?? warnToStderr;
  try {
    await mkdir(home, { recursive: true, mode: 0o700 });
    return await withFileLock(path, async (): Promise<PrepareJournalResult> => {
      if (existsSync(path)) return { status: 'present', path };
      await createJournalFile(path, []);
      return { status: 'created', path };
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (existsSync(path)) {
      warn(`變更紀錄 ${path} 已經建好，但沒能確認它落盤（${reason}）；這一次照紀錄讀。`);
    } else {
      warn(`建不出變更紀錄 ${path}（${reason}）。紀錄檔還不在，下一次啟動再試。`);
    }
    return { status: 'unavailable', path, reason };
  }
}

function isPluginShaped(value: unknown): value is PluginEntry['plugin'] {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { name?: unknown; apply?: unknown };
  return typeof candidate.name === 'string' && typeof candidate.apply === 'function';
}

function describeEntry(entry: ConfigEntry): string {
  return entry.id === undefined
    ? JSON.stringify(entry.name)
    : `${JSON.stringify(entry.id)}（${entry.name}）`;
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  return Array.isArray(value) ? '一個陣列' : typeof value;
}

function formatMode(mode: number): string {
  return `0${(mode & 0o7777).toString(8)}`;
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.join('.');
      return path === '' ? issue.message : `${path}：${issue.message}`;
    })
    .join('；');
}
