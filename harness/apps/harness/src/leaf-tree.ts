import { AgentLoopRegistry } from '@nexus/agent-loop/provider';
import type { ApprovalChannel } from '@nexus/approval-channel';
import { ApprovalChannelHolder } from '@nexus/approval-channel/provider';
import { CommandRegistrations } from '@nexus/commands/provider';
import { assertLoadableMemoryPath, concludeTurn } from '@nexus/core';
import type { EventName, Events, SessionStore } from '@nexus/core';
import { FsLookupSource } from '@nexus/fs/provider';
import { ProjectionRegistrations } from '@nexus/projections/provider';
import type { ServiceToken } from '@nexus/sdk';
import { sessionDurabilityToken } from '@nexus/session';
import type { SessionLog } from '@nexus/session';
import { SessionRegistrations } from '@nexus/session/provider';
import { SkillSourceRegistrations } from '@nexus/skills/provider';
import type { ToolGateRuleSet } from '@nexus/tools';
import type { ToolGate } from '@nexus/tools/provider';
import { ToolRegistrations } from '@nexus/tools/provider';

import {
  assertInterceptGranted,
  DEFAULT_EVENT_INTERCEPT_GRANTS,
} from './event-intercept-grants.js';
import type { EventInterceptGrants } from './event-intercept-grants.js';
import { KERNEL_DURABLE_HOST_SERVICES, kernelRowOf } from './kernel-tree.js';
import type { KernelHostService, KernelRow } from './kernel-tree.js';
import {
  activeVerdict,
  assertNoJsExpr,
  checkKernelRow,
  checkModelRow,
  checkpointThread,
  isFunctionPluginModule,
  isKernelRow,
  isModelRow,
  snapshotOfVerdicts,
  treeId,
} from './plugin-host.js';
import type {
  AdoptedService,
  FunctionPluginHost,
  HostRegistries,
  RowVerdict,
  KernelCutEvent,
  SelfDisableEvent,
  TreeInput,
  TreeRowInput,
  TreeSnapshot,
} from './plugin-host.js';
import type { Manifest } from '@nexus/sdk';
import { RowSubscriptions } from './row-subscriptions.js';
import type { EndSubscription, ListenerExpiry } from './row-subscriptions.js';
import { DEFAULT_THREAD_SERVICE_GRANTS, deniedThreadServices } from './thread-service-grants.js';
import type { ThreadServiceGrants } from './thread-service-grants.js';
import { ThreadSessions } from './thread-sessions.js';
import { tightenOnlyGate } from './tighten-only-gate.js';
import { DEFAULT_TOOL_GATE_GRANTS } from './tool-gate-grants.js';
import type { ToolGateGrants } from './tool-gate-grants.js';

declare const authorized: unique symbol;

export type AuthorizedGate = ToolGate & { readonly [authorized]: true };

/**
 * 組合行程那一側的出口：把這一份清單上 `v2` 的列整份交進內核的 `commit`，提交收斂、葉子接手完才回每一列的結果；被拒或沒能穩定就拋，
 * 訊息是內核的原因。提交是整棵原子的：一列沒起來，同一次裡的每一列都退回。
 */
export interface KernelSink {
  /** `host` 是這一次清單上才有的宿主服務（{@link KERNEL_DURABLE_HOST_SERVICES}），跟列一起是整份期望：沒帶到的撤掉。 */
  commit(
    rows: readonly KernelRow[],
    host: readonly KernelHostService[],
  ): Promise<ReadonlyMap<string, KernelRowOutcome>>;
}

/** 送進內核的一列在一次提交之後的結果，以列 id 為鍵。 */
export type KernelRowOutcome =
  | { readonly kind: 'active' }
  | { readonly kind: 'dropped'; readonly stage: 'requires' | 'apply'; readonly message: string };

/** `tree` 回覆的 `cuts` 的一項；欄位的意思見 {@link KernelCutEvent}。 */
export interface KernelCut {
  readonly row: string;
  readonly service: string;
  readonly cycle: readonly string[];
}

/** 內核寫的「缺服務 X、Y」（`composition/kernel_host.rs` 的 `listed_row`）裡，這一列宣告必要的是哪幾個。 */
function missingIn(message: string, manifest: Manifest | undefined): readonly string[] {
  const listed = `、${message.replace(/^缺服務 /u, '')}、`;
  return (manifest?.consumes ?? [])
    .filter(({ token, optional }) => optional !== true && listed.includes(`、${token}、`))
    .map(({ token }) => token);
}

export interface LeafTreeOptions {
  readonly channel?: ApprovalChannel;
  readonly contained?: boolean;
  readonly threadServiceGrants?: ThreadServiceGrants;
  readonly toolGateGrants?: ToolGateGrants;
  readonly eventInterceptGrants?: EventInterceptGrants;
  readonly bridgeLater?: boolean;
}

export class LeafTree implements FunctionPluginHost {
  readonly composition = true;
  readonly #channel: ApprovalChannel | undefined;
  readonly #contained: boolean;
  readonly #bridgeLater: boolean;
  readonly #threadServiceGrants: ThreadServiceGrants;
  readonly #toolGateGrants: ToolGateGrants;
  readonly #eventInterceptGrants: EventInterceptGrants;
  #modules = new Map<string, string>();
  readonly #provider = new ToolRegistrations({
    concludeTurn,
    authorizeThreadServices: (source, services) =>
      deniedThreadServices(this.#threadServiceGrants, this.#modules.get(source), services),
  });
  readonly #projections = new ProjectionRegistrations();
  readonly #skillSources = new SkillSourceRegistrations();
  readonly #preSteps = new AgentLoopRegistry();
  readonly #commands = new CommandRegistrations();
  readonly #approvalChannel: ApprovalChannelHolder;
  readonly #threadSessions = new ThreadSessions();
  readonly #sessionLookup = new SessionRegistrations((config) =>
    this.#threadSessions.forCall(config),
  );
  readonly #fsLookup: FsLookupSource;
  #durableStore: Pick<SessionStore, 'open'> | undefined;
  #durable = false;
  #kernelSink: KernelSink | undefined;
  readonly #kernelMemorySources: { readonly source: string; readonly path: string }[] = [];
  /** 最近一次推樹裡，送進內核的列的結果。 */
  #kernelOutcomes: ReadonlyMap<string, KernelRowOutcome> = new Map();
  readonly #kernelRejected = new Map<string, string>();
  #kernelCommitted = false;
  readonly #kernelModules = new Map<string, unknown>();
  readonly #kernelServices: AdoptedService[] = [];
  readonly #modelRowServices = new Map<string, AdoptedService[]>();
  readonly #subscriptions = new RowSubscriptions();
  #chain: Promise<unknown> = Promise.resolve();
  onSelfDisable?: (event: SelfDisableEvent) => void;
  onKernelCut?: (event: KernelCutEvent) => void;
  readonly #toldCuts = new Set<string>();
  onKernelMemorySource?: (path: string) => void;

  constructor(options: LeafTreeOptions = {}) {
    this.#channel = options.channel;
    this.#contained = options.contained === true;
    this.#bridgeLater = options.bridgeLater === true;
    this.#threadServiceGrants = options.threadServiceGrants ?? DEFAULT_THREAD_SERVICE_GRANTS;
    this.#toolGateGrants = options.toolGateGrants ?? DEFAULT_TOOL_GATE_GRANTS;
    this.#eventInterceptGrants = options.eventInterceptGrants ?? DEFAULT_EVENT_INTERCEPT_GRANTS;
    this.#approvalChannel = new ApprovalChannelHolder(options.channel);
    this.#fsLookup = new FsLookupSource(
      (config) => this.#threadSessions.fsForCall(config),
      (threadId) => this.#threadSessions.fsForThread(threadId),
      this.#contained,
    );
  }

  bindDurableStore(store: Pick<SessionStore, 'open'>): void {
    this.#durableStore = store;
  }

  /**
   * 交進把 `v2` 列送到內核的出口（組合行程那條橋的 `tree`）。橋在樹之後才建好，所以晚於建樹；第一次要用它
   * 的 {@link sync} 在橋 `attach` 之後。
   */
  bindKernelSink(sink: KernelSink): void {
    this.#kernelSink = sink;
  }

  /** 組合行程每次成功的回覆都帶整份沒接上的選配依賴，這裡只往外講沒講過的。 */
  noteKernelCuts(cuts: readonly KernelCut[]): void {
    for (const { row, service, cycle } of cuts) {
      const key = JSON.stringify([service, cycle]);
      if (this.#toldCuts.has(key)) continue;
      this.#toldCuts.add(key);
      const module = this.#modules.get(treeId(row)) ?? row;
      this.onKernelCut?.({ id: row, module, service, cycle });
    }
  }

  /**
   * 橋講好之後才接（建樹時 `bridgeLater: true`）而現在還沒接上：這時讀清單，`v2` 的列不推進內核、也不判掉（啟動期的那一次
   * 與試組）；它們登記的東西與提供的服務一樣都沒有。掛不掛得上由接上橋之後的每一次讀清單與逐條 thread 的組裝判。
   */
  get awaitingKernel(): boolean {
    return this.#bridgeLater && this.#kernelSink === undefined;
  }

  /**
   * 替核心掛上的那一列登記一個工具。
   *
   * @returns 收回這一筆的函式。
   */
  adoptKernelTool(
    rowId: string,
    tool: Parameters<ToolRegistrations['adopt']>[1],
    options?: Parameters<ToolRegistrations['adopt']>[2],
  ): () => void {
    return this.#provider.adopt(treeId(rowId), tool, options);
  }

  /**
   * 替核心掛上的那一列登記一個逐條 thread 的工具來源：服務授權照那一列的模組查 `thread-service-grants.ts`。交給來源的 `ToolThread`
   * 就是相容層那一份，只有 `gate`、`gateRules` 跟 {@link authorizeKernelGate} 走同一道：查授權、只能更嚴。
   *
   * @returns 收回這一筆的函式。
   */
  adoptKernelThreadSource(
    rowId: string,
    threadSource: Parameters<ToolRegistrations['adoptThreadSource']>[1],
    options?: Parameters<ToolRegistrations['adoptThreadSource']>[2],
  ): () => void {
    return this.#provider.adoptThreadSource(
      treeId(rowId),
      (thread) =>
        threadSource({
          ...thread,
          gate: (listener) => thread.gate(this.authorizeKernelGate(rowId, { listener }).listener!),
          gateRules: (rules) => {
            const authorized = (ruleSet: ToolGateRuleSet): ToolGateRuleSet =>
              this.authorizeKernelGate(rowId, { ruleSet }).ruleSet!;
            return thread.gateRules!(
              typeof rules === 'function' ? () => authorized(rules()) : authorized(rules),
            );
          },
        }),
      options,
    );
  }

  authorizeKernelGate(rowId: string, gate: ToolGate): AuthorizedGate {
    const module = this.#modules.get(treeId(rowId));
    if (module === undefined || !this.#toolGateGrants.has(module)) {
      throw new Error(`${rowId} 沒有授權拿工具閘門，gate 回 Denied`);
    }
    return (
      gate.ruleSet === undefined
        ? { listener: tightenOnlyGate(rowId, gate.listener) }
        : { ruleSet: { ...structuredClone(gate.ruleSet), tightenOnly: true } }
    ) as AuthorizedGate;
  }

  adoptKernelGate(rowId: string, gate: AuthorizedGate): () => void {
    return this.#provider.adoptGate(treeId(rowId), gate);
  }

  kernelGates(rowId: string): number {
    return this.#provider.gates().filter((entry) => entry.source === treeId(rowId)).length;
  }

  kernelThreadSources(rowId: string): number {
    return this.#provider.threadSources().filter((entry) => entry.source === treeId(rowId)).length;
  }

  /**
   * 替核心掛上的那一列交出它提供的一個服務：宿主取的服務由 {@link sync} 交給 `assignServices` 讀，其他名字照樣折進每條 thread 的
   * `registry.services`。歸屬是那一列。
   *
   * @returns 收回這一筆的函式。
   */
  adoptKernelService(rowId: string, name: string, version: string, value: object): () => void {
    const entry: AdoptedService = { source: treeId(rowId), name, version, value };
    this.#kernelServices.push(entry);
    return () => {
      const index = this.#kernelServices.indexOf(entry);
      if (index >= 0) this.#kernelServices.splice(index, 1);
    };
  }

  /** 核心掛上的那一列交進樹、還沒收回的服務名（診斷與測試用）。 */
  kernelServices(rowId: string): readonly string[] {
    return this.#kernelServices
      .filter((entry) => entry.source === treeId(rowId))
      .map((entry) => entry.name);
  }

  /**
   * 替核心掛上的那一列登記一位 `tools/result` 觀察者：歸屬是那一列，宿主折 thread 時才把它折進那一條 thread 的 `registry.events`。
   *
   * @returns 收回這一筆的函式。
   */
  adoptKernelResult(
    rowId: string,
    listener: Parameters<ToolRegistrations['adoptResult']>[1],
  ): () => void {
    return this.#provider.adoptResult(treeId(rowId), listener);
  }

  /**
   * 組合模式下核心掛的列訂事件之前叫：攔截事件另外查授權。
   *
   * @throws {Error} 沒授權。
   */
  authorizeKernelListener(rowId: string, name: string): void {
    assertInterceptGranted(
      this.#eventInterceptGrants,
      rowId,
      this.#modules.get(treeId(rowId)),
      name,
    );
  }

  /**
   * 替核心掛上的那一列訂閱一個事件：歸屬是那一列，宿主折 thread 時掛進那一條 thread 的匯流排。已經開著的 thread 留不留，
   * 規則見 {@link RowSubscriptions}。
   *
   * @returns 收回這一筆的函式，收的時候說明是列卸載還是插件自己退訂。
   */
  adoptKernelListener<K extends EventName>(
    rowId: string,
    name: K,
    listener: Events[K],
    expiry?: ListenerExpiry,
  ): EndSubscription {
    return this.#subscriptions.add(treeId(rowId), name, listener as Events[EventName], expiry);
  }

  kernelSubscriptions(rowId: string): readonly string[] {
    return this.#subscriptions.namesOf(treeId(rowId));
  }

  /** 那一列掛在對話上的監聽有幾筆，含換設定留下的（診斷與測試用）。 */
  attachedListeners(rowId: string): number {
    return this.#subscriptions.attachedOf(treeId(rowId));
  }

  /** 替核心掛上的那一列登記一個投影單元：歸屬是那一列。 @returns 收回這一筆的函式。 */
  adoptKernelProjection(
    rowId: string,
    unit: Parameters<ProjectionRegistrations['adopt']>[1],
  ): () => void {
    return this.#projections.adopt(treeId(rowId), unit);
  }

  /** 替核心掛上的那一列登記一條技能來源：歸屬是那一列。 @returns 收回這一筆的函式。 */
  adoptKernelSkillSource(rowId: string, path: string): () => void {
    return this.#skillSources.adopt(treeId(rowId), path);
  }

  /** 替核心掛上的那一列登記一條 `memory` 來源：歸屬是那一列，路徑格式在這裡就驗。 @returns 收回這一筆的函式。 */
  adoptKernelMemorySource(rowId: string, path: string): () => void {
    const entry = { source: treeId(rowId), path };
    assertLoadableMemoryPath(path, { id: entry.source, name: rowId });
    this.onKernelMemorySource?.(path);
    this.#kernelMemorySources.push(entry);
    return () => {
      const index = this.#kernelMemorySources.indexOf(entry);
      if (index >= 0) this.#kernelMemorySources.splice(index, 1);
    };
  }

  /** 核心掛上的那一列現在登記著的 `memory` 來源（診斷與測試用）。 */
  kernelMemorySources(rowId: string): readonly string[] {
    return this.#memorySourcesOf(treeId(rowId));
  }

  #memorySourcesOf(source: string): readonly string[] {
    return this.#kernelMemorySources
      .filter((entry) => entry.source === source)
      .map((entry) => entry.path);
  }

  /** 替核心掛上的那一列登記一個命令：歸屬是那一列。 @returns 收回這一筆的函式。 */
  adoptKernelCommand(
    rowId: string,
    definition: Parameters<CommandRegistrations['adopt']>[1],
  ): () => void {
    return this.#commands.adopt(treeId(rowId), definition);
  }

  /** 核心掛上的那一列現在登記著的投影 key、技能來源路徑與命令名（診斷與測試用）。 */
  kernelRegistrations(rowId: string): {
    readonly projections: readonly string[];
    readonly skillSources: readonly string[];
    readonly commands: readonly string[];
  } {
    const source = treeId(rowId);
    return {
      projections: this.#projections
        .entries()
        .filter((entry) => entry.sources.includes(source))
        .map((entry) => entry.unit.key),
      skillSources: this.#skillSources
        .entries()
        .filter((entry) => entry.source === source)
        .map((entry) => entry.path),
      commands: this.#commands
        .entries()
        .filter((entry) => entry.source === source)
        .map((entry) => entry.definition.name),
    };
  }

  /** 這一份清單上 `v2` 的列（沒停用的）的模組命名空間；不在清單上的 id 回 `undefined`，葉子不載入。 */
  kernelModuleOf(rowId: string): unknown {
    return this.#kernelModules.get(rowId);
  }

  /**
   * 替核心掛上的那一列登記一位 `agent/pre-step` listener：歸屬是那一列，宿主折 thread 時才把它建成 middleware。
   *
   * @returns 收回這一筆的函式。
   */
  adoptKernelPreStep(
    rowId: string,
    name: string,
    listener: Parameters<AgentLoopRegistry['adopt']>[2],
  ): () => void {
    return this.#preSteps.adopt(treeId(rowId), name, listener);
  }

  /**
   * 替核心掛上的那一列登記一位會話參與者：歸屬是那一列，宿主折 thread 時才把它折進那一條 thread 的 `registry.sessions.join`。
   *
   * @returns 收回這一筆的函式。
   */
  adoptKernelParticipant(
    rowId: string,
    participant: Parameters<SessionRegistrations['adopt']>[1],
  ): () => void {
    return this.#sessionLookup.adopt(treeId(rowId), participant);
  }

  /** 核心掛上的那一列現在登記著的 `agent/pre-step` listener 名（診斷與測試用）。 */
  kernelPreSteps(rowId: string): readonly string[] {
    return this.#preSteps
      .preSteps()
      .filter((entry) => entry.source === treeId(rowId))
      .map((entry) => entry.name);
  }

  /** 核心掛上的那一列現在登記著的 `tools/result` 觀察者數（診斷與測試用）。 */
  kernelResultListeners(rowId: string): number {
    return this.#provider.resultListeners().filter((entry) => entry.source === treeId(rowId))
      .length;
  }

  /** 核心掛上的那一列現在登記著的工具名（診斷與測試用）。 */
  kernelTools(rowId: string): readonly string[] {
    return this.#provider
      .entries()
      .filter((entry) => entry.source === treeId(rowId))
      .map((entry) => entry.tool.name);
  }

  get contained(): boolean {
    return this.#contained;
  }

  get channel(): ApprovalChannel | undefined {
    return this.#channel;
  }

  get threadSessions(): ThreadSessions {
    return this.#threadSessions;
  }

  /**
   * 內核的宿主服務的實例，給葉子的 handle 工廠用：只列插件讀得到的那幾個方法；逐列登記的方法由工廠各自改接 `adoptKernel*`。
   *
   * @throws {Error} 沒有這個宿主服務（`sessionDurability` 只在清單掛著落盤時有）。
   */
  hostService(name: string): unknown {
    const service = this.#hostServices()[name];
    if (service === undefined) throw new Error(`樹上沒有宿主服務 ${name}`);
    return service;
  }

  #hostServices(): Record<string, object | undefined> {
    return {
      agentLoop: {},
      approvalChannel: { current: this.#approvalChannel.current },
      commands: { find: this.#commands.find, list: this.#commands.list },
      fs: {
        forCall: this.#fsLookup.forCall,
        forThread: this.#fsLookup.forThread,
        hasContainment: this.#fsLookup.hasContainment,
      },
      projections: { list: this.#projections.list },
      sessionLookup: { forCall: this.#sessionLookup.forCall },
      skillSources: { sources: this.#skillSources.sources },
      [sessionDurabilityToken.name]: this.#durable
        ? {
            checkpoint: (log: SessionLog) =>
              checkpointThread(this.#threadSessions, this.#durableStore, log),
          }
        : undefined,
    };
  }

  run<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#chain.then(work, work);
    this.#chain = next.catch(() => undefined);
    return next;
  }

  async sync(input: TreeInput): Promise<TreeSnapshot> {
    assertNoJsExpr(input.patches, 'patch');
    for (const row of input.rows) assertNoJsExpr(row.config, `${row.id} 的 config`);
    this.#modules = new Map(input.rows.map((row) => [treeId(row.id), row.module]));
    this.#subscriptions.sync(input);
    this.#durable = input.durable === true;
    await this.#commitKernel(
      input.rows.filter(isKernelRow),
      this.#durable ? KERNEL_DURABLE_HOST_SERVICES : [],
    );
    this.#modelRowServices.clear();
    const verdicts = new Map<string, RowVerdict>();
    for (const row of input.rows) {
      verdicts.set(
        row.id,
        isModelRow(row)
          ? this.#modelRowVerdict(row)
          : row.contract === 'v2'
            ? this.#kernelVerdict(row)
            : this.#nonV2Verdict(row),
      );
    }
    const adopted = this.#kernelServices;
    const modelRows = this.#modelRowServices;
    return snapshotOfVerdicts(input.rows, verdicts, this.#registries, {
      read: (token: ServiceToken<unknown>) => {
        const found = adopted.find((service) => service.name === token.name);
        return found === undefined
          ? undefined
          : { value: found.value, provider: found.source, version: found.version };
      },
      readRow: (rowId: string, token: ServiceToken<unknown>) => {
        const found = modelRows.get(rowId)?.find((service) => service.name === token.name);
        return found === undefined
          ? undefined
          : { value: found.value, provider: found.source, version: found.version };
      },
      adopted: this.#kernelServices,
      ...(this.awaitingKernel && {
        rowsAwaitingKernel: new Set(input.rows.filter(isKernelRow).map((row) => row.id)),
      }),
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

  #active(id: string): RowVerdict {
    return activeVerdict(
      id,
      this.#registries,
      this.#subscriptions.contributionsOf(id),
      this.#memorySourcesOf(id),
    );
  }

  #kernelVerdict(row: TreeRowInput): RowVerdict {
    if (row.disabled) return { kind: 'off' };
    const rejected = this.#kernelRejected.get(row.id);
    if (rejected !== undefined) {
      return { kind: 'dropped', stage: 'apply', message: rejected, refused: true };
    }
    if (this.awaitingKernel) return this.#active(treeId(row.id));
    const outcome = this.#kernelOutcomes.get(row.id) ?? {
      kind: 'dropped' as const,
      stage: 'apply' as const,
      message: `組合行程沒有交回 ${row.id} 的結果`,
    };
    if (outcome.kind === 'dropped') {
      if (outcome.stage !== 'requires') return outcome;
      return { ...outcome, missing: missingIn(outcome.message, row.manifest) };
    }
    return this.#active(treeId(row.id));
  }

  /**
   * 模型供應端那幾列（`plugin-host.ts` 的 `MODEL_ROW_SERVICES`）在組合模式下**不送內核**，在這個行程裡就地 `apply`，宿主照列 id 讀它們的服務。
   *
   * 送內核不行：出貨清單上兩列都提供 `model.provider`，內核拒後來的那一列，而提交是整棵原子的，整份 v2 的列跟著退回。
   */
  #modelRowVerdict(row: TreeRowInput): RowVerdict {
    if (row.disabled) return { kind: 'off' };
    const module = row.leafModule;
    const { manifest } = row;
    if (!isFunctionPluginModule(module) || !manifest || typeof module['apply'] !== 'function') {
      return {
        kind: 'dropped',
        stage: 'apply',
        message: `${row.id} 是模型供應端卻沒有帶 manifest 或 apply`,
      };
    }
    const checked = checkModelRow(row);
    if ('rejected' in checked)
      return { kind: 'dropped', stage: 'apply', message: checked.rejected };
    try {
      const config: unknown = manifest.config.parse(row.config ?? {});
      const provided: unknown = (module['apply'] as (...args: unknown[]) => unknown)(
        {},
        config,
        new AbortController().signal,
      );
      const services: AdoptedService[] = [];
      for (const { token, version } of manifest.provides) {
        const value = (provided as Record<string, unknown> | undefined)?.[token];
        if (typeof value !== 'object' || value === null) {
          throw new Error(`${row.id} 的 manifest 宣告提供 ${token}，apply 卻沒有回傳它`);
        }
        services.push({ source: treeId(row.id), name: token, version, value });
      }
      this.#modelRowServices.set(row.id, services);
    } catch (error) {
      return {
        kind: 'dropped',
        stage: 'apply',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    return this.#active(treeId(row.id));
  }

  #nonV2Verdict(row: TreeRowInput): RowVerdict {
    if (row.disabled) return { kind: 'off' };
    return {
      kind: 'dropped',
      stage: 'apply',
      message: `${row.id} 不是 v2 的插件：組合模式的葉子沒有 Cordis 樹，掛不了舊契約的函式插件`,
    };
  }

  async #commitKernel(
    rows: readonly TreeRowInput[],
    host: readonly KernelHostService[],
  ): Promise<void> {
    this.#kernelRejected.clear();
    this.#kernelModules.clear();
    this.#kernelOutcomes = new Map();
    for (const row of rows) {
      if (!row.disabled && row.leafModule !== undefined) {
        this.#kernelModules.set(row.id, row.leafModule);
      }
    }
    const live: { row: TreeRowInput; manifest: Manifest }[] = [];
    // 內核的提交是整份原子的：同一個服務有兩個提供者，整份退回。這裡只先判掉同一個插件的後一列，
    // 讓多掛一列不會連累整份；不同插件撞名是清單寫錯，交給內核整份退回並指名。
    const providers = new Map<string, { readonly rowId: string; readonly plugin: string }>();
    for (const row of rows) {
      if (row.disabled) continue;
      const checked = checkKernelRow(row, this.#durable);
      if ('rejected' in checked) {
        this.#kernelRejected.set(row.id, checked.rejected);
        continue;
      }
      const taken = checked.manifest.provides
        .map(({ token }) => ({ token, owner: providers.get(token) }))
        .find(({ owner }) => owner?.plugin === checked.manifest.id);
      if (taken !== undefined) {
        this.#kernelRejected.set(
          row.id,
          `${row.id}：服務 ${taken.token} 已經由 ${taken.owner?.rowId ?? ''} 提供`,
        );
        continue;
      }
      for (const { token } of checked.manifest.provides) {
        if (!providers.has(token))
          providers.set(token, { rowId: row.id, plugin: checked.manifest.id });
      }
      live.push({ row, manifest: checked.manifest });
    }
    if (live.length === 0 && !this.#kernelCommitted) return;
    const sink = this.#kernelSink;
    if (this.awaitingKernel) return;
    const reject = (message: string): void => {
      this.#kernelOutcomes = new Map(
        live.map(({ row }) => [row.id, { kind: 'dropped', stage: 'apply', message }]),
      );
    };
    if (sink === undefined) {
      reject('組合行程的出口還沒接上，v2 的列推不進內核');
      return;
    }
    try {
      this.#kernelOutcomes = await sink.commit(
        live.map(({ row, manifest }) => kernelRowOf(manifest, row.config, row.id)),
        live.length === 0 ? [] : host,
      );
      this.#kernelCommitted = true;
    } catch (error) {
      reject(error instanceof Error ? error.message : String(error));
    }
  }

  /** 沒有要卸的樹：內核的列由葉子薄層收。 */
  async dispose(): Promise<void> {}
}
