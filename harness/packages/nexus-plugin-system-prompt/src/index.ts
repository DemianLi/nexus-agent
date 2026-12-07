/**
 * 系統提示詞的身分與 persona：**部署方寫，模型讀**。
 *
 * ## 形狀
 *
 * 具名匯出 `name`／`inject`／`Config`／`manifest`（`contract: 'v2'`）／`plugin`／`apply`，**沒有 default**。相依是 `@nexus/sdk`、
 * `@nexus/system-prompt`（服務的定義）與 `zod`：**沒有一行 `@nexus/core`、`@nexus/cordis`**（決議 §3-4 第 17 條；lint 規則擋前者）。
 * 組合模式由內核掛（{@link plugin}）；single 與 CLI 由宿主經 {@link hostMount} 掛（`cordis-system-prompt.ts`）。
 *
 * - **提供一個服務**：`systemPrompt`（`@nexus/system-prompt` 1.2.0），登記內容在 {@link SystemPromptRegistrations}。
 *   **這一列的設定是服務自己的設定**：這個服務建好之後自己登記 {@link systemPromptSectionsOf} 的段。
 * - **宿主消費它，而且取的是快照**：宿主在組 thread 時 `assemble()` 一次，拿各段的原文，之後每次模型呼叫只代入變數、渲染成請求
 *   （`harness/apps/harness/src/system-prompt-middleware.ts`）。所以列卸載之後宿主手上的資料仍完整。
 *   前後綴**前置／附加**的渲染住在宿主那一側，不在這裡：渲染要訊息型別與 `wrapModelCall`，插件的 `src` 不 import `@nexus/core`，
 *   也不依賴 `langchain`。
 *
 * ## 嚴格插值，而且在掛載當下驗
 *
 * 部署方寫的文字（前後綴、領域包、組織設定）裡的 `{{variable}}` 是嚴格的：**未知的變數、註冊了卻沒有值的變數、寫壞的 `{{…}}`
 * 都拋**，不會把字面的 `{{…}}` 送給模型——一份寫壞的提示詞比一個大聲的失敗更糟。單獨一個 `{{` 而後面沒有 `}}`
 * 是普通的字；代入進去的值不會再被掃一次。
 *
 * **掛載當下驗語法與名字，值每次模型呼叫才取**：這一列自己登記 `model`、`cwd` 兩個名字，掛載當下先用一組
 * 空值把部署方寫的文字走一遍（{@link assertTemplatesValid}），寫壞的設定（`{{modle}}`、`{{a b}}`）當場拋 → 這一列掉 → 必掛 → 起不來。訊息是 `SystemPromptTemplateError`。
 * 我們的名字在掛載當下就全部知道，所以不必等到第一輪才全面失敗。
 * 值（`model`、`cwd`）是宿主每次呼叫交的：`model` 跟著那一步實際用的模型走。
 *
 * ## 為什麼是宿主那一顆 `wrapModelCall`，而且前綴前置、後綴附加
 *
 * 照 `@nexus/plugin-sandbox-policy` 的先例：`beforeModel` 是圖裡的一個節點，每輪多一格；這裡要做的只是改 system
 * prompt。前綴**前置**——基座與其他 plugin 都是往後 concat，前置是唯一讓它排在它們之前的做法。後綴**附加**，而
 * 「排最後」由宿主掛的 `registry.middleware.use(…, {last:true})` 保證：這顆 middleware 在 `wrapModelCall` 的鏈上排在所有
 * 會附加文字的 plugin 與子代理自帶的 middleware 之後（測試在 `@nexus/harness` 的 `system-prompt-persona.test.ts`，
 * 取模型請求那一層實際送出的文字）。`last` 是位置旗標，理由見 `@nexus/core` 的 `MiddlewarePlacement`。
 *
 * **子代理也走這裡**：`createDeepAgent` 的 `systemPrompt` 只送到 root，子代理只能靠 middleware 拿到部署 persona
 * 逐委派指定 persona 遮蔽它不在這一列的範圍。
 *
 * ## 登記：`{{cwd}}` 是工具收的位址，不是主機路徑
 *
 * 這一列登記了 `cwd`，部署者寫的文字可以引用它，出貨值不引用（`@nexus/system-prompt` 檔頭〈接縫的限制〉第 8 列）。
 *
 * 我們的檔案工具收的不是主機路徑：`/` 就是工作區根（有 `--workspace` 時），沒有時是基座的虛擬檔案系統，`/` 一樣是它的根。
 * 把主機路徑講給模型，等於給它一個工具收不下的位址（`@nexus/plugin-sandbox-policy` 檔頭記過，用到檔案工具的 30 輪
 * 裡 23 輪照著那個字串用了主機路徑）。所以宿主交進來的 `cwd` 是 `/`：工具的位址空間裡的根。
 *
 * @module
 */

import { injectOf } from '@nexus/sdk';
import { defineManifestV2, definePluginV2, defineProvide } from '@nexus/sdk/v2';
import {
  assertSectionRegistrable,
  interpolateStrict,
  SECTION_ORDERS,
  SYSTEM_PROMPT_MIDDLEWARE_NAME,
  SYSTEM_PROMPT_SECTION_NAMES,
  SYSTEM_PROMPT_VARIABLE_NAMES,
  SystemPromptTemplateError,
  systemPromptToken,
  VARIABLE_NAME,
} from '@nexus/system-prompt';
import type {
  PromptSection,
  SystemPrompt,
  SystemPromptAssembly,
  SystemPromptVariables,
} from '@nexus/system-prompt';
import { z } from 'zod';

import { renderCorePrompt } from './core-prompt.js';

export {
  interpolateStrict,
  SYSTEM_PROMPT_MIDDLEWARE_NAME,
  SYSTEM_PROMPT_SECTION_NAMES,
  SYSTEM_PROMPT_VARIABLE_NAMES,
  SystemPromptTemplateError,
};
export type { SystemPromptVariables };
export { CORE_PROMPT_TEMPLATE, renderCorePrompt } from './core-prompt.js';

/**
 * 身分句。**寫死在這裡，不是設定**：部署方想換說法，
 * 用 `personaPrefix`；想拿掉，用 `includeHarnessIdentity: false`。
 */
export const HARNESS_IDENTITY_SENTENCE = 'You are an AI agent powered by nexus-agent.';

export const systemPromptConfigSchema = z.strictObject({
  includeHarnessIdentity: z
    .boolean()
    .default(true)
    .describe('最前面是否放一句 "You are an AI agent powered by nexus-agent."；開 core 時不放。'),
  personaPrefix: z
    .string()
    .default('')
    .describe('身分句之後、其餘提示詞之前的一段。可以用 {{model}}、{{cwd}}。'),
  personaSuffix: z
    .string()
    .default('')
    .describe('整份系統提示詞的最後一段。可以用 {{model}}、{{cwd}}。'),
  core: z
    .boolean()
    .default(false)
    .describe('是否放上核心系統提示詞（規則、優先順序、自主層級、輸出）。'),
  agentName: z
    .string()
    .default('the internal chatbot assistant')
    .describe('核心提示詞裡的助理名稱。只在 core 開著時用到。'),
  organizationName: z
    .string()
    .default('an enterprise')
    .describe('核心提示詞裡的組織名稱。只在 core 開著時用到。'),
  domainPack: z
    .string()
    .default('')
    .describe(
      '行業規則（領域包）原文，建議 1,500 token 內；空字串即沒有。可以用 {{model}}、{{cwd}}。',
    ),
  tenantConfig: z
    .string()
    .default('')
    .describe('組織自己的設定原文；空字串即沒有。可以用 {{model}}、{{cwd}}。'),
});

/** 驗過的設定。 */
export type SystemPromptConfig = z.infer<typeof systemPromptConfigSchema>;

/** 工廠收的東西：schema 的輸入面。 */
export type SystemPromptPluginOptions = z.input<typeof systemPromptConfigSchema>;

const BLOCK_SECTIONS = {
  core: { name: 'harness:core', order: -500 },
  domainPack: { name: 'deployment:domain-pack', order: -400, tag: 'domain_pack' },
  tenantConfig: { name: 'deployment:tenant-config', order: -300, tag: 'tenant_config' },
} as const;

function organizationBlock(field: 'domainPack' | 'tenantConfig', raw: string): PromptSection[] {
  const body = raw.trim();
  if (body === '') return [];
  const { name, order, tag } = BLOCK_SECTIONS[field];
  return [{ name, order, text: `<${tag}>\n${body}\n</${tag}>` }];
}

/**
 * 設定對應的段：身分句（`includeHarnessIdentity` 開著且沒開 `core`）、核心（開 `core`）、領域包與組織設定（有內容），然後是前綴、後綴。**前後綴是空字串也登記**
 * （渲染時空的不佔位）。
 *
 * @param config - 驗過的設定。
 * @returns 依 order 排好的段。
 */
export function systemPromptSectionsOf(config: SystemPromptConfig): readonly PromptSection[] {
  return [
    ...(config.includeHarnessIdentity && !config.core
      ? [
          {
            name: SYSTEM_PROMPT_SECTION_NAMES.identity,
            order: SECTION_ORDERS.HARNESS_IDENTITY,
            text: HARNESS_IDENTITY_SENTENCE,
          },
        ]
      : []),
    ...(config.core
      ? [
          {
            ...BLOCK_SECTIONS.core,
            text: renderCorePrompt(config.agentName, config.organizationName),
          },
        ]
      : []),
    ...organizationBlock('domainPack', config.domainPack),
    ...organizationBlock('tenantConfig', config.tenantConfig),
    {
      name: SYSTEM_PROMPT_SECTION_NAMES.prefix,
      order: SECTION_ORDERS.DEPLOYMENT_PERSONA_PREFIX,
      text: config.personaPrefix,
    },
    {
      name: SYSTEM_PROMPT_SECTION_NAMES.suffix,
      order: SECTION_ORDERS.DEPLOYMENT_PERSONA_SUFFIX,
      text: config.personaSuffix,
    },
  ];
}

/**
 * 掛載當下驗部署方寫的文字的語法與名字：用一組空值走一遍 {@link interpolateStrict}，寫壞的 `{{…}}`、不合法的名字、不是已登記變數的名字都拋
 * {@link SystemPromptTemplateError}，訊息指名是哪一格與哪個變數。值不在這裡驗：每次模型呼叫才取。
 *
 * @param config - 驗過的設定。
 * @param names - 已登記的變數名字，依登記順序。
 * @throws {SystemPromptTemplateError} 某一格的插值壞了，或開著 `core` 而 `agentName`、`organizationName` 含 `{{`。
 */
export function assertTemplatesValid(config: SystemPromptConfig, names: readonly string[]): void {
  const blank = Object.fromEntries(names.map((variable) => [variable, '']));
  const fields = ['personaPrefix', 'personaSuffix', 'domainPack', 'tenantConfig'] as const;
  for (const field of fields) interpolateStrict(config[field], blank, field);
  if (!config.core) return;
  for (const field of ['agentName', 'organizationName'] as const) {
    if (config[field].includes('{{')) {
      throw new SystemPromptTemplateError(`system-prompt 的 ${field} 不能含 "{{"`);
    }
  }
}

/** 插件在樹上的列用的名字（`ctx.fiber.runtime.name`，錯誤訊息、log 與相容層清單用）。 */
export const name = 'system-prompt';

/** 沒有要的服務：這一列是提供者，不消費別的接縫。 */
export const inject = injectOf();

/** 設定的 schema，與 {@link manifest}.config 是同一個物件（一致性套件比對）。 */
export const Config = systemPromptConfigSchema;

const provided = defineProvide<SystemPrompt>()(systemPromptToken.name, systemPromptToken.version);

export const manifest = defineManifestV2({
  id: 'system-prompt',
  version: '1.0.0',
  owner: '平台團隊',
  contract: 'v2',
  provides: [provided],
  consumes: [],
  config: systemPromptConfigSchema,
  // 換程式碼要重啟行程；設定一改，下一條 thread 看到新的前後綴，開著的不動（決議 §3-2 第 6 條）。
  reload: { code: 'restart', config: 'next-thread' },
  capabilities: [],
});

/** 宿主認得本模組、換成樹上那一份的記號。 */
export const hostMount = Symbol.for('nexus.host-mount.system-prompt');

/**
 * 一份 `systemPrompt` 的登記內容，**狀態活在實例裡**（兩列各掛一次各算各的；不是模組層級）。方法是自己的屬性，解構出去照樣能呼叫。
 */
export class SystemPromptRegistrations {
  readonly #sections: PromptSection[] = [];
  readonly #variables: string[] = [];

  /** 現在就驗這一段（不合當場拋），回傳的函式才寫進登記處；同名在寫的時候拋。 */
  readonly prepareSection = (section: PromptSection): (() => () => void) => {
    assertSectionRegistrable(section);
    const entry: PromptSection = { name: section.name, order: section.order, text: section.text };
    return () => {
      if (this.#sections.some((existing) => existing.name === entry.name)) {
        throw new Error(`systemPrompt 的段 ${entry.name} 已經登記過，不能再登記同名的段`);
      }
      this.#sections.push(entry);
      return () => {
        const index = this.#sections.indexOf(entry);
        if (index >= 0) this.#sections.splice(index, 1);
      };
    };
  };

  /** 現在就驗名字（不合當場拋），回傳的函式才寫進登記處；同名在寫的時候拋。 */
  readonly prepareVariable = (variableName: string): (() => () => void) => {
    if (typeof variableName !== 'string' || !VARIABLE_NAME.test(variableName)) {
      throw new TypeError(
        `systemPrompt.variable() 的名字 "${String(variableName)}" 不合規則：要符合 ${String(VARIABLE_NAME)}`,
      );
    }
    return () => {
      if (this.#variables.includes(variableName)) {
        throw new Error(`systemPrompt 的變數 ${variableName} 已經登記過，不能再登記同名的變數`);
      }
      this.#variables.push(variableName);
      return () => {
        const index = this.#variables.indexOf(variableName);
        if (index >= 0) this.#variables.splice(index, 1);
      };
    };
  };

  /** 快照：段依 order 排好。登記撤掉之後再呼叫得到空的。 */
  readonly assemble = (): SystemPromptAssembly => ({
    sections: [...this.#sections]
      .sort((left, right) => left.order - right.order)
      .map((s) => ({ ...s })),
    variables: [...this.#variables],
  });

  /** 目前登記的段與變數名的總數。 */
  readonly registrations = (): number => this.#sections.length + this.#variables.length;
}

/**
 * 組合模式的掛法：內核掛這一列，`apply` 驗設定裡的模板、登記 `model`、`cwd` 與設定對應的段，回傳 `systemPrompt` 服務。
 * single 與 CLI 不走這裡，經 {@link hostMount} 由宿主的 `cordis-system-prompt.ts` 掛。
 */
export const plugin = definePluginV2({
  manifest,
  apply(_handles, config) {
    assertTemplatesValid(config, SYSTEM_PROMPT_VARIABLE_NAMES);
    const registrations = new SystemPromptRegistrations();
    const service: SystemPrompt = {
      section: (section) => registrations.prepareSection(section)(),
      variable: (variableName) => registrations.prepareVariable(variableName)(),
      assemble: async () => registrations.assemble(),
    };
    for (const variable of SYSTEM_PROMPT_VARIABLE_NAMES) service.variable(variable);
    for (const section of systemPromptSectionsOf(config)) service.section(section);
    return { [systemPromptToken.name]: service };
  },
});

export const apply = plugin.apply;
