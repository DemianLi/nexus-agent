/**
 * 會話查找的**邏輯**（三角色紀律的提供者那一角，決議 §3-4 第 16 條；#1463）。不依 Cordis：包成樹上服務的那一層在
 * `harness/apps/harness` 的 `cordis-registries.ts`（#3622）。
 *
 * 跟定義（`./index.ts`）分在兩個入口：消費者插件只 import 定義，不 import 這裡（測試要量真的登記內容時除外）。
 *
 * ## 行程級、一列、挑法由宿主交進來
 *
 * 「行程裡現在有哪幾條 thread 活著」是**宿主的事實**（serve 組好一條 thread 才有、收掉才沒有），不是設定檔上的值；所以提供者
 * **不自己保存註冊表**，只收宿主交進來的一支查找函式（{@link SessionRegistrations} 的建構參數）。那支函式在 harness 裡是
 * `@nexus/core` 的 `pickSessionForCall` 套在「活著的那幾張」上——與相容層的 `registry.sessions.forCall` 是同一份挑法，
 * 這裡**不再寫一份**。
 *
 * `forCall` 是**自己的屬性、閉包住那支函式**：消費者抓住它之後，提供者那一列卸載了仍能問。
 *
 * @module
 */

import type { SessionInstaller, SessionLookup } from './index.js';

/** 一位會話參與者的登記（#1491）：安裝函式，與登記它的那一列。 */
export interface SessionParticipantEntry {
  readonly participant: SessionInstaller;
  /** 登記者那一列的 id（Cordis 的列 id；沒有列就是插件名）。 */
  readonly source: string;
}

/** 登記處本體：宿主的挑法與會話參與者。方法是自己的屬性，解構出去照樣能呼叫。 */
export class SessionRegistrations {
  readonly #items: SessionParticipantEntry[] = [];
  readonly forCall: (invocation: unknown) => SessionLookup;

  /**
   * @param lookup - 宿主的挑法：拿到這次呼叫的 config，回 {@link SessionLookup}。**每次呼叫都問它**，不快取結果（行程裡活著的
   *   thread 會變）。
   */
  constructor(lookup: (config: unknown) => SessionLookup) {
    this.forCall = (invocation) => lookup(invocation);
  }

  /** 登記一位參與者：`source` 由呼叫端指名。回收回這一筆的函式。 */
  readonly adopt = (source: string, participant: SessionInstaller): (() => void) => {
    if (typeof participant !== 'function') {
      throw new TypeError(`${source} 登記會話參與者時給的不是函式`);
    }
    const entry: SessionParticipantEntry = { participant, source };
    this.#items.push(entry);
    return () => {
      const index = this.#items.indexOf(entry);
      if (index >= 0) this.#items.splice(index, 1);
    };
  };

  /** 目前每一位會話參與者，依登記順序；快照。宿主把登記者是某一列的那幾位折進每條 thread 的 `registry.sessions.join`（#1491）。 */
  readonly participants = (): readonly SessionParticipantEntry[] => [...this.#items];

  /** 登記筆數：一致性套件的 `residue` 用它。 */
  readonly registrations = (): number => this.#items.length;
}
