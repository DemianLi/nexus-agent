/**
 * 工具登記處的**提供者**（三角色紀律的提供者那一角，決議 §3-4 第 16 條；#1416 PR 2）。
 *
 * 跟定義（`./index.ts`）分在兩個入口：消費者只 import `@nexus/tools`，永遠不 import 這裡。提供者放在同一個套件而不是
 * 另開一個，理由是它的測試要被每一顆消費者的一致性套件重用（`checkConformance` 的 `providers`）：消費者把
 * `@nexus/tools/provider` 當 devDependency，CI 改了消費者就跑得到真的提供者。
 *
 * ## 行程級、一列
 *
 * 一棵樹只掛一列提供者，登記處是行程級的：每顆消費者經 `ctx.tools.register(tool)` 登記，登記是 effect，消費者那一列
 * 卸載時登記處自己撤掉。**宿主**（`harness/apps/harness`）經 {@link ToolsProviderHandle.entries} 讀每一筆登記連同登記者那一列的
 * id，把工具折進每條 thread 的組裝；那一面不在 {@link ToolRegistry} 的契約裡，消費者看不到。
 *
 * @module
 */

import type { StructuredToolInterface } from '@langchain/core/tools';
import type { Context } from '@nexus/cordis';
import { ContractService } from '@nexus/sdk';

import { toolsToken } from './index.js';
import type {
  NexusTool,
  ToolGateListener,
  ToolGateRuleSet,
  ToolRegistry,
  ToolRegisterOptions,
  ToolResultListener,
  ToolThreadSource,
  ToolThreadSourceOptions,
} from './index.js';

/** 一筆登記：工具、登記它的那一列（Cordis 的列 id；沒有列就是插件名），與登記時帶的選項（#1458）。 */
export interface ToolEntry {
  readonly tool: NexusTool | StructuredToolInterface;
  readonly source: string;
  /** 登記時帶的選項；沒帶就是 `undefined`（不是空物件）。宿主折進每條 thread 的組裝時一起交出去。 */
  readonly options?: ToolRegisterOptions;
}

/** 一位核准閘門的本體：函式（#1466），或宣告式的規則（#2572）。 */
export type ToolGate =
  | { readonly listener: ToolGateListener; readonly ruleSet?: never }
  | { readonly ruleSet: ToolGateRuleSet; readonly listener?: never };

/** 一位核准閘門的登記：閘門與登記它的那一列。兩種閘門在同一份清單裡，照登記順序。 */
export type ToolGateEntry = ToolGate & { readonly source: string };

/** 一位 `tools/result` 觀察者的登記（#1469）：listener 與登記它的那一列。 */
export interface ToolResultEntry {
  readonly listener: ToolResultListener;
  readonly source: string;
}

/** 一個逐條 thread 的工具來源的登記（#2533）：來源、它宣告要讀的宿主服務，與登記它的那一列。 */
export interface ToolThreadSourceEntry {
  readonly threadSource: ToolThreadSource;
  /** 宣告要讀的宿主服務名，已經過 {@link ToolsProviderOptions.authorizeThreadServices}；沒宣告是空陣列。 */
  readonly services: readonly string[];
  readonly source: string;
}

/** {@link createToolsProvider} 的回傳：交給 Loader 當內建插件的類別，與讀登記內容的那一面。 */
export interface ToolsProviderHandle {
  /** 掛進 Loader 的 `builtins`（或 `ctx.plugin`）的那個服務類別。每次 {@link createToolsProvider} 的狀態都是新的。 */
  readonly Provider: new (ctx: Context) => ToolRegistry;
  /**
   * 不經 Cordis 的 `ctx.tools.register` 登記一個工具：`source` 由呼叫端指名（Cordis 路上是登記者那一列的 id）。同一個工具名已經有人登記就拋，
   * 規則與 `register` 相同。回收回這一筆的函式。
   */
  adopt(
    source: string,
    tool: NexusTool | StructuredToolInterface,
    options?: ToolRegisterOptions,
  ): () => void;
  /** 不經 Cordis 的 `ctx.tools.gate`／`gateRules` 登記一位核准閘門：`source` 由呼叫端指名。回收回這一筆的函式。 */
  adoptGate(source: string, gate: ToolGate): () => void;
  /** 不經 Cordis 的 `ctx.tools.onResult` 登記一位 `tools/result` 觀察者：`source` 由呼叫端指名。回收回這一筆的函式。 */
  adoptResult(source: string, listener: ToolResultListener): () => void;
  /**
   * 不經 Cordis 的 `ctx.tools.threadSource` 登記一個逐條 thread 的工具來源：`source` 由呼叫端指名。服務授權與 `threadSource` 同一條
   * 規則，沒授權就拋。回收回這一筆的函式。
   */
  adoptThreadSource(
    source: string,
    threadSource: ToolThreadSource,
    options?: ToolThreadSourceOptions,
  ): () => void;
  /** 目前每一筆登記，依登記順序；快照。 */
  entries(): readonly ToolEntry[];
  /** 目前每一位核准閘門 listener，依登記順序；快照（#1466）。宿主把登記者是某一列的那幾位折進那一條 thread 的 `registry.approvals`。 */
  gates(): readonly ToolGateEntry[];
  /** 目前每一位 `tools/result` 觀察者，依登記順序；快照（#1469）。宿主把登記者是某一列的那幾位折進那一條 thread 的 `registry.events`。 */
  resultListeners(): readonly ToolResultEntry[];
  /** 目前每一個逐條 thread 的工具來源，依登記順序；快照（#2533）。宿主在組 thread 時叫登記者是那一列的那幾個。 */
  threadSources(): readonly ToolThreadSourceEntry[];
}

/** {@link createToolsProvider} 的選項。 */
export interface ToolsProviderOptions {
  /**
   * `tools.concludeTurn(toolName)` 要委派給的實作（契約 `1.4.0`，#1607）：宿主傳 `@nexus/core` 的 `concludeTurn`。
   * 定義套件不相依 core，所以由宿主注入；沒給就是什麼都不做。
   */
  readonly concludeTurn?: (toolName: string) => void;
  /**
   * `tools.threadSource` 宣告的宿主服務能不能給登記的那一列（#2533）：回不授權的那幾個名字，空陣列是全部授權。宿主據自己的授權表
   * 判斷；沒給就是一個都不授權，宣告了任何服務的登記都拋。
   */
  readonly authorizeThreadServices?: (
    source: string,
    services: readonly string[],
  ) => readonly string[];
}

/** 造一個提供者。登記處的狀態活在回傳的 handle 裡，不在模組層級。 */
export function createToolsProvider(options: ToolsProviderOptions = {}): ToolsProviderHandle {
  const items: ToolEntry[] = [];
  const gateItems: ToolGateEntry[] = [];
  const resultItems: ToolResultEntry[] = [];
  const threadSourceItems: ToolThreadSourceEntry[] = [];

  function add(
    source: string,
    tool: NexusTool | StructuredToolInterface,
    options?: ToolRegisterOptions,
  ): () => void {
    const existing = items.find((item) => item.tool.name === tool.name);
    if (existing !== undefined) {
      throw new Error(
        `工具名 ${tool.name} 已經由 ${existing.source} 登記，${source} 不能再登記同名的工具`,
      );
    }
    const entry: ToolEntry = { tool, source, ...(options !== undefined && { options }) };
    items.push(entry);
    return () => {
      const index = items.indexOf(entry);
      if (index >= 0) items.splice(index, 1);
    };
  }

  function addGate(source: string, gate: ToolGate): () => void {
    const entry: ToolGateEntry = { ...gate, source };
    gateItems.push(entry);
    return () => {
      const index = gateItems.indexOf(entry);
      if (index >= 0) gateItems.splice(index, 1);
    };
  }

  function addResult(source: string, listener: ToolResultListener): () => void {
    const entry: ToolResultEntry = { listener, source };
    resultItems.push(entry);
    return () => {
      const index = resultItems.indexOf(entry);
      if (index >= 0) resultItems.splice(index, 1);
    };
  }

  function addThreadSource(
    source: string,
    threadSource: ToolThreadSource,
    sourceOptions?: ToolThreadSourceOptions,
  ): () => () => void {
    const services = [...new Set(sourceOptions?.services ?? [])];
    if (services.length > 0) {
      const denied = options.authorizeThreadServices?.(source, services) ?? services;
      if (denied.length > 0) {
        throw new Error(
          `${source} 宣告要讀的宿主服務 ${denied.join('、')} 沒有授權給這顆插件，tools.threadSource() 不收`,
        );
      }
    }
    return () => {
      const entry: ToolThreadSourceEntry = { threadSource, services, source };
      threadSourceItems.push(entry);
      return () => {
        const index = threadSourceItems.indexOf(entry);
        if (index >= 0) threadSourceItems.splice(index, 1);
      };
    };
  }

  class ToolsRegistryService extends ContractService<ToolRegistry> implements ToolRegistry {
    constructor(ctx: Context) {
      super(ctx, toolsToken);
    }

    register(tool: NexusTool | StructuredToolInterface, options?: ToolRegisterOptions): () => void {
      // `this.ctx` 追蹤到呼叫者（消費者）：登記者那一列的 id 取自它。
      const caller = this.ctx.fiber;
      const source = caller.entry?.id ?? caller.runtime?.name ?? '(未知)';
      return this.ctx.effect(() => add(source, tool, options), 'tools.register()');
    }

    list(): readonly (NexusTool | StructuredToolInterface)[] {
      return items.map((item) => item.tool);
    }

    gate(listener: ToolGateListener): () => void {
      const caller = this.ctx.fiber;
      const source = caller.entry?.id ?? caller.runtime?.name ?? '(未知)';
      return this.ctx.effect(() => addGate(source, { listener }), 'tools.gate()');
    }

    gateRules(set: ToolGateRuleSet): () => void {
      const caller = this.ctx.fiber;
      const source = caller.entry?.id ?? caller.runtime?.name ?? '(未知)';
      const ruleSet = structuredClone(set);
      return this.ctx.effect(() => addGate(source, { ruleSet }), 'tools.gateRules()');
    }

    onResult(listener: ToolResultListener): () => void {
      const caller = this.ctx.fiber;
      const source = caller.entry?.id ?? caller.runtime?.name ?? '(未知)';
      return this.ctx.effect(() => addResult(source, listener), 'tools.onResult()');
    }

    concludeTurn(toolName: string): void {
      options.concludeTurn?.(toolName);
    }

    threadSource(
      threadSource: ToolThreadSource,
      sourceOptions?: ToolThreadSourceOptions,
    ): () => void {
      const caller = this.ctx.fiber;
      const source = caller.entry?.id ?? caller.runtime?.name ?? '(未知)';
      return this.ctx.effect(
        addThreadSource(source, threadSource, sourceOptions),
        'tools.threadSource()',
      );
    }
  }

  return {
    Provider: ToolsRegistryService,
    adopt: add,
    adoptGate: addGate,
    adoptResult: addResult,
    adoptThreadSource: (source, threadSource, sourceOptions) =>
      addThreadSource(source, threadSource, sourceOptions)(),
    entries: () => [...items],
    gates: () => [...gateItems],
    resultListeners: () => [...resultItems],
    threadSources: () => [...threadSourceItems],
  };
}
