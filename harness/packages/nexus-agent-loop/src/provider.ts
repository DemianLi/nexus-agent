/**
 * agent loop 登記處的**邏輯**（三角色紀律的提供者那一角，決議 §3-4 第 16 條；#1474）。不依 Cordis：包成樹上服務的那一層在
 * `harness/apps/harness` 的 `cordis-registries.ts`（#3622）。
 *
 * 跟定義（`./index.ts`）分在兩個入口：消費者插件只 import 定義，不 import 這裡（測試要量真的登記內容時除外）。
 *
 * ## 行程級、一列；只收 listener，不建 middleware
 *
 * 一棵樹只掛一列提供者。每顆消費者經 `ctx.agentLoop.preStep(name, listener)` 登記，登記是 effect，消費者那一列卸載時登記處自己撤掉。
 * **宿主**（`harness/apps/harness`）經 {@link AgentLoopRegistry.preSteps} 讀每一位 listener 連同登記者那一列的 id，把登記者是某一列的
 * 那幾位建成 middleware、折進每條 thread 的 `registry.middleware`；那一面不在 {@link AgentLoop} 的契約裡，消費者看不到。
 * 建 middleware 要 core 的 `applySummaryCutoff` 等與 langchain 的 `createMiddleware`，定義套件不寫這種實作。
 *
 * ## 重名
 *
 * 名字是 middleware 的名字，也是日誌 `source.plugin`：同一個登記處內重名當場拋，後登記的那一列掉在 `apply` 階段。
 * 同一列改設定重掛不會被自己舊的那一份判成重名：卸載的 effect 先撤掉舊的登記，新的才掛上。
 *
 * @module
 */

import type { PreStepListener } from './index.js';

/** 一位 `agent/pre-step` listener 的登記：名字、listener，與登記它的那一列。 */
export interface PreStepEntry {
  /** 登記時給的名字：middleware 的名字，也是日誌 `source.plugin`。 */
  readonly name: string;
  readonly listener: PreStepListener;
  /** 登記者那一列的 id（Cordis 的列 id；沒有列就是插件名）。 */
  readonly source: string;
}

/** 登記處本體：狀態活在實例裡。方法是自己的屬性，解構出去照樣能呼叫。 */
export class AgentLoopRegistry {
  readonly #items: PreStepEntry[] = [];

  /**
   * 登記一位 listener：`source` 由呼叫端指名。同名已經有人登記就拋。
   *
   * @returns 收回這一筆的函式。
   */
  readonly adopt = (source: string, name: string, listener: PreStepListener): (() => void) => {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new Error(
        `${source} 登記 agent/pre-step listener 時沒有給名字：名字是 middleware 的名字，不能是空的`,
      );
    }
    const existing = this.#items.find((item) => item.name === name);
    if (existing !== undefined) {
      throw new Error(
        `agent/pre-step listener 名 ${name} 已經由 ${existing.source} 登記，${source} 不能再登記同名的 listener`,
      );
    }
    const entry: PreStepEntry = { name, listener, source };
    this.#items.push(entry);
    return () => {
      const index = this.#items.indexOf(entry);
      if (index >= 0) this.#items.splice(index, 1);
    };
  };

  /** 目前每一位 `agent/pre-step` listener，依登記順序；快照。宿主把登記者是某一列的那幾位建成 middleware、折進那一條 thread。 */
  readonly preSteps = (): readonly PreStepEntry[] => [...this.#items];

  /** 登記筆數：一致性套件的 `residue` 用它。 */
  readonly registrations = (): number => this.#items.length;
}
