import type { Context } from '@nexus/cordis';
import type * as Definition from '@nexus/plugin-system-prompt';
import type { SystemPromptConfig } from '@nexus/plugin-system-prompt';
import { ContractService } from '@nexus/sdk';
import { SYSTEM_PROMPT_VARIABLE_NAMES, systemPromptToken } from '@nexus/system-prompt';
import type { PromptSection, SystemPrompt, SystemPromptAssembly } from '@nexus/system-prompt';

/** 載入到的 `@nexus/plugin-system-prompt` 命名空間。宿主不 import 插件的值，邏輯一律從這裡取。 */
export type SystemPromptDefinition = typeof Definition;

/** 與定義套件的 `hostMount` 同一個全域符號。 */
const HOST_MOUNT = Symbol.for('nexus.host-mount.system-prompt');

/** {@link createSystemPromptService} 的回傳：服務，與登記筆數（一致性套件的 `residue` 用）。 */
export interface SystemPromptServiceHandle {
  readonly service: SystemPrompt;
  /** 目前登記的段與變數名的總數。 */
  registrations(): number;
}

/**
 * 造一份 `systemPrompt` 服務。
 *
 * 方法是**原型上的方法、本體在閉包變數**，不用 `#私有欄位`：宿主取到的是 traceable proxy，方法在 proxy 的 shadow 上執行，
 * 私有欄位在那個 receiver 上會拋。`section()`／`variable()` 用 `this.ctx.effect`，`this.ctx` 追蹤到呼叫者，所以登記隨**登記者
 * 那一列**撤；`assemble()` 一律不碰 `this.ctx`：列卸載之後宿主手上那份資料仍完整。
 *
 * @param definition - 載入到的定義套件。
 * @param ctx - 這一列的 Cordis context。
 */
export function createSystemPromptService(
  definition: SystemPromptDefinition,
  ctx: Context,
): SystemPromptServiceHandle {
  const registrations = new definition.SystemPromptRegistrations();

  class SystemPromptService extends ContractService<SystemPrompt> implements SystemPrompt {
    constructor() {
      super(ctx, systemPromptToken);
    }

    section(section: PromptSection): () => void {
      const write = registrations.prepareSection(section);
      return this.ctx.effect(write, 'systemPrompt.section()');
    }

    variable(variableName: string): () => void {
      const write = registrations.prepareVariable(variableName);
      return this.ctx.effect(write, 'systemPrompt.variable()');
    }

    async assemble(): Promise<SystemPromptAssembly> {
      return registrations.assemble();
    }
  }

  return { service: new SystemPromptService(), registrations: registrations.registrations };
}

/**
 * 掛上身分與 persona：提供 `systemPrompt` 服務，自己登記 `model`、`cwd` 兩個變數名與設定對應的段。
 *
 * **單一佔位，重名當場拋**：同名服務由 Cordis 在 `provide` 當場拋，後掛的那一列掉在 `apply`。
 *
 * @param definition - 載入到的定義套件。
 * @param ctx - 這一列的 Cordis context。
 * @param config - 驗過的設定。
 * @throws {SystemPromptTemplateError} 見 `assertTemplatesValid`。
 */
export function mount(
  definition: SystemPromptDefinition,
  ctx: Context,
  config: SystemPromptConfig,
): SystemPromptServiceHandle {
  definition.assertTemplatesValid(config, SYSTEM_PROMPT_VARIABLE_NAMES);
  const handle = createSystemPromptService(definition, ctx);
  for (const variable of SYSTEM_PROMPT_VARIABLE_NAMES) handle.service.variable(variable);
  for (const section of definition.systemPromptSectionsOf(config)) handle.service.section(section);
  return handle;
}

function treeModuleOf(definition: SystemPromptDefinition) {
  return {
    name: definition.name,
    inject: definition.inject,
    Config: definition.Config,
    manifest: definition.manifest,
    apply(ctx: Context, config: SystemPromptConfig): void {
      mount(definition, ctx, config);
    },
  };
}

export type SystemPromptTreeModule = ReturnType<typeof treeModuleOf>;

const treeModules = new WeakMap<object, SystemPromptTreeModule>();
const adapted = new WeakSet<object>();

export function asTreeModule(namespace: unknown): unknown {
  if (typeof namespace !== 'object' || namespace === null) return namespace;
  if ((namespace as { hostMount?: unknown }).hostMount !== HOST_MOUNT) return namespace;
  let tree = treeModules.get(namespace);
  if (tree === undefined) {
    tree = treeModuleOf(namespace as SystemPromptDefinition);
    treeModules.set(namespace, tree);
    adapted.add(tree);
  }
  return tree;
}

/** `value` 是不是 {@link asTreeModule} 換出來的那一份。 */
export function isTreeModule(value: unknown): boolean {
  return typeof value === 'object' && value !== null && adapted.has(value);
}
