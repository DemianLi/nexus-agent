/**
 * Cordis 樹上的插件那一面（[#1416](https://github.com/DemianLi/nexus-agent/issues/1416) PR 2，決議 §3-1 第 5 條的第二步）。
 *
 * `cordis-root.ts` 的樹上本來只有兩列（相容層與入口）。這一刀起還有三種東西：
 *
 * | 列 | 是什麼 |
 * |---|---|
 * | `tools` | 行程級的工具登記處（`@nexus/tools/provider`），契約服務，一列 |
 * | `projections` | 行程級的投影登記處（`@nexus/projections/provider`，#1421），契約服務，一列 |
 * | `skill-sources` | 行程級的技能來源登記處（`@nexus/skills/provider`，#1446），契約服務，一列 |
 * | `commands` | 行程級的命令登記處（`@nexus/commands/provider`，#1456），契約服務，一列 |
 * | `approval-channel` | 行程級的預設答題管道（`@nexus/approval-channel/provider`，#1458），契約服務，一列；**宿主在建樹時給值**，不是插件登記進來的 |
 * | `session-lookup` | 行程級的會話查找（`@nexus/session/provider`，#1463），契約服務，一列；**宿主給挑法**（行程裡每一條活著的 thread 綁上的註冊表，`thread-sessions.ts`），不是插件登記進來的 |
 * | `fs` | 行程級的 fs 查找（`@nexus/fs/provider`，#1466），契約服務，一列；**宿主給挑法**（同一張登記表、同一支 `pickBoundForCall`，每一筆登記同時帶這條 thread 的 fs 把手），不是插件登記進來的 |
 * | `pre-step` | 行程級的 `agent/pre-step` 登記處（`@nexus/agent-loop/provider`，#1474），契約服務，一列；插件登記 listener，**宿主**把登記者是某一列的那幾位建成 middleware 折進每條 thread（`pre-step-middleware.ts`） |
 * | `session-durability` | 行程級的落盤確認（`cordis-registries.ts`，#1606），契約服務，一列；**只在清單掛著落盤時才有**（{@link TreeInput.durable}），做法由宿主給（這棵樹的註冊表登記＋{@link PluginTree.bindDurableStore} 交進來的 store） |
 * | `include` | vendor 的 Include：讀出貨的 `cordis.yml`，疊上 patch，把樹掛起來 |
 * | `include:<id>` | Include 底下的列，模組有 `manifest` 匯出的才上樹 |
 *
 * ## 清單怎麼進樹
 *
 * 變更紀錄折出來的 patch 與 `--patch` 的 patch，原樣推給 Include（`entry.update({ config: { ...config, patches } })`），
 * 樹上的列由 Include 自己疊（上游 `applyPatches`）。**Include 不寫回任何檔**（`harness/vendor/README.md` 第 7 條）：寫入口只有變更紀錄一個。Loader 上游會在安裝樹建 `.cordis/` 輔助檔，這裡給了解析函式（{@link resolveBareSpecifier}，第 9 條）就不建：產品路徑不依賴安裝樹可寫。
 * 疊的規則跟相容層那邊（`applyEntryPatches`）是兩支，所以每次推完都對一次：樹上那一列的 `disabled` 與 `config` 跟相容層
 * 疊出來的不一致，那一列就算掉了，不靜靜地各走各的（`diverged`）。
 *
 * ## 臨界區
 *
 * 「讀清單 → 推給樹 → 等收斂 → 取工具快照」是一段（{@link PluginTree.run}）：兩條 thread 同時組裝時各自要拿到
 * **跟自己讀到的清單相符**的工具，不能一條讀到舊清單、另一條推了新清單、它又取到新的。**只包這一段，不包整個組裝**。
 * **每次都推，不比對「跟上一次一樣就跳過」**（[#1674](https://github.com/DemianLi/nexus-agent/issues/1674)）：
 * 推被 Include 拒了之後，Include 手上已經是被拒的那一份（它在套用之前先寫 `config`），宿主記的「上一次推出去的」卻還是更早那一份，
 * 之後推回那一份會被當成沒變而跳過。同一份清單再推一次，Cordis 的 `update` 不動任何一列（量過：不重掛、不卸載、fiber 同一個、
 * 自我停用不重講，每次多 0.1～0.2 毫秒），所以不需要這個快取。
 *
 * ## 收斂的語意（實測，`harness/vendor/include/nexus-tests/convergence.spec.ts`）
 *
 * `await entry.update({ config })` 回來時 Include 底下的樹已經收斂：停用的那一列已卸載、登記處已撤；啟用的已重掛；
 * 改設定的舊值已撤、新值已進；同值的什麼都沒動。所以快照在這之後取，不必再輪詢。
 *
 * ## 偏離登記
 *
 * - **插件自我停用只在行程裡停著，紀錄只記不折**（#1424，demian 2026-10-14 拍板 Q1 (b)、Q2 (a)；PM 決議 Q-C 的後續）：
 *   Loader 處理自我停用的那一格把那一列在樹上標成 `disabled`，Include 不寫檔，也不折進清單。樹把「這一列自我停用過、當時的宣告是什麼」記在
 *   記憶體裡（{@link PluginTree}`.#selfDisabled`，鍵是列 id、值是整份宣告的簽章）：**宣告沒變就不推 `epoch`、不重掛，判成 `off`**，
 *   並由宿主替那一列推一條 `{ id, disabled: true }` 給 Include——Include 每次重疊（樹上別列的設定改了、整列重建）都把每一列的
 *   options 整份換掉，不推的話那一列會被蓋回啟用、重掛一次再停一次（閃動）。serve 重啟、或那一列的宣告改了（模組名或設定），
 *   下一次同步才再試；清單自己把它停用（`disable`）也算了結，之後啟用回同一份宣告會重掛、再停用，去重鍵同所以不再記一筆。
 *   Loader 在自我停用那一格的呼叫點發的 `loader/self-disable`（`harness/vendor/loader` 本地修改第 10 條，只有那一格發；`ctx.fiber.update()`
 *   走的 `internal/commit` 不發）經 {@link PluginTree.onSelfDisable} 交給宿主，serve 把它記成 `self-disabled`
 *   （`plugin-failure-recorder.ts`）。
 *   **只在那一列自己的宣告改了才重試（未實測的推論，撤除條件：讀清單改成不是每條 thread 都推）**：nexus 每條
 *   thread 都重推一次，每次都把自我停用的列蓋回啟用就是原本的閃動。
 * - **`cordis.serve.yml` 不經 Include 讀檔**：Include 只有一個 `path`，serve 專屬那一層是相容層疊在出貨層後面的另一個檔。
 *   那一層裡走橋接的列由宿主當 `insert` patch 推給 Include（`plugin-config.ts` 的 `treeInputOf`）。
 *
 * @module
 */

import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';

import type { ApprovalChannel } from '@nexus/approval-channel';
import { concludeTurn } from '@nexus/core';
import type { EventName, Events, FsService, SessionLookup, SessionStore } from '@nexus/core';
import { Context } from '@nexus/cordis';
import type { Message } from '@nexus/cordis';
import Include from '@nexus/cordis-plugin-include';
import Loader from '@nexus/cordis-plugin-loader';
import type { EntryOptions } from '@nexus/cordis-plugin-loader';
import type { FsLookup } from '@nexus/fs';
import { ContractError, FIBER_STATE, missingServices } from '@nexus/sdk';
import type { ServiceToken } from '@nexus/sdk';
import { systemPromptToken } from '@nexus/system-prompt';
import type { SystemPrompt, SystemPromptAssembly } from '@nexus/system-prompt';

import { applyObservationOf } from './v2-adapter.js';
import { BUILTIN_ROW_IDS } from './builtin-rows.js';
import type { BuiltinRowId } from './builtin-rows.js';
import {
  createAgentLoopProvider,
  createApprovalChannelProvider,
  createCommandsProvider,
  createFsLookupProvider,
  createProjectionsProvider,
  createSessionDurabilityProvider,
  createSessionLookupProvider,
  createSkillSourcesProvider,
  createToolsProvider,
} from './cordis-registries.js';
import { asTreeModule } from './cordis-system-prompt.js';
import {
  assertInterceptGranted,
  DEFAULT_EVENT_INTERCEPT_GRANTS,
} from './event-intercept-grants.js';
import type { EventInterceptGrants } from './event-intercept-grants.js';
import type {
  HostService,
  RowContributions,
  SubscriptionContribution,
} from './plugin-contributions.js';
import {
  activeVerdict,
  assertNoJsExpr,
  checkpointThread,
  HOST_SERVICES,
  hostRangeProblem,
  INCLUDE_ROW_ID,
  PluginTreeError,
  snapshotOfVerdicts,
  SYSTEM_PROMPT_SERVICE_RANGE,
  treeId,
} from './plugin-host.js';
import type {
  FunctionPluginHost,
  FunctionPluginModule,
  HostRegistries,
  RowVerdict,
  SelfDisableEvent,
  TreeInput,
  TreeRowInput,
  TreeSnapshot,
} from './plugin-host.js';
import { declarationSignature, normalizedConfig } from './plugin-row-state.js';
import { RowSubscriptions } from './row-subscriptions.js';
import type { EndSubscription } from './row-subscriptions.js';
import { DEFAULT_THREAD_SERVICE_GRANTS, deniedThreadServices } from './thread-service-grants.js';
import type { ThreadServiceGrants } from './thread-service-grants.js';
import { ThreadSessions } from './thread-sessions.js';
import { installV2Adapter } from './v2-adapter.js';
import type { V2EventHost } from './v2-adapter.js';

/** 工具登記處那一列的 id。 */
export const TOOLS_ROW_ID = 'tools' satisfies BuiltinRowId;

/** 投影登記處那一列的 id。 */
export const PROJECTIONS_ROW_ID = 'projections' satisfies BuiltinRowId;

/** 技能來源登記處那一列的 id。 */
export const SKILL_SOURCES_ROW_ID = 'skill-sources' satisfies BuiltinRowId;

/** 命令登記處那一列的 id。 */
export const COMMANDS_ROW_ID = 'commands' satisfies BuiltinRowId;

/** 答題管道那一列的 id（#1458）。 */
export const APPROVAL_CHANNEL_ROW_ID = 'approval-channel' satisfies BuiltinRowId;

/** 會話查找那一列的 id（#1463）。 */
export const SESSION_LOOKUP_ROW_ID = 'session-lookup' satisfies BuiltinRowId;

/** fs 查找那一列的 id（#1466）。 */
export const FS_ROW_ID = 'fs' satisfies BuiltinRowId;

/**
 * `agent/pre-step` 登記處那一列的 id（#1474）。**刻意不叫 `agent-loop`**：`startup-audit.ts` 已經把名單上的 `agent-loop` 對到
 * 「組裝本身」（`nexus-compat`），同名會讓兩個對照分不清。
 */
export const PRE_STEP_ROW_ID = 'pre-step' satisfies BuiltinRowId;

/** 落盤確認那一列的 id（#1606）。 */
export const SESSION_DURABILITY_ROW_ID = 'session-durability';

/**
 * 樹上裸 specifier（`@nexus/plugin-echo`）的解析：錨在這個檔所在的專案（`harness/apps/harness`），跟 Loader 預設的輔助檔
 * 錨在 `cordis.yml` 所在目錄是同一個專案。**給了它 Loader 就不在安裝樹裡寫 `.cordis/{.gitignore,resolve.mjs}`**
 * （`harness/vendor/loader` 本地修改第 9 條）：唯讀的安裝樹、別的帳號建過的目錄，都不該讓插件掛不上，也不該在
 * 安裝樹裡多出檔案。
 */
const resolveBareSpecifier = (specifier: string): string => import.meta.resolve(specifier);

/**
 * 從樹上讀一個服務的歸屬與契約版本。**`strict` 預設**：只認 ACTIVE 的提供者，列掉了或卸載了就是 `undefined`。
 * 讀不出字串型的 `provider` 與 `contractVersion` 的不是契約服務，不認。
 */
function readHostService(
  root: Pick<Context, 'get'>,
  token: ServiceToken<unknown>,
): { value: unknown; provider: string; version: string } | undefined {
  const value = root.get(token.name) as
    { readonly provider?: unknown; readonly contractVersion?: unknown } | undefined;
  if (value === undefined || value === null) return undefined;
  const { provider, contractVersion } = value;
  if (typeof provider !== 'string' || typeof contractVersion !== 'string') return undefined;
  return { value, provider, version: contractVersion };
}

/** {@link PluginTree} 的建構選項。 */
export interface PluginTreeOptions {
  /**
   * 這棵樹上預設的答題管道（#1458 Q1 (c)）：進入點（serve「有人在」、CLI headless）依自己的情境算出來，建樹時交進來，
   * 樹把它放進 `approval-channel` 那一列。ask-user 只消費它，不自己決定。不給就是「宿主沒有指定」：那一列照樣掛著，
   * 服務的值是 `undefined`，ask-user 在呼叫當下拒絕（fail-closed，#669）。
   */
  readonly channel?: ApprovalChannel;
  /**
   * 這個行程有沒有圍堵（給了 `--workspace`；#1491 Q4 (a)、#1774）：進入點照 `resolveWorkspaceRoot(invocation.workspace, cwd) !== undefined` 算出來，
   * 建樹時交進來，樹把它放進 `fs` 那一列（`@nexus/fs` 2.0.0 的 `hasContainment()`）。`permission-presets` 在 `apply` 當下據它決定掛不掛 `/permission`。
   * 不給就是沒有圍堵。**不帶根**：可寫根是逐條 thread 的（#1774），由組裝點依「thread → 根」取得，經 `FsService.workspaceRoot()` 讀。
   */
  readonly contained?: boolean;
  /** `tools.threadSource` 的授權表（#2533）。不給就是出廠那一份（{@link DEFAULT_THREAD_SERVICE_GRANTS}）。 */
  readonly threadServiceGrants?: ThreadServiceGrants;
  /** 拿得到攔截事件訂閱的模組。不給就是出廠那一份（{@link DEFAULT_EVENT_INTERCEPT_GRANTS}）。 */
  readonly eventInterceptGrants?: EventInterceptGrants;
}

/** 一棵 Cordis 樹加上它的工具登記處與 Include。 */
export class PluginTree implements FunctionPluginHost {
  readonly #channel: ApprovalChannel | undefined;
  #context?: Promise<Context>;
  #threadServiceGrants: ThreadServiceGrants = DEFAULT_THREAD_SERVICE_GRANTS;
  #eventInterceptGrants: EventInterceptGrants = DEFAULT_EVENT_INTERCEPT_GRANTS;
  /** 樹上的列 id → 模組 specifier，每次 {@link sync} 依清單換一份：`tools.threadSource` 據它查授權表。 */
  #modules = new Map<string, string>();
  #provider = createToolsProvider({
    concludeTurn,
    authorizeThreadServices: (source, services) =>
      deniedThreadServices(this.#threadServiceGrants, this.#modules.get(source), services),
  });
  #projections = createProjectionsProvider();
  #skillSources = createSkillSourcesProvider();
  #preSteps = createAgentLoopProvider();
  #commands = createCommandsProvider();
  #approvalChannel: ReturnType<typeof createApprovalChannelProvider>;
  /** 行程裡每一條活著的 thread 綁上的註冊表（#1463）：`session-lookup` 那一列問它，入口的 `attachSession` 往它登記。 */
  readonly #threadSessions = new ThreadSessions();
  #sessionLookup = createSessionLookupProvider((config) => this.#threadSessions.forCall(config));
  /** fs 查找（#1466）：同一張登記表、同一支挑法，一筆登記同時帶這條 thread 的 fs 把手；另帶行程級的「有沒有圍堵」（#1491、#1774）。 */
  #fsLookup: ReturnType<typeof createFsLookupProvider>;
  /** 落盤的那一個 store（#1606）：入口建好之後交進來（{@link bindDurableStore}），落盤確認在被呼叫當下才讀它。 */
  #durableStore: Pick<SessionStore, 'open'> | undefined;
  /** `session-durability` 那一列的類別：做法閉包住這棵樹的註冊表登記與 {@link #durableStore}。 */
  readonly #durability = createSessionDurabilityProvider((log) =>
    checkpointThread(this.#threadSessions, this.#durableStore, log),
  );
  readonly #contained: boolean;
  /** 串行化 {@link run}。 */
  #chain: Promise<unknown> = Promise.resolve();
  #epoch = 0;
  /** 契約不相容的錯誤，以消費者那一列的 id 為鍵：Cordis 把它交給提供者的 logger，要對回消費者得自己收。 */
  readonly #contractErrors = new Map<string, ContractError>();
  readonly #subscriptions = new RowSubscriptions();
  #disposed = false;
  /**
   * **自我停用過的列**（#1424，Q1 (b)）：鍵是樹上的列 id，值是它**停用當時**宣告的簽章。宣告沒變就一直算停著（不推
   * `epoch`、判成 `off`，並由宿主替它推一條 `{ id, disabled: true }` 給 Include，見 {@link sync}）；宣告改了、那一列又起來了、
   * 或清單自己把它停用了就忘掉。只活在這個行程裡：重啟就是新的一棵樹，那一列重新試一次。
   */
  readonly #selfDisabled = new Map<string, string>();
  /** 已經交給 {@link onSelfDisable} 的（列 id ＋ 宣告簽章）：同一個行程裡同一件事只講一次（#1424 推導 4）。 */
  readonly #announced = new Set<string>();

  /**
   * 宿主掛上來的接收者：插件自己停用了自己時呼叫（同一個行程裡、同一列同一份宣告只呼叫一次）。**同步呼叫，不要拋、
   * 不要等**：它在 Loader 卸載那一列的路上被叫到。今天只有 serve 掛它，把這件事記進變更紀錄；CLI 與沒有樹的呼叫端不掛，
   * 閃動照樣止住（記憶體那一頭）。
   */
  onSelfDisable?: (event: SelfDisableEvent) => void;
  onKernelMemorySource?: (path: string) => void;

  constructor(options: PluginTreeOptions = {}) {
    this.#channel = options.channel;
    this.#approvalChannel = createApprovalChannelProvider(options.channel);
    this.#contained = options.contained === true;
    if (options.threadServiceGrants !== undefined) {
      this.#threadServiceGrants = options.threadServiceGrants;
    }
    if (options.eventInterceptGrants !== undefined) {
      this.#eventInterceptGrants = options.eventInterceptGrants;
    }
    this.#fsLookup = createFsLookupProvider(
      (config) => this.#threadSessions.fsForCall(config),
      (threadId) => this.#threadSessions.fsForThread(threadId),
      this.#contained,
    );
  }

  /**
   * 交進落盤的 store（#1606）。**清單讀完、store 建好才有**，所以晚於建樹與第一次 {@link sync}：`session-durability` 那一列在
   * sync 時依清單掛上，做法在被呼叫當下才讀這裡；那時還沒交就拒。
   *
   * @param store - 入口持有的那一個（serve 整台一份、CLI 一次執行一份）。
   */
  bindDurableStore(store: Pick<SessionStore, 'open'>): void {
    this.#durableStore = store;
  }

  get composition(): boolean {
    return false;
  }

  get awaitingKernel(): boolean {
    return false;
  }

  #listen(ctx: Context, name: string, listener: unknown): EndSubscription {
    const source = ctx.fiber.entry?.id ?? ctx.fiber.runtime?.name ?? '(未知)';
    assertInterceptGranted(this.#eventInterceptGrants, source, this.#modules.get(source), name);
    return this.#subscriptions.add(source, name as EventName, listener as Events[EventName]);
  }

  /** 那一列掛在對話上的監聽有幾筆，含換設定留下的（診斷與測試用）。 */
  attachedListeners(rowId: string): number {
    return this.#subscriptions.attachedOf(treeId(rowId));
  }

  /** 這棵樹上 `fs` 那一列交出去的「有沒有圍堵」（建樹時交進來的那一份）。給測試與審計對照用。 */
  get contained(): boolean {
    return this.#contained;
  }

  /**
   * 這棵樹預設的答題管道（建樹時交進來的那一份）。**給測試與審計對照用**：樹上 `approvalChannel` 服務的值與這個一致，
   * 進入點算出來的與組裝根（`createHostServicesPlugin`）算出來的一致，是 #1458 驗收 E 的一格。
   */
  get channel(): ApprovalChannel | undefined {
    return this.#channel;
  }

  /**
   * 這棵樹上活著的 thread 的註冊表（#1463）。**登記面**給 `createNexusAgent` 的 `attachSession`（綁上去之後才登記、撤除掛在它的
   * detach 上）；**查找面**是樹上 `session-lookup` 那一列，插件只從那裡問。
   */
  get threadSessions(): ThreadSessions {
    return this.#threadSessions;
  }

  /**
   * 這棵樹的根 context。第一次呼叫才建：根、Loader 與 `tools`、`projections`、`skill-sources`、`commands`、
   * `approval-channel`、`session-lookup`、`fs`、`pre-step` 那八列。
   *
   * @returns 已掛好 Loader 與上述八列的根。
   */
  context(): Promise<Context> {
    this.#context ??= this.#build();
    return this.#context;
  }

  async #build(): Promise<Context> {
    const root = new Context();
    root.logger.exporter({
      export: (message: Message) => {
        if (message.type !== 'error') return;
        for (const arg of message.args) {
          if (arg instanceof ContractError) this.#contractErrors.set(arg.consumer, arg);
        }
      },
    });
    await root.plugin(Loader);
    root.loader.resolver = resolveBareSpecifier;
    installV2Adapter(root.loader, {
      listen: (ctx, name, listener) => this.#listen(ctx, name, listener),
    });
    // Loader 自我停用那一格的呼叫點發的（`harness/vendor/loader` 本地修改第 10 條）：只有插件自己 `ctx.fiber.dispose()` 才有。
    root.on('loader/self-disable', (entry, legacy) => this.#noteSelfDisable(root, entry, legacy));
    const builtinRows = {
      [TOOLS_ROW_ID]: this.#provider.Provider,
      [PROJECTIONS_ROW_ID]: this.#projections.Provider,
      [SKILL_SOURCES_ROW_ID]: this.#skillSources.Provider,
      [COMMANDS_ROW_ID]: this.#commands.Provider,
      [APPROVAL_CHANNEL_ROW_ID]: this.#approvalChannel.Provider,
      [SESSION_LOOKUP_ROW_ID]: this.#sessionLookup.Provider,
      [FS_ROW_ID]: this.#fsLookup.Provider,
      [PRE_STEP_ROW_ID]: this.#preSteps.Provider,
    } satisfies Record<BuiltinRowId, unknown>;
    Object.assign(root.loader.builtins, builtinRows, {
      [SESSION_DURABILITY_ROW_ID]: this.#durability,
      [INCLUDE_ROW_ID]: Include,
    });
    for (const id of BUILTIN_ROW_IDS) {
      await this.#create(root, { id, name: `cordis:${id}` });
    }
    await root.loader.await();
    return root;
  }

  #noteSelfDisable(
    root: Context,
    entry: { readonly options: { readonly id: string; readonly name: string } },
    legacy: { readonly config?: unknown },
  ): void {
    // 只管 Include 底下的列（橋接列）：它們在 Include 的群組裡，`entry.options.id` 是不帶前綴的本地 id，樹上的完整 id 是
    // `include:<id>`；`tools`、`projections`、`include` 自己是樹的骨架，不在這一組。用身分比，不用字串猜。
    const id = entry.options.id;
    const treeRowId = treeId(id);
    try {
      if (root.loader.resolve(treeRowId) !== entry) return;
    } catch {
      return;
    }
    const module = entry.options.name;
    const signature = declarationSignature(id, module, legacy.config);
    this.#selfDisabled.set(treeRowId, signature);
    if (this.#announced.has(signature)) return;
    this.#announced.add(signature);
    try {
      this.onSelfDisable?.({ id, module });
    } catch {
      // 接收者不該拋；拋了也不能讓 Loader 卸載那一列的路上多一種結局。
    }
  }

  /** `EntryTree.create` 的型別不收 id，執行期照用（探針 `tree.ts` 的 `createEntry`）：列 id 要由我們決定。 */
  #create(root: Context, options: EntryOptions): Promise<unknown> {
    return root.loader.create(options as Omit<EntryOptions, 'id'>);
  }

  /**
   * 跑一段臨界區：同一棵樹上的 {@link run} 一次只跑一段。
   *
   * @param work - 臨界區的內容，通常是「讀清單、{@link sync}、取快照」。
   */
  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(work, work);
    this.#chain = next.catch(() => undefined);
    return next;
  }

  /**
   * 把清單推給 Include、等收斂、取每一列的結果。**呼叫端要在 {@link run} 裡。**
   *
   * **單列沒起來不拋**，不論是這一次才掉、還是之前就掉了：那一列判成 `dropped`，帶掉在哪一步與原因，其餘列照常（清單停用的
   * 列、自我停用過且宣告沒變的列判成 `off`，見檔頭 #1424）。要不要因此拒絕什麼由呼叫端決定（必掛名單是 `startup-audit.ts`）。
   * 宣告（模組名與設定）沒變的列，Loader 不重掛，所以掉在 `apply` 的列不會每次都重跑 `apply`，每次判出同一個原因；宣告一改就
   * 重掛一次。掉在 `requires` 的列（等不到服務）在提供者出現時由 Cordis 自己起來。
   *
   * @param input - 這一份清單。
   * @returns 每一列的結果。
   * @throws {PluginTreeError} Include 起不來，或清單帶了樹不收的東西。
   */
  async sync(input: TreeInput): Promise<TreeSnapshot> {
    const root = await this.context();
    assertNoJsExpr(input.patches, 'patch');
    const only = [...new Set(input.rows.map((row) => row.module))];
    this.#modules = new Map(input.rows.map((row) => [treeId(row.id), row.module]));
    this.#subscriptions.sync(input);
    this.#forgetSettled(input);
    const forced = this.#needsRetry(root, input);
    if (forced) this.#epoch += 1;
    // 自我停用過、宣告沒變的列：由宿主替它推一條 `disabled`（#1424）。Include 每次重疊（改了樹上別列的設定、整列重建）都把
    // 每一列的 options 整份換掉，不推的話那一列會被蓋回啟用、重掛一次；推了，不論怎麼重疊它都維持停用。宣告一改記憶就
    // 忘掉（`#needsRetry`），這一條也跟著不推，那一列重試。
    const held = input.rows
      .filter((row) => !row.disabled && this.#stillSelfDisabled(treeId(row.id), row))
      .map((row) => ({ id: row.id, disabled: true }));
    const config = {
      path: pathToFileURL(input.shipped).href,
      patches: [...structuredClone(input.patches), ...held],
      only,
      ...(this.#epoch === 0 ? {} : { epoch: this.#epoch }),
    };
    const loader = root.loader;
    await this.#syncDurability(root, input.durable === true);
    const existing = this.#includeEntry(root);
    if (existing === undefined) {
      await this.#create(root, { id: INCLUDE_ROW_ID, name: `cordis:${INCLUDE_ROW_ID}`, config });
      await loader.await();
    } else {
      // 推之前先抓住每一列現在的 fiber（#1636）：被刪掉的列先離開 Loader 的 store、才非同步收尾（`group.ts` 的 `remove` 不等），
      // `loader.await()` 看不到它。推完再等這些 fiber 收完，`sync` 回傳時清單上已經沒有的列都收完了（量過的是下面 `update` 那條路；
      // 抓的位置在分支前面，Include 不是 ACTIVE、整列重建那條路也一起等，但沒有測試走到它）。已經 FAILED 或 DISPOSED 的當場就了結。
      const previous = [...loader.entries()].flatMap((entry) =>
        entry.fiber === undefined ? [] : [entry.fiber],
      );
      if (this.#includeState(root) !== FIBER_STATE.ACTIVE) {
        // 上一次沒起來（檔壞了又好了）：整列拆掉重建，不在 FAILED 的 fiber 上更新。
        await existing.fiber?.ctx.fiber.dispose();
        loader.remove(INCLUDE_ROW_ID);
        await this.#create(root, { id: INCLUDE_ROW_ID, name: `cordis:${INCLUDE_ROW_ID}`, config });
      } else {
        try {
          await existing.update({ config } as never);
        } catch (error) {
          // Include 已經起來之後的更新被它自己拒了（例如重讀到的檔帶 `__jsExpr`，vendor 本地修改第 11 條）：同樣是整份的錯。
          throw new PluginTreeError(
            `清單推不上樹：${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          );
        }
      }
      // 收尾拋的錯 Cordis 自己交給 logger（`_unload`），`await()` 只在載入失敗時 reject；列的失敗由下面的快照判成 `dropped`，這裡不拋。
      await Promise.allSettled(previous.map((fiber) => fiber.await()));
      await loader.await();
    }
    if (this.#includeState(root) !== FIBER_STATE.ACTIVE) {
      const message = await this.#failureOf(root, INCLUDE_ROW_ID);
      throw new PluginTreeError(`Include 那一列沒有起來，清單推不上樹：${message}`);
    }
    return this.#snapshot(root, input.rows);
  }

  /**
   * 依這一份清單掛上或拿掉 `session-durability` 那一列（#1606）。**排在推給 Include 之前**：要它的列（feedback）在同一次收斂裡
   * 就拿得到或拿不到，不會先被判成等不到服務、下一次讀清單才起來。清單沒變就什麼都不動。
   */
  async #syncDurability(root: Context, durable: boolean): Promise<void> {
    let present = true;
    try {
      root.loader.resolve(SESSION_DURABILITY_ROW_ID);
    } catch {
      present = false;
    }
    if (durable === present) return;
    if (durable) {
      await this.#create(root, {
        id: SESSION_DURABILITY_ROW_ID,
        name: `cordis:${SESSION_DURABILITY_ROW_ID}`,
      });
    } else {
      // 同 Include 整列重建那一條：先收 fiber、再從 Loader 拿掉。
      await root.loader.resolve(SESSION_DURABILITY_ROW_ID).fiber?.ctx.fiber.dispose();
      root.loader.remove(SESSION_DURABILITY_ROW_ID);
    }
    await root.loader.await();
  }

  #includeEntry(root: Context) {
    try {
      return root.loader.resolve(INCLUDE_ROW_ID);
    } catch {
      return undefined;
    }
  }

  #includeState(root: Context): number | undefined {
    return this.#includeEntry(root)?.fiber?.ctx.fiber.state;
  }

  /**
   * 這一份清單要不要強推一次（推 `epoch`）：有一列清單想要它起來、樹上卻是停用的，而且**不是**「自我停用過、宣告沒變」那一種。
   *
   * 自我停用過的列（#1424）宣告沒變就一直停著，不強推——這就是止住閃動的那一處；宣告變了就忘掉記憶、強推一次，插件重新
   * 掛上、重新試一次。樹上停用卻沒有記憶的（不是自我停用留下的，或是兩邊疊出來的不一致）照舊強推，`#verdictOf` 會報成掉了。
   */
  #needsRetry(root: Context, input: TreeInput): boolean {
    if (this.#includeEntry(root) === undefined) return false;
    let retry = false;
    for (const row of input.rows) {
      if (row.disabled) continue;
      let disabled = false;
      try {
        disabled = root.loader.resolve(treeId(row.id)).options.disabled === true;
      } catch {
        continue;
      }
      if (!disabled) continue;
      if (this.#stillSelfDisabled(treeId(row.id), row)) continue;
      this.#selfDisabled.delete(treeId(row.id));
      retry = true;
    }
    return retry;
  }

  /**
   * 這一份清單已經「了結」的記憶：清單自己把那一列停用了（之後再啟用回同一份宣告，要讓插件重掛、再停用——去重鍵同，不會再記
   * 一筆），或那一列已不在清單上。
   */
  #forgetSettled(input: TreeInput): void {
    const live = new Set(input.rows.filter((row) => !row.disabled).map((row) => treeId(row.id)));
    for (const id of [...this.#selfDisabled.keys()]) {
      if (!live.has(id)) this.#selfDisabled.delete(id);
    }
  }

  /** 這一列自我停用過、而且清單上它現在的宣告（簽章）跟停用當時一樣。 */
  #stillSelfDisabled(id: string, row: TreeRowInput): boolean {
    const remembered = this.#selfDisabled.get(id);
    return (
      remembered !== undefined &&
      remembered === declarationSignature(row.id, row.module, row.config)
    );
  }

  async #failureOf(root: Context, id: string): Promise<string> {
    try {
      const fiber = root.loader.resolve(id).fiber?.ctx.fiber;
      if (fiber === undefined) return '模組載不進來';
      const error = await fiber.await().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      return error instanceof Error
        ? error.message
        : String(error ?? `fiber 狀態 ${String(fiber.state)}`);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async #snapshot(root: Context, rows: readonly TreeRowInput[]): Promise<TreeSnapshot> {
    const verdicts = new Map<string, RowVerdict>();
    for (const row of rows) verdicts.set(row.id, await this.#verdictOf(root, row));
    return snapshotOfVerdicts(rows, verdicts, this.#registries, {
      read: (token) => readHostService(root, token),
      // 那幾列各在自己的 isolate 裡提供（`treeInputOf`），從那一列的 context 讀才看得到。
      readRow: (rowId, token) => {
        let entry;
        try {
          entry = root.loader.resolve(treeId(rowId));
        } catch {
          return undefined;
        }
        return readHostService(entry.ctx, token);
      },
      adopted: [],
    });
  }

  get #registries(): HostRegistries {
    return {
      tools: this.#provider,
      projections: this.#projections,
      skillSources: this.#skillSources,
      commands: this.#commands,
      preSteps: this.#preSteps,
      sessionLookup: this.#sessionLookup,
    };
  }

  async #verdictOf(root: Context, row: TreeRowInput): Promise<RowVerdict> {
    const id = treeId(row.id);
    if (row.disabled) {
      // 關掉的列不再等契約：留著舊的錯，之後重新啟用時會把別的原因講成它。
      this.#contractErrors.delete(id);
      return { kind: 'off' };
    }
    let entry;
    try {
      entry = root.loader.resolve(id);
    } catch {
      this.#contractErrors.delete(id);
      return {
        kind: 'dropped',
        stage: 'apply',
        message:
          `樹上沒有 ${id} 這一列：Include 只讀出貨的 cordis.yml，` + '出貨檔裡沒寫 id 的列上不了樹',
      };
    }
    // 兩支疊 patch 的演算法對不上時，不靜靜地各走各的。
    if (entry.options.disabled === true) {
      // 自我停用過、宣告沒變：不是掉了，是它自己停的（#1424）。判成 `off`，不進 `failed` 的記錄器。
      if (this.#stillSelfDisabled(id, row)) return { kind: 'off' };
      return {
        kind: 'dropped',
        stage: 'apply',
        message:
          '樹上這一列是停用的，清單疊出來卻是啟用的（插件自己停用了自己，或兩邊疊出來的不一致）',
      };
    }
    if (!isDeepStrictEqual(normalizedConfig(entry.options.config), normalizedConfig(row.config))) {
      return {
        kind: 'dropped',
        stage: 'apply',
        message: '樹上這一列的設定與清單疊出來的不一致（兩邊疊 patch 的結果對不上）',
      };
    }
    const fiber = entry.fiber?.ctx.fiber;
    if (fiber === undefined) {
      return { kind: 'dropped', stage: 'apply', message: '模組載不進來' };
    }
    if (fiber.state === FIBER_STATE.ACTIVE) {
      // 起來了：之前記的契約錯誤作廢（只有仍在等服務的列才用得到它）；自我停用的記憶也作廢。
      this.#contractErrors.delete(id);
      this.#selfDisabled.delete(id);
      const failure = applyObservationOf(fiber)?.deferredFailure;
      return {
        ...activeVerdict(id, this.#registries, this.#subscriptions.contributionsOf(id), []),
        ...(failure !== undefined && { deferredFailure: failure }),
      };
    }
    if (fiber.state === FIBER_STATE.FAILED) {
      const observed = applyObservationOf(fiber);
      return {
        kind: 'dropped',
        stage: 'apply',
        message: await this.#failureOf(root, id),
        ...(observed?.deferredFailure !== undefined && {
          deferredRegistration: true as const,
        }),
        ...(observed !== undefined && observed.absent.size > 0 && { absent: [...observed.absent] }),
      };
    }
    if (fiber.state === FIBER_STATE.PENDING) {
      const contract = this.#contractErrors.get(id);
      if (contract !== undefined) {
        return { kind: 'dropped', stage: 'requires', message: contract.message };
      }
      const missing = missingServices(fiber);
      return {
        kind: 'dropped',
        stage: 'requires',
        message: `等不到 ${missing.join('、') || '（不明）'}`,
        missing,
      };
    }
    return {
      kind: 'dropped',
      stage: 'apply',
      message: `fiber 狀態停在 ${String(fiber.state)}`,
    };
  }

  /** 卸載整棵樹；還沒建或已卸載時什麼都不做。 */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    const pending = this.#context;
    this.#context = undefined;
    const root = await pending?.catch(() => undefined);
    await root?.fiber.dispose();
  }
}

/** {@link mountDetached} 的輸入。 */
export interface DetachedMount {
  /** 列 id。 */
  readonly id: string;
  /** 模組命名空間（`import()` 的結果）。 */
  readonly module: FunctionPluginModule;
  /** 那一列的設定（原始的）。 */
  readonly config: unknown;
  /** 這一列的 manifest 宣告提供的服務名；同 {@link TreeRowInput.provides}，用來判斷「應該提供 `systemPrompt`」。省略就是空。 */
  readonly provides?: readonly string[];
  /**
   * 這一次單獨掛上時預設的答題管道（#1458）。**沒有樹的呼叫端也要有**：`bindDetached` 從組裝的 registry 讀 `channel` 服務交進來，
   * 不給等於「宿主沒有指定」（ask-user 在呼叫當下拒絕）。
   */
  readonly channel?: ApprovalChannel;
  /**
   * 這一次單獨掛上時的會話查找（#1463）。**沒有樹的呼叫端也要有**：`bindDetached` 把那一次組裝自己的
   * `registry.sessions.forCall` 交進來——**只看那一份註冊表**，所以同一個行程裡兩份無樹組裝互不相見。不給等於這次組裝沒接上
   * 會話（`not-attached`，插件在呼叫當下拒絕）。
   */
  readonly sessionLookup?: (config: unknown) => SessionLookup;
  /**
   * 這一次單獨掛上時的 fs 查找（#1466）。**沒有樹的呼叫端也要有**：`bindDetached` 把那一次組裝自己的 host-services
   * `fs` 服務交進來（呼叫當下才讀它的 backend）——只看那一份，所以兩份無樹組裝互不相見。不給等於這次組裝沒有 fs
   * （`not-attached`，插件在呼叫當下拒絕）。
   */
  readonly fsLookup?: (config: unknown) => FsLookup;
  /**
   * 這一次單獨掛上時依 thread 找 fs 把手（#1774，`@nexus/fs` 2.0.0 的 `forThread`）。同 {@link fsLookup}：`bindDetached` 交這次組裝自己的那一格；
   * 不給等於找不到。
   */
  readonly fsForThread?: (threadId: string) => FsService | undefined;
  /**
   * 這一次單獨掛上時有沒有圍堵（#1491 Q4 (a)、#1774）。**沒有樹的呼叫端也要有**：`bindDetached` 從那一次組裝的 host 服務 `workspaceRoot`
   * 有沒有值推出來（組裝點只在有 `--workspace` 時提供它）；不給等於沒有圍堵。
   */
  readonly contained?: boolean;
  /** 那一列的模組 specifier：`tools.threadSource` 據它查出廠的授權表（#2533）。省略就是認不出來，一個服務都不授權。 */
  readonly specifier?: string;
}

/**
 * 無樹掛載的訂閱：收進這一次掛載的清單。撤掉時只從清單拿掉——掛載用完即丟，卸載之後那份快照還要折進 thread。
 */
function detachedEvents(
  mount: DetachedMount,
  subscriptions: SubscriptionContribution[],
): V2EventHost {
  return {
    listen: (_ctx, name, listener) => {
      assertInterceptGranted(DEFAULT_EVENT_INTERCEPT_GRANTS, mount.id, mount.specifier, name);
      const subscription: SubscriptionContribution = {
        attach: (events) => events.on(name as EventName, listener as Events[EventName]),
      };
      subscriptions.push(subscription);
      return () => {
        const index = subscriptions.indexOf(subscription);
        if (index >= 0) subscriptions.splice(index, 1);
      };
    },
  };
}

/**
 * 不經產品的樹，把一顆函式插件單獨掛一次、取出它登記的十二格（{@link RowContributions}）、立刻卸載。
 *
 * 給**沒有樹的呼叫端**用：手搭 `PluginEntry` 清單、直接 `createCliAgent` 的測試與基準任務，以及 `shippedPlugins()`、`tool-catalog.ts`（產生
 * `docs/reference/tool-catalog.md`）。走的是跟產品同一條路（真的 Loader、真的內建列的提供者、真的 `ctx.effect`），差別只在樹是用完即丟的。
 * **產品路徑不走這裡**：`cli.ts`／`serve-run.ts` 把 {@link PluginTree} 交給 `loadDefaultPlugins`，貢獻從那棵長壽的樹來。
 *
 * **只有樹有 `include` 與 `session-durability` 兩列**：
 * `session-durability` 是落盤確認，要樹跨過一次次組裝、有個落盤的 store 可以對；這裡的掛載用完即丟、沒有落盤，所以沒有那一列，
 * 要它的列（feedback 的評分）在這條路上存不住（`feedback-on-tree.test.ts` 釘住）。
 *
 * 卸載之後拿出去的工具物件照樣能用——它們是閉包了設定值的純函式（決議 §3-2 第 6 條）。
 *
 * **跟樹上的分配有幾處不同**：沒有「只交給一列」的投影、列沒起來就拋、`threadSources` 的服務授權一律是出廠那一份。
 *
 * @throws {Error} 那一列沒有起來，訊息同樹上的判定。
 */
export async function mountDetached(mount: DetachedMount): Promise<RowContributions> {
  const provider = createToolsProvider({
    concludeTurn,
    authorizeThreadServices: (_source, services) =>
      deniedThreadServices(DEFAULT_THREAD_SERVICE_GRANTS, mount.specifier, services),
  });
  const projections = createProjectionsProvider();
  const skillSources = createSkillSourcesProvider();
  const commands = createCommandsProvider();
  const approvalChannel = createApprovalChannelProvider(mount.channel);
  const sessionLookup = createSessionLookupProvider(
    mount.sessionLookup ?? (() => ({ kind: 'not-attached' })),
  );
  const fsLookup = createFsLookupProvider(
    mount.fsLookup ?? (() => ({ kind: 'not-attached' })),
    mount.fsForThread,
    mount.contained === true,
  );
  const preSteps = createAgentLoopProvider();
  const subscriptions: SubscriptionContribution[] = [];
  const root = new Context();
  const contractErrors = new Map<string, ContractError>();
  root.logger.exporter({
    export: (message: Message) => {
      if (message.type !== 'error') return;
      for (const arg of message.args) {
        if (arg instanceof ContractError) contractErrors.set(arg.consumer, arg);
      }
    },
  });
  try {
    await root.plugin(Loader);
    root.loader.resolver = resolveBareSpecifier;
    installV2Adapter(root.loader, detachedEvents(mount, subscriptions));
    const builtinRows = {
      [TOOLS_ROW_ID]: provider.Provider,
      [PROJECTIONS_ROW_ID]: projections.Provider,
      [SKILL_SOURCES_ROW_ID]: skillSources.Provider,
      [COMMANDS_ROW_ID]: commands.Provider,
      [APPROVAL_CHANNEL_ROW_ID]: approvalChannel.Provider,
      [SESSION_LOOKUP_ROW_ID]: sessionLookup.Provider,
      [FS_ROW_ID]: fsLookup.Provider,
      [PRE_STEP_ROW_ID]: preSteps.Provider,
    } satisfies Record<BuiltinRowId, unknown>;
    Object.assign(root.loader.builtins, builtinRows, { plugin: asTreeModule(mount.module) });
    const create = (options: EntryOptions) =>
      root.loader.create(options as Omit<EntryOptions, 'id'>);
    for (const id of BUILTIN_ROW_IDS) {
      await create({ id, name: `cordis:${id}` });
    }
    await create({
      id: mount.id,
      name: 'cordis:plugin',
      config: normalizedConfig(mount.config) as Record<string, unknown>,
    });
    await root.loader.await();
    const fiber = root.loader.resolve(mount.id).fiber?.ctx.fiber;
    if (fiber?.state === FIBER_STATE.ACTIVE) {
      // 宿主取的服務：歸屬是這一列、契約版本在範圍裡；不合就拋，同樹上那一條（`plugin-host.ts` 的 `assignServices`）。這一份列掛在用完即丟的根上，
      // 之後根被卸載，取到的值仍能呼叫。
      const services: HostService[] = [];
      for (const { token, range } of HOST_SERVICES) {
        const found = readHostService(root, token);
        if (found === undefined || found.provider !== mount.id) continue;
        const problem = hostRangeProblem(token, range, found.provider, found.version);
        if (problem !== undefined) throw new Error(problem);
        services.push({ name: token.name, value: found.value });
      }
      // 系統提示詞的快照：**在 `finally` 卸載這棵用完即丟的根之前取**（卸載後三段已撤）。宣告了提供卻取不到就拋，同樹上的 `dropped`。
      let systemPrompt: SystemPromptAssembly | undefined;
      if (mount.provides?.includes(systemPromptToken.name) === true) {
        const found = readHostService(root, systemPromptToken as ServiceToken<unknown>);
        if (found === undefined || found.provider !== mount.id) {
          throw new Error(
            `${mount.id} 的 manifest 宣告提供 ${systemPromptToken.name}，掛上之後卻取不到它的服務`,
          );
        }
        const problem = hostRangeProblem(
          systemPromptToken as ServiceToken<unknown>,
          SYSTEM_PROMPT_SERVICE_RANGE,
          found.provider,
          found.version,
        );
        if (problem !== undefined) throw new Error(problem);
        systemPrompt = await (found.value as SystemPrompt).assemble();
      }
      const registries: HostRegistries = {
        tools: provider,
        projections,
        skillSources,
        commands,
        preSteps,
        sessionLookup,
      };
      const verdict = activeVerdict(mount.id, registries, [...subscriptions], []);
      if (verdict.kind !== 'active') throw new Error(`${mount.id} 沒有起來`);
      const { kind: _kind, ...registered } = verdict;
      const contributions: RowContributions = {
        ...registered,
        projections: projections
          .entries()
          .filter((entry) => entry.sources.includes(mount.id))
          .map((entry) => entry.unit),
        skillSources: skillSources
          .entries()
          .filter((entry) => entry.source === mount.id)
          .map((entry) => entry.path),
        commands: commands
          .entries()
          .filter((entry) => entry.source === mount.id)
          .map((entry) => entry.definition),
        services,
        systemPrompt,
      };
      return contributions;
    }
    if (fiber?.state === FIBER_STATE.FAILED) {
      const error = await fiber.await().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      throw error instanceof Error ? error : new Error(String(error));
    }
    const contract = contractErrors.get(mount.id);
    if (contract !== undefined) throw contract;
    const missing = fiber === undefined ? [] : missingServices(fiber);
    throw new Error(
      `${mount.id} 沒有起來（狀態 ${String(fiber?.state ?? '沒有 fiber')}）：等不到 ${missing.join('、') || '（不明）'}`,
    );
  } finally {
    await root.fiber.dispose();
  }
}
