/**
 * 工具登記處的**邏輯**（三角色紀律的提供者那一角，決議 §3-4 第 16 條；#1416 PR 2）。不依 Cordis：包成樹上服務的那一層在
 * `harness/apps/harness` 的 `cordis-registries.ts`（#3622）。
 *
 * 跟定義（`./index.ts`）分在兩個入口：消費者插件只 import 定義，不 import 這裡（測試要量真的登記內容時除外）。
 *
 * ## 行程級、一列
 *
 * 一棵樹只掛一列提供者，登記處是行程級的：每顆消費者經 `ctx.tools.register(tool)` 登記，登記是 effect，消費者那一列
 * 卸載時登記處自己撤掉。**宿主**（`harness/apps/harness`）經 {@link ToolRegistrations.entries} 讀每一筆登記連同登記者那一列的
 * id，把工具折進每條 thread 的組裝；那一面不在 {@link ToolRegistry} 的契約裡，消費者看不到。
 *
 * @module
 */

import type { StructuredToolInterface } from '@langchain/core/tools';

import type {
  NexusTool,
  ToolGateListener,
  ToolGateRuleSet,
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
  /** 宣告要讀的宿主服務名，已經過 {@link ToolRegistrationsOptions.authorizeThreadServices}；沒宣告是空陣列。 */
  readonly services: readonly string[];
  readonly source: string;
}

/** {@link ToolRegistrations} 的選項。 */
export interface ToolRegistrationsOptions {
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

/** 登記處本體：狀態活在實例裡。方法是自己的屬性，解構出去照樣能呼叫。 */
export class ToolRegistrations {
  readonly #items: ToolEntry[] = [];
  readonly #gates: ToolGateEntry[] = [];
  readonly #results: ToolResultEntry[] = [];
  readonly #threadSources: ToolThreadSourceEntry[] = [];
  readonly #options: ToolRegistrationsOptions;

  constructor(options: ToolRegistrationsOptions = {}) {
    this.#options = options;
  }

  /** 登記一個工具：`source` 由呼叫端指名。同一個工具名已經有人登記就拋。回收回這一筆的函式。 */
  readonly adopt = (
    source: string,
    tool: NexusTool | StructuredToolInterface,
    options?: ToolRegisterOptions,
  ): (() => void) => {
    const existing = this.#items.find((item) => item.tool.name === tool.name);
    if (existing !== undefined) {
      throw new Error(
        `工具名 ${tool.name} 已經由 ${existing.source} 登記，${source} 不能再登記同名的工具`,
      );
    }
    return append(this.#items, { tool, source, ...(options !== undefined && { options }) });
  };

  /** 登記一位核准閘門。回收回這一筆的函式。 */
  readonly adoptGate = (source: string, gate: ToolGate): (() => void) =>
    append<ToolGateEntry>(this.#gates, { ...gate, source });

  /** 登記一位 `tools/result` 觀察者。回收回這一筆的函式。 */
  readonly adoptResult = (source: string, listener: ToolResultListener): (() => void) =>
    append(this.#results, { listener, source });

  /** 現在就判服務授權（沒授權當場拋），回傳的函式才寫進登記處。 */
  readonly prepareThreadSource = (
    source: string,
    threadSource: ToolThreadSource,
    sourceOptions?: ToolThreadSourceOptions,
  ): (() => () => void) => {
    const services = [...new Set(sourceOptions?.services ?? [])];
    if (services.length > 0) {
      const denied = this.#options.authorizeThreadServices?.(source, services) ?? services;
      if (denied.length > 0) {
        throw new Error(
          `${source} 宣告要讀的宿主服務 ${denied.join('、')} 沒有授權給這顆插件，tools.threadSource() 不收`,
        );
      }
    }
    return () => append(this.#threadSources, { threadSource, services, source });
  };

  /** 判服務授權並登記一個逐條 thread 的工具來源。回收回這一筆的函式。 */
  readonly adoptThreadSource = (
    source: string,
    threadSource: ToolThreadSource,
    options?: ToolThreadSourceOptions,
  ): (() => void) => this.prepareThreadSource(source, threadSource, options)();

  readonly list = (): readonly (NexusTool | StructuredToolInterface)[] =>
    this.#items.map((item) => item.tool);

  readonly concludeTurn = (toolName: string): void => {
    this.#options.concludeTurn?.(toolName);
  };

  /** 目前每一筆登記，依登記順序；快照。 */
  readonly entries = (): readonly ToolEntry[] => [...this.#items];

  /** 目前每一位核准閘門 listener，依登記順序；快照（#1466）。宿主把登記者是某一列的那幾位折進那一條 thread 的 `registry.approvals`。 */
  readonly gates = (): readonly ToolGateEntry[] => [...this.#gates];

  /** 目前每一位 `tools/result` 觀察者，依登記順序；快照（#1469）。宿主把登記者是某一列的那幾位折進那一條 thread 的 `registry.events`。 */
  readonly resultListeners = (): readonly ToolResultEntry[] => [...this.#results];

  /** 目前每一個逐條 thread 的工具來源，依登記順序；快照（#2533）。宿主在組 thread 時叫登記者是那一列的那幾個。 */
  readonly threadSources = (): readonly ToolThreadSourceEntry[] => [...this.#threadSources];
}

/** 推進清單，回只撤這一筆的函式。 */
function append<T>(list: T[], entry: T): () => void {
  list.push(entry);
  return () => {
    const index = list.indexOf(entry);
    if (index >= 0) list.splice(index, 1);
  };
}
