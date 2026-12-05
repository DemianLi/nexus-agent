/**
 * 各登記處包成 Cordis 服務的那一層（#3622）。登記處本體在各套件的 `./provider`，不依 Cordis；這裡只做兩件事：服務名與契約版本
 * 取自 token，以及讓每一筆登記隨**登記者那一列**撤掉。只給單進程與 CLI 的樹用，隨 #3469、#3470 一起刪。
 *
 * 每個 `createXxxProvider` 回的是登記處本體多掛一個 `Provider`（交給 Loader 當內建插件的類別），狀態每次呼叫都是新的。
 *
 * 逐列登記的方法裡 `this.ctx` 追蹤到呼叫者（消費者），登記者那一列的 id 取自它；本體放在閉包變數，不放 `this`。其餘服務的方法
 * 是**自己的屬性、閉包住本體**：消費者在 `apply` 當下抓住服務（traceable proxy），提供者那一列卸載之後開著的 thread 仍要能問它
 * （#1456 驗收 D 的同一個形狀）。
 *
 * @module
 */

import type { StructuredToolInterface } from '@langchain/core/tools';
import { agentLoopToken } from '@nexus/agent-loop';
import type { AgentLoop, PreStepListener } from '@nexus/agent-loop';
import { AgentLoopRegistry } from '@nexus/agent-loop/provider';
import { approvalChannelToken } from '@nexus/approval-channel';
import type { ApprovalChannel, ApprovalChannelService } from '@nexus/approval-channel';
import { ApprovalChannelHolder } from '@nexus/approval-channel/provider';
import { commandsToken } from '@nexus/commands';
import type { CommandRegistry } from '@nexus/commands';
import { CommandRegistrations } from '@nexus/commands/provider';
import type { Context } from '@nexus/cordis';
import type { CommandDefinition, CommandDescriptor, ProjectionUnit } from '@nexus/core';
import { fsToken } from '@nexus/fs';
import type { FsLookup, FsLookupService, FsService } from '@nexus/fs';
import { FsLookupSource } from '@nexus/fs/provider';
import { projectionsToken } from '@nexus/projections';
import type { ProjectionRegistry } from '@nexus/projections';
import { ProjectionRegistrations } from '@nexus/projections/provider';
import { ContractService } from '@nexus/sdk';
import { sessionDurabilityToken, sessionLookupToken } from '@nexus/session';
import type {
  SessionDurabilityService,
  SessionInstaller,
  SessionLog,
  SessionLookup,
  SessionLookupService,
} from '@nexus/session';
import { SessionRegistrations } from '@nexus/session/provider';
import { skillSourcesToken } from '@nexus/skills';
import type { SkillSourceRegistry } from '@nexus/skills';
import { SkillSourceRegistrations } from '@nexus/skills/provider';
import { toolsToken } from '@nexus/tools';
import type {
  NexusTool,
  ToolGateListener,
  ToolGateRuleSet,
  ToolRegisterOptions,
  ToolRegistry,
  ToolResultListener,
  ToolThreadSource,
  ToolThreadSourceOptions,
} from '@nexus/tools';
import { ToolRegistrations } from '@nexus/tools/provider';
import type { ToolRegistrationsOptions } from '@nexus/tools/provider';

/** 呼叫者那一列的 id（Cordis 的列 id；沒有列就是插件名）。 */
function sourceOf(ctx: Context): string {
  return ctx.fiber.entry?.id ?? ctx.fiber.runtime?.name ?? '(未知)';
}

type Provided<Body, Service> = Body & {
  /** 掛進 Loader 的 `builtins`（或 `ctx.plugin`）的那個服務類別。 */
  readonly Provider: new (ctx: Context) => Service;
};

export type AgentLoopProviderHandle = Provided<AgentLoopRegistry, AgentLoop>;

export function createAgentLoopProvider(): AgentLoopProviderHandle {
  const registry = new AgentLoopRegistry();

  class AgentLoopRegistryService extends ContractService<AgentLoop> implements AgentLoop {
    constructor(ctx: Context) {
      super(ctx, agentLoopToken);
    }

    preStep(name: string, listener: PreStepListener): () => void {
      const source = sourceOf(this.ctx);
      return this.ctx.effect(() => registry.adopt(source, name, listener), 'agentLoop.preStep()');
    }
  }

  return Object.assign(registry, { Provider: AgentLoopRegistryService });
}

export type ApprovalChannelProviderHandle = Provided<ApprovalChannelHolder, ApprovalChannelService>;

export function createApprovalChannelProvider(
  channel: ApprovalChannel | undefined,
): ApprovalChannelProviderHandle {
  const holder = new ApprovalChannelHolder(channel);

  class ApprovalChannelServiceImpl
    extends ContractService<ApprovalChannelService>
    implements ApprovalChannelService
  {
    readonly current: () => ApprovalChannel | undefined;

    constructor(ctx: Context) {
      super(ctx, approvalChannelToken);
      this.current = holder.current;
    }
  }

  return Object.assign(holder, { Provider: ApprovalChannelServiceImpl });
}

export type CommandsProviderHandle = Provided<CommandRegistrations, CommandRegistry>;

export function createCommandsProvider(): CommandsProviderHandle {
  const registry = new CommandRegistrations();

  class CommandsRegistryService
    extends ContractService<CommandRegistry>
    implements CommandRegistry
  {
    constructor(ctx: Context) {
      super(ctx, commandsToken);
    }

    register(definition: CommandDefinition): () => void {
      const write = registry.prepare(sourceOf(this.ctx), definition);
      return this.ctx.effect(write, 'commands.register()');
    }

    find(name: string): CommandDefinition | undefined {
      return registry.find(name);
    }

    list(): readonly CommandDescriptor[] {
      return registry.list();
    }
  }

  return Object.assign(registry, { Provider: CommandsRegistryService });
}

export type FsLookupProviderHandle = Provided<FsLookupSource, FsLookupService>;

/** 參數同 {@link FsLookupSource}。 */
export function createFsLookupProvider(
  ...args: ConstructorParameters<typeof FsLookupSource>
): FsLookupProviderHandle {
  const source = new FsLookupSource(...args);

  class FsLookupServiceImpl extends ContractService<FsLookupService> implements FsLookupService {
    readonly forCall: (invocation: unknown) => FsLookup;
    readonly forThread: (threadId: string) => FsService | undefined;
    readonly hasContainment: () => boolean;

    constructor(ctx: Context) {
      super(ctx, fsToken);
      this.forCall = source.forCall;
      this.forThread = source.forThread;
      this.hasContainment = source.hasContainment;
    }
  }

  return Object.assign(source, { Provider: FsLookupServiceImpl });
}

export type ProjectionsProviderHandle = Provided<ProjectionRegistrations, ProjectionRegistry>;

export function createProjectionsProvider(): ProjectionsProviderHandle {
  const registry = new ProjectionRegistrations();

  class ProjectionsRegistryService
    extends ContractService<ProjectionRegistry>
    implements ProjectionRegistry
  {
    constructor(ctx: Context) {
      super(ctx, projectionsToken);
    }

    register(unit: ProjectionUnit): () => void {
      const source = sourceOf(this.ctx);
      return this.ctx.effect(() => registry.adopt(source, unit), 'projections.register()');
    }

    list(): readonly ProjectionUnit[] {
      return registry.list();
    }
  }

  return Object.assign(registry, { Provider: ProjectionsRegistryService });
}

export type SessionLookupProviderHandle = Provided<SessionRegistrations, SessionLookupService>;

/** 參數同 {@link SessionRegistrations}。 */
export function createSessionLookupProvider(
  lookup: (config: unknown) => SessionLookup,
): SessionLookupProviderHandle {
  const registry = new SessionRegistrations(lookup);

  class SessionLookupServiceImpl
    extends ContractService<SessionLookupService>
    implements SessionLookupService
  {
    readonly forCall: (invocation: unknown) => SessionLookup;

    constructor(ctx: Context) {
      super(ctx, sessionLookupToken);
      this.forCall = registry.forCall;
    }

    join(participant: SessionInstaller): () => void {
      const source = sourceOf(this.ctx);
      return this.ctx.effect(() => registry.adopt(source, participant), 'sessionLookup.join()');
    }
  }

  return Object.assign(registry, { Provider: SessionLookupServiceImpl });
}

/**
 * 落盤確認的服務（[#1606](https://github.com/DemianLi/nexus-agent/issues/1606)）。**做法由宿主交進來**：排空哪一張註冊表、
 * 從哪一個 store 讀回，是宿主的事實。它沒有登記處，只有這一層。
 *
 * @param checkpoint - 宿主的做法，見 {@link SessionDurabilityService.checkpoint}。
 * @returns 交給 Loader 當內建列的類別。
 */
export function createSessionDurabilityProvider(
  checkpoint: (log: SessionLog) => Promise<void>,
): new (ctx: Context) => SessionDurabilityService {
  return class SessionDurabilityServiceImpl
    extends ContractService<SessionDurabilityService>
    implements SessionDurabilityService
  {
    readonly checkpoint: (log: SessionLog) => Promise<void>;

    constructor(ctx: Context) {
      super(ctx, sessionDurabilityToken);
      this.checkpoint = (log) => checkpoint(log);
    }
  };
}

export type SkillSourcesProviderHandle = Provided<SkillSourceRegistrations, SkillSourceRegistry>;

export function createSkillSourcesProvider(): SkillSourcesProviderHandle {
  const registry = new SkillSourceRegistrations();

  class SkillSourcesRegistryService
    extends ContractService<SkillSourceRegistry>
    implements SkillSourceRegistry
  {
    constructor(ctx: Context) {
      super(ctx, skillSourcesToken);
    }

    addSource(path: string): () => void {
      const source = sourceOf(this.ctx);
      const write = registry.prepare(source, path, this.ctx.fiber.runtime?.name ?? source);
      return this.ctx.effect(write, 'skillSources.addSource()');
    }

    sources(): readonly string[] {
      return registry.sources();
    }
  }

  return Object.assign(registry, { Provider: SkillSourcesRegistryService });
}

export type ToolsProviderHandle = Provided<ToolRegistrations, ToolRegistry>;

export function createToolsProvider(options: ToolRegistrationsOptions = {}): ToolsProviderHandle {
  const registry = new ToolRegistrations(options);

  class ToolsRegistryService extends ContractService<ToolRegistry> implements ToolRegistry {
    constructor(ctx: Context) {
      super(ctx, toolsToken);
    }

    register(tool: NexusTool | StructuredToolInterface, options?: ToolRegisterOptions): () => void {
      const source = sourceOf(this.ctx);
      return this.ctx.effect(() => registry.adopt(source, tool, options), 'tools.register()');
    }

    list(): readonly (NexusTool | StructuredToolInterface)[] {
      return registry.list();
    }

    gate(listener: ToolGateListener): () => void {
      const source = sourceOf(this.ctx);
      return this.ctx.effect(() => registry.adoptGate(source, { listener }), 'tools.gate()');
    }

    gateRules(set: ToolGateRuleSet): () => void {
      const source = sourceOf(this.ctx);
      const ruleSet = structuredClone(set);
      return this.ctx.effect(() => registry.adoptGate(source, { ruleSet }), 'tools.gateRules()');
    }

    onResult(listener: ToolResultListener): () => void {
      const source = sourceOf(this.ctx);
      return this.ctx.effect(() => registry.adoptResult(source, listener), 'tools.onResult()');
    }

    concludeTurn(toolName: string): void {
      registry.concludeTurn(toolName);
    }

    threadSource(
      threadSource: ToolThreadSource,
      sourceOptions?: ToolThreadSourceOptions,
    ): () => void {
      const write = registry.prepareThreadSource(sourceOf(this.ctx), threadSource, sourceOptions);
      return this.ctx.effect(write, 'tools.threadSource()');
    }
  }

  return Object.assign(registry, { Provider: ToolsRegistryService });
}
