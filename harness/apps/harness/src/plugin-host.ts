import type { StructuredToolInterface } from '@langchain/core/tools';
import type { AgentLoopRegistry } from '@nexus/agent-loop/provider';
import type { CommandEntry, CommandRegistrations } from '@nexus/commands/provider';
import {
  checkpointSession,
  REPEAT_REMINDER_SERVICE,
  SESSION_TELEMETRY_SERVICE,
  SUMMARIZATION_SERVICE,
  TOOL_RESULT_PRUNE_SERVICE,
  WORKSPACE_CHANGES_SERVICE,
} from '@nexus/core';
import type { CommandDefinition, ProjectionUnit, SessionLog, SessionStore } from '@nexus/core';
import { feedbackToken } from '@nexus/feedback';
import { SANDBOX_MODE_SERVICE_RANGE, sandboxModeToken } from '@nexus/fs';
import { goalsToken } from '@nexus/goal';
import { MODEL_CATALOG_SERVICE, MODEL_PROVIDER_SERVICE } from '@nexus/model';
import { permissionPresetsToken } from '@nexus/permission-presets';
import type { ProjectionEntry, ProjectionRegistrations } from '@nexus/projections/provider';
import { defineToken, ManifestError } from '@nexus/sdk';
import type { Contract, Manifest, ServiceToken } from '@nexus/sdk';
import type { SessionRegistrations } from '@nexus/session/provider';
import type { SkillSourceEntry, SkillSourceRegistrations } from '@nexus/skills/provider';
import { systemPromptToken } from '@nexus/system-prompt';
import type { SystemPrompt } from '@nexus/system-prompt';
import { langChainToolOf } from '@nexus/tool-adapter';
import type { ToolRegisterOptions } from '@nexus/tools';
import type { ToolEntry, ToolGate, ToolGateEntry, ToolRegistrations } from '@nexus/tools/provider';
import semver from 'semver';

import {
  KERNEL_DURABLE_HOST_SERVICES,
  KERNEL_HOST_SERVICE_NAMES,
  kernelRowOf,
  unsendableField,
} from './kernel-tree.js';
import type {
  HostService,
  RowContributions,
  SubscriptionContribution,
} from './plugin-contributions.js';
import type { ThreadSessions } from './thread-sessions.js';

/** Include 那一列的 id。 */
export const INCLUDE_ROW_ID = 'include';

/** 樹上每一列 id 的前綴（上游 Include 的命名空間規則）。 */
const NAMESPACE = `${INCLUDE_ROW_ID}:`;

export const treeId = (id: string): string => `${NAMESPACE}${id}`;

/** {@link treeId} 的反向，給訊息用。 */
export const rowIdOf = (source: string): string => source.slice(NAMESPACE.length);

/**
 * 宿主從樹上讀的服務的契約範圍（#1456 Q2 (a)）：**插件提供、宿主消費**的那一類。
 *
 * 前面的接縫都是插件消費宿主的服務，範圍寫在插件的 `inject` 裡，由 Cordis 在消費者 fiber 注入時檢查
 * （`ContractService` 的 `[Service.check]`）。這一類反過來，宿主從 root 讀，**沒有 fiber，那道檢查不會發生**——所以宿主自己
 * 在取的那一處比：範圍寫在這裡，取定義套件契約版本的主版號。不合就判**提供者那一列**掉（`stage: 'requires'`），
 * 訊息的消費者寫「宿主」，指名提供者與兩個版本。
 */
export const FEEDBACK_SERVICE_RANGE = '^2.0.0';

/**
 * `goals` 服務的契約範圍（#1486 Q3 (a)）：跟 {@link FEEDBACK_SERVICE_RANGE} 同一類——插件提供、宿主消費，折進這條 thread 的
 * `registry.services`。**它不是 #1477 條件 2 那一類**（活的 `systemPrompt` 不准折進去，因為它的段會跨 thread 越疊越多）：`goals` 的狀態是
 * 逐份 root 日誌（`WeakMap<SessionLog, GoalService>`），折進每條 thread 的是同一份服務、問的是各自的日誌；相容層的插件拿得到它，
 * 拿任何日誌去問都只是建出（或取到）那份日誌自己的一份，不會互相疊加。契約寫明只收 root 日誌。
 * `^1.1.0`：宿主從 `1.1.0` 起訂 `onActivationChanged`（續行授權送上下行，#1575 N0376）。
 */
export const GOALS_SERVICE_RANGE = '^1.1.0';

/**
 * `permissionPresets` 服務的契約範圍（#1491 Q3 (a)）：跟 {@link FEEDBACK_SERVICE_RANGE} 同一類——插件提供、宿主消費，折進這條 thread 的
 * `registry.services`。宿主組一條 thread 時叫它的 `start`（純函式：不碰日誌也不碰控制器）拿起始值與這條 thread 的目錄。
 */
export const PERMISSION_PRESETS_SERVICE_RANGE = '^1.2.0';

export const SESSION_TELEMETRY_SERVICE_RANGE = '^1.0.0';

const sessionTelemetryToken: ServiceToken<unknown> = defineToken<unknown>(
  SESSION_TELEMETRY_SERVICE,
  '1.0.0',
);

const WORKSPACE_CHANGES_SERVICE_RANGE = '^1.0.0';

/**
 * 三顆設定插件（`@nexus/plugin-repeat-reminder`、`-tool-result-pruner`、`-summarization`）提供、`foldRegistry` 讀的正規化設定。
 * 服務名是 `@nexus/core` 的 `*_SERVICE` 常數（fold 讀的同一個字串），範圍同其他宿主取的服務。
 */
const CORE_SETTINGS_SERVICE_RANGE = '^1.0.0';

const coreSettingsTokens: readonly ServiceToken<unknown>[] = [
  REPEAT_REMINDER_SERVICE,
  TOOL_RESULT_PRUNE_SERVICE,
  SUMMARIZATION_SERVICE,
].map((name) => defineToken<unknown>(name, '1.0.0'));

const workspaceChangesToken: ServiceToken<unknown> = defineToken<unknown>(
  WORKSPACE_CHANGES_SERVICE,
  '1.0.0',
);

/** 宿主取的每一個服務：token 與範圍。加一個「插件提供、宿主消費」的服務就在這裡多一格。 */
export const HOST_SERVICES: readonly {
  readonly token: ServiceToken<unknown>;
  readonly range: string;
}[] = [
  { token: feedbackToken as ServiceToken<unknown>, range: FEEDBACK_SERVICE_RANGE },
  { token: goalsToken as ServiceToken<unknown>, range: GOALS_SERVICE_RANGE },
  {
    token: permissionPresetsToken as ServiceToken<unknown>,
    range: PERMISSION_PRESETS_SERVICE_RANGE,
  },
  { token: sessionTelemetryToken, range: SESSION_TELEMETRY_SERVICE_RANGE },
  { token: sandboxModeToken as ServiceToken<unknown>, range: SANDBOX_MODE_SERVICE_RANGE },
  { token: workspaceChangesToken, range: WORKSPACE_CHANGES_SERVICE_RANGE },
  ...coreSettingsTokens.map((token) => ({ token, range: CORE_SETTINGS_SERVICE_RANGE })),
];

/**
 * `systemPrompt` 服務的契約範圍（#1477）。它**不在 {@link HOST_SERVICES} 裡**：那一類的值是活的 proxy、整個折進這條 thread 的
 * `registry.services`（`registerFolded` 自動 `provide`）；`systemPrompt` 不准這樣——相容層的插件拿到行程級的活服務就能呼叫 `section()`，
 * 段會跨 thread 越疊越多。宿主改在樹的臨界區（{@link FunctionPluginHost.run}）裡 `assemble()` 一次，只留**資料**（快照）。
 */
export const SYSTEM_PROMPT_SERVICE_RANGE = '^1.0.0';

/**
 * 模型供應端那幾列提供的兩個服務（`model.provider@1`、`model.catalog@1`）與宿主要的範圍。
 *
 * **不從根讀，逐列讀**：出貨清單上 `live-model`、`cli-script` 兩列都提供 `model.provider`，測試還會 `insert` 第三列；
 * 同名服務在同一棵樹上只能有一個提供者（Cordis 拋 `has been registered`，內核拒後來的那一列），所以 single 的樹給這幾列各開一個
 * isolate（`plugin-config.ts` 的 `treeInputOf`），宿主照列 id 讀（{@link HostServiceSource.readRow}）。選哪一列由 `agent-default-model` 的
 * `provider` 決定（`model-provider.ts`）。
 */
export const MODEL_ROW_SERVICES: readonly { readonly name: string; readonly range: string }[] = [
  { name: MODEL_PROVIDER_SERVICE.name, range: '^1.0.0' },
  { name: MODEL_CATALOG_SERVICE.name, range: '^1.0.0' },
];

/** 這一列是不是模型供應端：manifest 宣告提供 {@link MODEL_ROW_SERVICES} 之一。 */
export function isModelRow(row: Pick<TreeRowInput, 'provides'>): boolean {
  return MODEL_ROW_SERVICES.some(({ name }) => row.provides.includes(name));
}

/** 一列模型供應端在組 thread 的臨界區裡取到的服務：只有 manifest 宣告提供的那幾格。值是行程內的物件。 */
export interface ModelRowServices {
  readonly provider?: object;
  readonly catalog?: object;
}

export interface AdoptedService {
  readonly source: string;
  readonly name: string;
  readonly version: string;
  readonly value: object;
}

/** 契約版本不在宿主要的範圍裡時的訊息；沒有問題回 `undefined`。 */
export function hostRangeProblem(
  token: ServiceToken<unknown>,
  range: string,
  provider: string,
  version: string,
): string | undefined {
  if (semver.satisfies(version, range)) return undefined;
  return `宿主要的服務 ${token.name} 是 ${range}，${provider} 提供的是 ${version}`;
}

/** 一顆函式插件模組：有 `manifest` 具名匯出。 */
export interface FunctionPluginModule {
  readonly name?: unknown;
  readonly manifest: unknown;
  readonly [key: string]: unknown;
}

/**
 * 這個模組是不是樹上的函式插件。
 *
 * **這是唯一的判別式**：`resolveEntryModule` 用它決定一列走橋接還是走 `NexusPlugin`，Include 的允許名單
 * （`only`）是從走橋接的那幾列算出來的，所以兩邊不會漂移。判別看的是「有沒有 `manifest` 具名匯出」，不看 default：
 * 函式插件不能有 default（一致性套件的 `export-form` 格），所以有 `manifest` 又有 default 的模組是寫壞的函式插件，
 * 該報的是 manifest／匯出形式的錯，不是把它當 `NexusPlugin` 悄悄掛上。
 *
 * @param namespace - `import()` 回來的模組命名空間。
 */
export function isFunctionPluginModule(namespace: unknown): namespace is FunctionPluginModule {
  if (typeof namespace !== 'object' || namespace === null) return false;
  return (namespace as { manifest?: unknown }).manifest !== undefined;
}

/** 一列要上樹的：相容層解析後的 id、模組名、最終宣告。 */
export interface TreeRowInput {
  /** 相容層解析後的列 id（補過號）。樹上那一列是 `include:<id>`。 */
  readonly id: string;
  /** 模組 specifier，即那一列的 `name`；Include 的允許名單比它。 */
  readonly module: string;
  /** 相容層疊完之後這一列是停用的（含設定驗不過被標成停用）。 */
  readonly disabled: boolean;
  /** {@link disabled} 只因為設定驗不過：清單沒有停用它，開著的對話留著它的事件監聽。 */
  readonly configRejected?: true;
  /** 相容層疊完之後這一列的 `config`（原始的，沒驗過）。 */
  readonly config: unknown;
  /**
   * 這一列的 manifest 宣告提供的服務名（`provides[].token`）。宿主據此知道「這一列**應該**提供 `systemPrompt`」：它 `active` 卻取不到
   * 服務，是這一列掉了（#1477 PM 更正 3），不是「沒有服務所以不掛」。
   */
  readonly provides: readonly string[];
  readonly contract?: Contract;
  /** `v2` 的列要給內核的 manifest（依賴從它的 `consumes` 來）。`contract` 是 `v2` 時要有。 */
  readonly manifest?: Manifest;
  /** `v2` 的列的模組命名空間（`import()` 回來的那一份，相容層載入時已經驗過）：葉子照清單從這裡取入口，不另外 `import()`。 */
  readonly leafModule?: unknown;
}

/** 交給樹的一份輸入。 */
export interface TreeInput {
  /** 出貨 `cordis.yml` 的絕對路徑；Include 讀它。 */
  readonly shipped: string;
  /** 推給 Include 的 patch，已過濾、已補 id、已補 `config: {}`。 */
  readonly patches: readonly Record<string, unknown>[];
  /** 這一份清單上走橋接的每一列。 */
  readonly rows: readonly TreeRowInput[];
  /** 清單上啟用、但模組這一次載不進來的列。它們不上樹，只用來分辨不是被拿掉：開著的對話留著它們的事件監聽。 */
  readonly unloadable?: readonly Pick<TreeRowInput, 'id' | 'module'>[];
  /**
   * 這一份清單掛著落盤（`session-persistence` 那一列啟用著；#1606）。**Cordis 樹在推給 Include 之前**據它掛上或拿掉
   * `session-durability` 那一列：feedback 這種要它的列在同一次收斂裡就判定好，不會先判成等不到服務。葉子的樹據它決定
   * 提交給內核時帶不帶 `sessionDurability`。省略即沒掛。
   */
  readonly durable?: boolean;
}

/** 內核給宿主服務的 fiber 取的名字的前綴（`composition/kernel_host.rs` 的 `host:<服務>`）。 */
const HOST_FIBER_PREFIX = 'host:';

/** 組合模式下這一列由內核掛：`v2` 而且不是模型供應端。 */
export function isKernelRow(row: TreeRowInput): boolean {
  return row.contract === 'v2' && !isModelRow(row);
}

/**
 * 一列 `v2` 送不送得進內核。內核讀不懂任何一列就退回整份，所以它會拒收、而 `validateManifest` 看不出來的都要在這裡擋下；
 * 試掛（`plugin-trial.ts`）跑同一支。
 *
 * `host:` 開頭的名字留給宿主服務的 fiber：列 id 跟它撞名時，葉子取宿主服務的授權（`take_service`）分不出是哪一個。
 * `provider: 'host'` 的服務名要是宿主有的（{@link KERNEL_HOST_SERVICE_NAMES}），`provides` 不能是宿主這次提供的。
 * 整列（設定在內）要送得過橋（{@link unsendableField}）。
 *
 * @param durable - 這份清單掛著落盤：那時宿主才提供 {@link KERNEL_DURABLE_HOST_SERVICES}，沒掛時插件可以提供它。
 */
export function checkKernelRow(
  row: TreeRowInput,
  durable: boolean,
): { readonly manifest: Manifest } | { readonly rejected: string } {
  if (row.manifest === undefined) return { rejected: `${row.id} 是 v2 的列卻沒有帶 manifest` };
  if (row.id.startsWith(HOST_FIBER_PREFIX)) {
    return {
      rejected: `v2 的列 id 不能以 ${HOST_FIBER_PREFIX} 開頭（內核用它命名宿主服務），這一列的 id 是 ${row.id}`,
    };
  }
  const invalid = row.manifest.consumes.flatMap(({ token, provider }, index) =>
    provider === 'host' && !KERNEL_HOST_SERVICE_NAMES.has(token)
      ? [
          {
            field: `consumes.${String(index)}.token`,
            reason: `宣告了 provider: 'host'，宿主卻沒有服務 ${token}`,
          },
        ]
      : [],
  );
  for (const [index, { token }] of row.manifest.provides.entries()) {
    const absent = !durable && KERNEL_DURABLE_HOST_SERVICES.some(({ name }) => name === token);
    if (KERNEL_HOST_SERVICE_NAMES.has(token) && !absent) {
      invalid.push({
        field: `provides.${String(index)}.token`,
        reason: `${token} 是宿主提供的服務，插件不能提供`,
      });
    }
  }
  if (invalid.length > 0) {
    return { rejected: new ManifestError(row.id, row.manifest.id, [], invalid).message };
  }
  const unsendable = unsendableField(kernelRowOf(row.manifest, row.config, row.id));
  if (unsendable !== undefined) {
    return { rejected: `列 ${row.id} 送不進內核：${unsendable.field}：${unsendable.reason}` };
  }
  return { manifest: row.manifest };
}

/**
 * 這幾列裡送得進內核的是哪些。內核的提交是整份原子的，所以送進去的任何一列掛不上，整份退回。
 * 開對話（`leaf-tree.ts`）與啟動警告（`plugin-config.ts`）同用這一支。
 *
 * 同一個插件的後一列在這裡就判掉，讓多掛一列不會連累整份；不同插件撞名是清單寫錯，交給內核整份退回並指名。
 */
export function kernelRowsToSend(
  rows: readonly TreeRowInput[],
  durable: boolean,
): {
  readonly sent: readonly { readonly row: TreeRowInput; readonly manifest: Manifest }[];
  readonly rejected: ReadonlyMap<string, string>;
} {
  const sent: { row: TreeRowInput; manifest: Manifest }[] = [];
  const rejected = new Map<string, string>();
  const providers = new Map<string, { readonly rowId: string; readonly plugin: string }>();
  for (const row of rows) {
    if (row.disabled || !isKernelRow(row)) continue;
    const checked = checkKernelRow(row, durable);
    if ('rejected' in checked) {
      rejected.set(row.id, checked.rejected);
      continue;
    }
    const taken = checked.manifest.provides
      .map(({ token }) => ({ token, owner: providers.get(token) }))
      .find(({ owner }) => owner?.plugin === checked.manifest.id);
    if (taken !== undefined) {
      rejected.set(
        row.id,
        `${row.id}：服務 ${taken.token} 已經由 ${taken.owner?.rowId ?? ''} 提供`,
      );
      continue;
    }
    for (const { token } of checked.manifest.provides) {
      if (!providers.has(token))
        providers.set(token, { rowId: row.id, plugin: checked.manifest.id });
    }
    sent.push({ row, manifest: checked.manifest });
  }
  return { sent, rejected };
}

/** 組合模式下模型供應端列的列 id 要等於插件 id：換腳本一律覆寫 `cli-script`，不另插一列（#3833）。 */
export function checkModelRow(
  row: TreeRowInput,
): { readonly manifest: Manifest } | { readonly rejected: string } {
  if (row.manifest === undefined) return { rejected: `${row.id} 是 v2 的列卻沒有帶 manifest` };
  if (row.manifest.id !== row.id) {
    return {
      rejected: `v2 的列 id 要等於插件 id（${row.manifest.id}），這一列的 id 是 ${row.id}`,
    };
  }
  return { manifest: row.manifest };
}

/** 一列在樹上的結果。 */
export type RowVerdict =
  | ({
      readonly kind: 'active';
      /** 模型供應端那幾列提供的服務（{@link MODEL_ROW_SERVICES}）；別的列沒有這一格。不折進 thread，由組裝根建模型時讀。 */
      readonly modelServices?: ModelRowServices;
      /** 這一列擋得住或藏得掉工具呼叫：組 thread 時掉了也不開對話。 */
      readonly fatal?: true;
      /** 插件接住了一筆葉子會延後的登記錯誤（`v2-adapter.ts` 的 `ApplyObservation`）。 */
      readonly deferredFailure?: string;
    } & RowContributions)
  | { readonly kind: 'off' }
  | {
      readonly kind: 'dropped';
      /** 對到 `startup-audit.ts` 的 stage：FAILED／缺席是 `apply`，PENDING（缺服務、契約不相容）是 `requires`。 */
      readonly stage: 'apply' | 'requires';
      readonly message: string;
      /** 掉在等服務時缺的服務名。 */
      readonly missing?: readonly string[];
      /** `apply` 期間有一筆組合模式葉子會延後的登記拋過（`v2-adapter.ts` 的 `ApplyObservation`）。 */
      readonly deferredRegistration?: true;
      /** `apply` 時拿不到的選配服務。 */
      readonly absent?: readonly string[];
    };

/** 一次同步之後每一列的結果。 */
export interface TreeSnapshot {
  verdict(id: string): RowVerdict;
}

/** 推不上樹：Include 起不來，或清單裡有樹不收的東西。整份的錯，不是某一列的。 */
export class PluginTreeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PluginTreeError';
  }
}

/**
 * 樹上帶 `__jsExpr` 的物件會被 Loader 的 `interpolate` 當 JavaScript `eval` 掉（`harness/vendor/loader/src/config/utils.ts`），
 * 而設定來自變更紀錄與 `--patch`：寫入口的使用者、部署端都不該有「經設定檔執行任意程式」的路。
 *
 * 三個地方各擋一次：相容層讀清單時掃走橋接那幾列的最終 `config`（寫入前驗證走同一條，所以寫入口當場擋下、
 * 不會把會讓之後每次啟動都失敗的東西寫進紀錄）；推上樹之前再把整份 patch 掃一遍，是「演算法對不上」時的後盾；
 * 第三道在 vendor 的 Include：它讀完出貨檔、疊完 patch、交給 Loader 之前，掃那份真正會被 eval 的樹（`harness/vendor/README.md`
 * 本地修改第 11 條，#1461）。rc.11 起 Loader 連 `disabled` 都會 eval，而出貨檔那一列不經 patch，前兩道看不到它。
 *
 * @param value - 要掃的東西（設定或 patch）。
 * @param where - 訊息裡怎麼稱呼它的位置。
 * @returns 第一個帶 `__jsExpr` 的位置；沒有就是 `undefined`。
 */
export function findJsExpr(value: unknown, where: string): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findJsExpr(item, `${where}[${String(index)}]`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === '__jsExpr') return where;
    const found = findJsExpr(item, `${where}.${key}`);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function assertNoJsExpr(value: unknown, where: string): void {
  const found = findJsExpr(value, where);
  if (found === undefined) return;
  throw new PluginTreeError(
    `${found} 帶了 \`__jsExpr\`：樹上的設定不接受表達式（Loader 會把它 eval 掉）。拒絕這一份清單。`,
  );
}

/** 一列插件自己停用了自己（#1424）：Loader 在自我停用那一格的呼叫點發的，經 {@link FunctionPluginHost.onSelfDisable} 交給宿主。 */
export interface SelfDisableEvent {
  /** 相容層解析後的列 id（不帶樹上的 `include:` 前綴）。 */
  readonly id: string;
  /** 模組 specifier，即那一列的 `name`。 */
  readonly module: string;
}

/** 一列的一個選配依賴因為接上會繞成一圈，內核沒有接（只有組合模式有）。 */
export interface KernelCutEvent {
  /** 沒接上的那一列的 id 與模組 specifier。 */
  readonly id: string;
  readonly module: string;
  readonly service: string;
  /** 圈上的列 id，從 `id` 起沿著「依賴誰」的方向排；最後一列依賴 `id`。 */
  readonly cycle: readonly string[];
}

export function describeKernelCut({
  id,
  service,
  cycle,
}: Pick<KernelCutEvent, 'id' | 'service' | 'cycle'>): string {
  const line =
    `${id} 的選配依賴 ${service} 沒接上：${[...cycle, id].join(' → ')} 的依賴繞成一圈，總要有一條不接。` +
    `${id} 照常掛著，只是用不到 ${service}。圈上還有別的選配依賴時，調列的先後可以換一條不接`;
  // 名字來自插件的宣告或對話行程的回報，不讓它在日誌裡多出一行。
  return line.replace(/\p{C}/gu, '\uFFFD');
}

export interface FunctionPluginHost {
  readonly composition: boolean;
  readonly awaitingKernel: boolean;
  readonly threadSessions: ThreadSessions;
  onSelfDisable?: (event: SelfDisableEvent) => void;
  /** 同一條在這個行程裡只叫一次。 */
  onKernelCut?: (event: KernelCutEvent) => void;
  onKernelMemorySource?: (path: string) => void;
  bindDurableStore(store: Pick<SessionStore, 'open'>): void;
  /** 跑一段臨界區：同一棵樹上一次只跑一段。 */
  run<T>(work: () => Promise<T>): Promise<T>;
  /** 把清單推給樹、取每一列的結果。**呼叫端要在 {@link run} 裡。** */
  sync(input: TreeInput): Promise<TreeSnapshot>;
  dispose(): Promise<void>;
}

/**
 * 落盤確認的做法：依 root 會話 id **精確**找回那條 thread 的註冊表（{@link ThreadSessions.sessionsForThread}），核對交進來的
 * 就是它的 root，再交給 core 的 `checkpointSession`（排空、讀回、比對）。
 *
 * 我們的註冊表每條 thread 一份，所以多一步「從日誌找回註冊表」，用的是 `session-lookup` 那一列同一張登記表。
 */
export async function checkpointThread(
  threads: ThreadSessions,
  store: Pick<SessionStore, 'open'> | undefined,
  log: SessionLog,
): Promise<void> {
  const sessions = threads.sessionsForThread(log.sessionId);
  if (sessions?.root !== log) {
    throw new Error(`會話 "${log.sessionId}" 不是這個行程裡一條活著的 thread 的 root，不是耐久的`);
  }
  if (store === undefined) {
    throw new Error(`會話 "${log.sessionId}" 沒有落盤的 store，不是耐久的`);
  }
  await checkpointSession(sessions, store, log);
}

export interface HostRegistries {
  readonly tools: ToolRegistrations;
  readonly projections: ProjectionRegistrations;
  readonly skillSources: SkillSourceRegistrations;
  readonly commands: CommandRegistrations;
  readonly preSteps: AgentLoopRegistry;
  readonly sessionLookup: SessionRegistrations;
}

export interface HostServiceSource {
  read(
    token: ServiceToken<unknown>,
  ): { value: unknown; provider: string; version: string } | undefined;
  readonly adopted: readonly AdoptedService[];
  /**
   * 讀某一列自己提供的服務（{@link MODEL_ROW_SERVICES} 用）：同名服務可能有好幾列各提供一份，從根讀分不出是誰的。
   * 沒有這一格的來源（測試搭的）就當讀不到。
   */
  readRow?(
    rowId: string,
    token: ServiceToken<unknown>,
  ): { value: unknown; provider: string; version: string } | undefined;
  /** 內核還沒接上的列：它們宣告提供的服務取不到不算錯，留給接上之後的組裝判。 */
  readonly rowsAwaitingKernel?: ReadonlySet<string>;
}

function gateOf(entry: ToolGateEntry): ToolGate {
  return entry.ruleSet === undefined ? { listener: entry.listener } : { ruleSet: entry.ruleSet };
}

export function activeVerdict(
  id: string,
  registries: HostRegistries,
  subscriptions: readonly SubscriptionContribution[],
  memorySources: readonly string[],
): RowVerdict {
  const { tools, preSteps, sessionLookup } = registries;
  const owned = tools.entries().filter((item) => item.source === id);
  return {
    kind: 'active',
    tools: owned.map((item) => langChainToolOf(item.tool)),
    toolOptions: toolOptionsOf(owned),
    gates: tools
      .gates()
      .filter((item) => item.source === id)
      .map(gateOf),
    resultListeners: tools
      .resultListeners()
      .filter((item) => item.source === id)
      .map((item) => item.listener),
    subscriptions,
    preSteps: preSteps
      .preSteps()
      .filter((item) => item.source === id)
      .map(({ name, listener }) => ({ name, listener })),
    participants: sessionLookup
      .participants()
      .filter((item) => item.source === id)
      .map((item) => item.participant),
    projections: [],
    skillSources: [],
    memorySources,
    commands: [],
    services: [],
    systemPrompt: undefined,
    threadSources: tools
      .threadSources()
      .filter((item) => item.source === id)
      .map(({ threadSource, services }) => ({ threadSource, services })),
  };
}

export async function snapshotOfVerdicts(
  rows: readonly TreeRowInput[],
  verdicts: Map<string, RowVerdict>,
  registries: HostRegistries,
  source: HostServiceSource,
): Promise<TreeSnapshot> {
  // 宿主取的服務先分：契約版本不合的那一列在這裡判掉，後面三個 `assign*` 只看 `active` 的列，掉了的不會被當成登記者。
  assignServices(source, rows, verdicts);
  await assignSystemPrompt(source, rows, verdicts);
  assignModelServices(source, rows, verdicts);
  assignProjections(rows, verdicts, registries.projections.entries());
  assignSkillSources(rows, verdicts, registries.skillSources.entries());
  assignCommands(rows, verdicts, registries.commands.entries());
  return {
    verdict: (id) =>
      verdicts.get(id) ?? {
        kind: 'dropped',
        stage: 'apply',
        message: `樹上沒有 ${id} 這一列的結果（它不在這一次推給樹的清單裡）`,
      },
  };
}

/**
 * 把共用的投影單元分給列（#1421）：每個 key 只給**這一份清單上起來了的**第一個登記者。
 *
 * 提供者那一層引用計數共用：同 key 同 `stateVersion` 的兩列都起來，登記處只有一份。這條 thread 的登記處每個 key 只收
 * 一份（重複拒絕照舊），所以折進去的人只能有一個——取「登記順序上第一個、在這份清單上是 `active` 的列」，而不是提供者
 * 記的第一個：登記者在提供者那裡還在、在清單上卻掉了（設定與樹上對不上）時，單元不能跟著它一起丟掉，要換下一個。
 */
function assignProjections(
  rows: readonly TreeRowInput[],
  verdicts: Map<string, RowVerdict>,
  entries: readonly ProjectionEntry[],
): void {
  const owned = new Map<string, ProjectionUnit[]>();
  const rowIdOf = new Map(rows.map((row) => [treeId(row.id), row.id]));
  for (const entry of entries) {
    // 登記順序上第一個、在這份清單上是 `active` 的登記者。
    const owner = entry.sources
      .map((source) => rowIdOf.get(source))
      .find((id) => id !== undefined && verdicts.get(id)?.kind === 'active');
    if (owner === undefined) continue;
    const units = owned.get(owner) ?? [];
    units.push(entry.unit);
    owned.set(owner, units);
  }
  for (const row of rows) {
    const verdict = verdicts.get(row.id);
    if (verdict?.kind !== 'active') continue;
    verdicts.set(row.id, { ...verdict, projections: owned.get(row.id) ?? [] });
  }
}

/**
 * 把技能來源路徑分給列（#1446）：登記者是哪一列就交給哪一列，**照登記順序**。
 *
 * 不共用，所以不像 {@link assignProjections} 要挑「第一個起來的」：提供者已經讓同一個目錄只有一個登記者。登記者不是
 * `active` 的列（掉了、停用）它的登記已經隨那一列撤掉，這裡再用 verdict 擋一次，是「提供者還沒撤、清單上已經判掉」
 * 的那一小段不外漏。
 */
function assignSkillSources(
  rows: readonly TreeRowInput[],
  verdicts: Map<string, RowVerdict>,
  entries: readonly SkillSourceEntry[],
): void {
  const owned = new Map<string, string[]>();
  const rowIdOf = new Map(rows.map((row) => [treeId(row.id), row.id]));
  for (const entry of entries) {
    const owner = rowIdOf.get(entry.source);
    if (owner === undefined || verdicts.get(owner)?.kind !== 'active') continue;
    const paths = owned.get(owner) ?? [];
    paths.push(entry.path);
    owned.set(owner, paths);
  }
  for (const row of rows) {
    const verdict = verdicts.get(row.id);
    if (verdict?.kind !== 'active') continue;
    verdicts.set(row.id, { ...verdict, skillSources: owned.get(row.id) ?? [] });
  }
}

/**
 * 把宿主取的服務分給列（#1456）：提供者（`.provider`）是哪一列就交給哪一列，**只交給 `active` 的那一列**。
 *
 * 讀的是 {@link HostServiceSource.read} 當下的值。歸屬對不到這一份清單上
 * 任何一列的（別的東西提供的同名服務）不認。契約版本不在宿主要的範圍裡（{@link FEEDBACK_SERVICE_RANGE}）就判提供者那一列
 * 掉在 `requires`——Cordis 的 `check` 只在消費者 fiber 注入時跑，宿主從 root 讀沒有那道檢查（#1456 Q2 (a)）。
 */
function assignServices(
  source: HostServiceSource,
  rows: readonly TreeRowInput[],
  verdicts: Map<string, RowVerdict>,
): void {
  const rowIdOf = new Map(rows.map((row) => [treeId(row.id), row.id]));
  const owned = new Map<string, HostService[]>();
  for (const { token, range } of HOST_SERVICES) {
    const found = source.read(token);
    if (found === undefined) continue;
    const owner = rowIdOf.get(found.provider);
    if (owner === undefined || verdicts.get(owner)?.kind !== 'active') continue;
    const problem = hostRangeProblem(token, range, found.provider, found.version);
    if (problem !== undefined) {
      verdicts.set(owner, { kind: 'dropped', stage: 'requires', message: problem });
      owned.delete(owner);
      continue;
    }
    const services = owned.get(owner) ?? [];
    services.push({ name: token.name, value: found.value });
    owned.set(owner, services);
  }
  const deliveredElsewhere = new Set([
    ...HOST_SERVICES.map(({ token }) => token.name),
    systemPromptToken.name,
    ...MODEL_ROW_SERVICES.map(({ name }) => name),
  ]);
  for (const { source: from, name, value } of source.adopted) {
    const owner = rowIdOf.get(from);
    if (deliveredElsewhere.has(name) || owner === undefined) continue;
    owned.set(owner, [...(owned.get(owner) ?? []), { name, value }]);
  }
  for (const row of rows) {
    const verdict = verdicts.get(row.id);
    if (verdict?.kind !== 'active') continue;
    verdicts.set(row.id, { ...verdict, services: owned.get(row.id) ?? [] });
  }
}

/**
 * 取 `systemPrompt` 服務的快照，交給提供它的那一列（#1477）。**在 `run` 的臨界區裡取**（{@link snapshotOfVerdicts} 本來就在臨界區裡）：臨界區只包
 * 「讀清單、sync、取快照」，不包組裝，如果等到 `registerFolded` 才問，中間可能已經被別條 thread 的重讀插隊，拿到的是新的 persona，甚至是空段。
 *
 * - 只看 manifest 宣告提供 `systemPrompt` 的、`active` 的列。
 * - **宣告了卻取不到**（讀不出字串型的 `provider`／`contractVersion`、歸屬不是這一列、`assemble()` 拋）：判成 `dropped`，寫明原因，
 *   讓必掛稽核接住——不然這一列 `active`、稽核也過，宿主卻看到「沒有服務」就不掛，一條沒有 persona 的 thread 靜靜組起來。
 * - 契約版本不在 {@link SYSTEM_PROMPT_SERVICE_RANGE} 裡：判在 `requires`（同 {@link assignServices} 的做法）。
 * - 取到的是 `assemble()` 回的資料（各段原文、變數名）；活的服務物件不往下傳。
 */
async function assignSystemPrompt(
  source: HostServiceSource,
  rows: readonly TreeRowInput[],
  verdicts: Map<string, RowVerdict>,
): Promise<void> {
  const found = source.read(systemPromptToken as ServiceToken<unknown>);
  for (const row of rows) {
    if (!row.provides.includes(systemPromptToken.name)) continue;
    const verdict = verdicts.get(row.id);
    if (verdict?.kind !== 'active' || source.rowsAwaitingKernel?.has(row.id) === true) continue;
    const id = treeId(row.id);
    if (found === undefined || found.provider !== id) {
      verdicts.set(row.id, {
        kind: 'dropped',
        stage: 'apply',
        message:
          `${id} 的 manifest 宣告提供 ${systemPromptToken.name}，樹上卻取不到它的服務` +
          (found === undefined
            ? '（讀不到，或讀到的不是契約服務）'
            : `（歸屬是 ${found.provider}）`),
      });
      continue;
    }
    const problem = hostRangeProblem(
      systemPromptToken as ServiceToken<unknown>,
      SYSTEM_PROMPT_SERVICE_RANGE,
      found.provider,
      found.version,
    );
    if (problem !== undefined) {
      verdicts.set(row.id, { kind: 'dropped', stage: 'requires', message: problem });
      continue;
    }
    try {
      const assembly = await (found.value as SystemPrompt).assemble();
      verdicts.set(row.id, { ...verdict, systemPrompt: assembly });
    } catch (error) {
      verdicts.set(row.id, {
        kind: 'dropped',
        stage: 'apply',
        message: `${id} 的 ${systemPromptToken.name} 服務取不了快照：${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
}

/**
 * 取模型供應端那幾列的服務，交給提供它的那一列。**在 `run` 的臨界區裡取**，理由同 {@link assignSystemPrompt}：組 thread 用的是讀清單那一刻的那一份。
 *
 * - 只看 manifest 宣告提供 {@link MODEL_ROW_SERVICES} 的、`active` 的列。模型列不送內核（`leaf-tree.ts` 的 `#modelRowVerdict`），不會有「等內核」的列。
 * - **宣告了卻取不到**（讀不到、歸屬不是這一列）：判成 `dropped`，寫明原因。不然這一列 `active`，選它的組裝卻拿不到模型。
 * - 契約版本不在宿主要的範圍裡：判在 `requires`。
 */
function assignModelServices(
  source: HostServiceSource,
  rows: readonly TreeRowInput[],
  verdicts: Map<string, RowVerdict>,
): void {
  for (const row of rows) {
    const wanted = MODEL_ROW_SERVICES.filter(({ name }) => row.provides.includes(name));
    if (wanted.length === 0) continue;
    const verdict = verdicts.get(row.id);
    if (verdict?.kind !== 'active') continue;
    const id = treeId(row.id);
    const found: Record<string, object> = {};
    let problem: { stage: 'apply' | 'requires'; message: string } | undefined;
    for (const { name, range } of wanted) {
      const token = defineToken<unknown>(name, '0.0.0');
      const read = source.readRow?.(row.id, token);
      if (
        read === undefined ||
        read.provider !== id ||
        typeof read.value !== 'object' ||
        read.value === null
      ) {
        problem = {
          stage: 'apply',
          message:
            `${id} 的 manifest 宣告提供 ${name}，樹上卻取不到它的服務` +
            (read === undefined
              ? '（讀不到，或讀到的不是契約服務）'
              : `（歸屬是 ${read.provider}）`),
        };
        break;
      }
      const mismatch = hostRangeProblem(token, range, read.provider, read.version);
      if (mismatch !== undefined) {
        problem = { stage: 'requires', message: mismatch };
        break;
      }
      found[name] = read.value;
    }
    if (problem !== undefined) {
      verdicts.set(row.id, { kind: 'dropped', ...problem });
      continue;
    }
    verdicts.set(row.id, {
      ...verdict,
      modelServices: {
        ...(found[MODEL_PROVIDER_SERVICE.name] !== undefined && {
          provider: found[MODEL_PROVIDER_SERVICE.name],
        }),
        ...(found[MODEL_CATALOG_SERVICE.name] !== undefined && {
          catalog: found[MODEL_CATALOG_SERVICE.name],
        }),
      },
    });
  }
}

/**
 * 把命令定義分給列（#1456）：登記者是哪一列就交給哪一列，**照登記順序**。
 *
 * 不共用，所以不像 {@link assignProjections} 要挑「第一個起來的」：提供者已經讓同一個名字只有一個登記者。登記者不是
 * `active` 的列（掉了、停用，包括 {@link assignServices} 剛判掉的）它的登記已經隨那一列撤掉，這裡再用 verdict 擋一次，是
 * 「提供者還沒撤、清單上已經判掉」的那一小段不外漏。
 */
function assignCommands(
  rows: readonly TreeRowInput[],
  verdicts: Map<string, RowVerdict>,
  entries: readonly CommandEntry[],
): void {
  const owned = new Map<string, CommandDefinition[]>();
  const rowIdOf = new Map(rows.map((row) => [treeId(row.id), row.id]));
  for (const entry of entries) {
    const owner = rowIdOf.get(entry.source);
    if (owner === undefined || verdicts.get(owner)?.kind !== 'active') continue;
    const definitions = owned.get(owner) ?? [];
    definitions.push(entry.definition);
    owned.set(owner, definitions);
  }
  for (const row of rows) {
    const verdict = verdicts.get(row.id);
    if (verdict?.kind !== 'active') continue;
    verdicts.set(row.id, { ...verdict, commands: owned.get(row.id) ?? [] });
  }
}

/**
 * 一組工具登記裡帶了選項的那些：工具實例 → 選項。沒帶選項的不進表（`Map` 只是索引，不是清單）。
 * 鍵是 {@link langChainToolOf} 轉出的實例；同一個 `NexusTool` 每次轉出同一個，所以和 `tools` 清單裡的物件對得上。
 */
export function toolOptionsOf(
  entries: readonly ToolEntry[],
): ReadonlyMap<StructuredToolInterface, ToolRegisterOptions> {
  const options = new Map<StructuredToolInterface, ToolRegisterOptions>();
  for (const entry of entries) {
    if (entry.options !== undefined) options.set(langChainToolOf(entry.tool), entry.options);
  }
  return options;
}
