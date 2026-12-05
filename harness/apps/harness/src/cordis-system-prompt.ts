/**
 * `system-prompt` 那一列在 Cordis 樹上的樣子（#3622）：邏輯在 `@nexus/plugin-system-prompt`，不依 Cordis；這裡把它包成
 * `systemPrompt` 服務與函式插件。宿主載入那個套件時換成 {@link treeModule}（{@link asTreeModule}），所以清單上的列名、設定與
 * manifest 照舊。只給單進程與 CLI 的樹用，隨 #3469、#3470 一起刪。
 *
 * @module
 */

import type { Context } from '@nexus/cordis';
import * as definition from '@nexus/plugin-system-prompt';
import type { SystemPromptConfig } from '@nexus/plugin-system-prompt';
import { ContractService } from '@nexus/sdk';
import { SYSTEM_PROMPT_VARIABLE_NAMES, systemPromptToken } from '@nexus/system-prompt';
import type { PromptSection, SystemPrompt, SystemPromptAssembly } from '@nexus/system-prompt';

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
 * @param ctx - 這一列的 Cordis context。
 */
export function createSystemPromptService(ctx: Context): SystemPromptServiceHandle {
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
 * 掛上身分與 persona。{@link apply} 就是它；回傳 handle 是為了一致性套件量登記筆數。
 *
 * 順序：**先驗再建**。設定的文字寫壞時，服務根本沒建起來（沒有任何東西需要撤）。
 *
 * @param ctx - 這一列的 Cordis context。
 * @param config - 驗過的設定。
 * @throws {SystemPromptTemplateError} 見 `assertTemplatesValid`。
 */
export function mount(ctx: Context, config: SystemPromptConfig): SystemPromptServiceHandle {
  definition.assertTemplatesValid(config, SYSTEM_PROMPT_VARIABLE_NAMES);
  const handle = createSystemPromptService(ctx);
  for (const variable of SYSTEM_PROMPT_VARIABLE_NAMES) handle.service.variable(variable);
  for (const section of definition.systemPromptSectionsOf(config)) handle.service.section(section);
  return handle;
}

/**
 * 掛上身分與 persona：提供 `systemPrompt` 服務，自己登記 `model`、`cwd` 兩個變數名與設定對應的段。
 *
 * **每次掛載才有的狀態一律活在這裡**：設定是這一次掛載的，服務建在 `apply` 裡。
 *
 * **單一佔位，重名當場拋**：同名服務由 Cordis 在 `provide` 當場拋，後掛的那一列掉在 `apply`。
 *
 * @param ctx - 這一列的 Cordis context。
 * @param config - 驗過的設定。
 */
export function apply(ctx: Context, config: SystemPromptConfig): void {
  mount(ctx, config);
}

/** 樹上那一份：定義套件的 `name`／`inject`／`Config`／`manifest`，加上這裡的 `apply`。 */
export const treeModule = {
  name: definition.name,
  inject: definition.inject,
  Config: definition.Config,
  manifest: definition.manifest,
  apply,
};

/**
 * 載入到的模組命名空間換成樹上要掛的那一份；認的是定義套件的 `hostMount` 記號，其餘原樣交回。
 *
 * @param namespace - `import()` 得到的命名空間。
 */
export function asTreeModule(namespace: unknown): unknown {
  if (typeof namespace !== 'object' || namespace === null) return namespace;
  const marker = (namespace as { hostMount?: unknown }).hostMount;
  return marker === definition.hostMount ? treeModule : namespace;
}
