/**
 * 投影登記處的**邏輯**（三角色紀律的提供者那一角，決議 §3-4 第 16 條；#1421）。不依 Cordis：包成樹上服務的那一層在
 * `harness/apps/harness` 的 `cordis-registries.ts`（#3622）。
 *
 * 跟定義（`./index.ts`）分在兩個入口：消費者插件只 import 定義，不 import 這裡（測試要量真的登記內容時除外）。
 *
 * ## 行程級、一列；只收定義，不推動
 *
 * 一棵樹只掛一列提供者，登記處是行程級的：每顆消費者經 `ctx.projections.register(unit)` 登記，登記是 effect，消費者那一列
 * 卸載時登記處自己撤掉。**宿主**（`harness/apps/harness`）經 {@link ProjectionRegistrations.entries} 讀每一個 key 連同登記它的
 * 那幾列的 id，把單元折進每條 thread 的登記處；那一面不在 {@link ProjectionRegistry} 的契約裡，消費者看不到。
 *
 * ## 偏離登記：provider 只收定義，不負責推動（PM 決策 2）
 *
 * 這裡**只收定義**，不監聽 `session/created` 與 `session/event`：推動（把事件折進單元、送 `projection` frame）留在
 * `@nexus/core` 每條 thread 的登記處（`createProjectionFold`）。理由：推動綁在會話日誌與 wire 的投影通道上，搬到 provider
 * 就是 #1421 Q2 (b) 那一刀。**撤除條件**：跟 Q2 (b)（抽 `@nexus/session` 定義套件）一起做。
 *
 * ## 共用語意（PM 決策 1）
 *
 * - 同一個 key、同一個 `stateVersion`：引用計數共用；引用計數沒歸零時一直用**第一個**登記者的單元。
 * - `stateVersion` 不同：拒絕，錯誤指名 key、兩個版本與兩邊登記者（`ctx.effect` 內拋，掛第二個的那一列 FAILED）。
 * - 每條 thread 的登記處**照舊**每個 key 只收一份、重複拒絕保留（`@nexus/core` 的 `NamedEntries`）：那一層「一次組裝一張
 *   註冊表、不熱換」，共用只發生在行程級的這一層。由宿主決定共用的 key 由哪一列折進 thread。
 *
 * @module
 */

import { normalizeProjectionUnit } from '@nexus/core';
import type { ProjectionUnit } from '@nexus/core';

/** 一個 key 的登記：共用的單元與登記它的那幾列。 */
export interface ProjectionEntry {
  /** 這個 key 的單元：第一個登記者的定義，引用計數歸零之前不換。 */
  readonly unit: ProjectionUnit;
  /** 登記者那幾列的 id（Cordis 的列 id；沒有列就是插件名），依登記順序；同一列登記兩次出現兩次。 */
  readonly sources: readonly string[];
}

interface Slot {
  readonly unit: ProjectionUnit;
  readonly sources: string[];
}

/** 登記處本體：狀態活在實例裡。方法是自己的屬性，解構出去照樣能呼叫。 */
export class ProjectionRegistrations {
  readonly #slots = new Map<string, Slot>();

  /** 登記一筆：`source` 由呼叫端指名。回收回這一筆的函式。 */
  readonly adopt = (source: string, unit: ProjectionUnit): (() => void) => {
    const normalized = normalizeProjectionUnit(unit);
    const existing = this.#slots.get(normalized.key);
    if (existing === undefined) {
      this.#slots.set(normalized.key, { unit: normalized, sources: [source] });
    } else if (existing.unit.stateVersion === normalized.stateVersion) {
      existing.sources.push(source);
    } else {
      throw new Error(
        `投影 ${normalized.key} 已經由 ${existing.sources.join('、')} 以 stateVersion ` +
          `${String(existing.unit.stateVersion)} 登記，${source} 要登記的是 stateVersion ` +
          `${String(normalized.stateVersion)}：版本不同不共用，拒絕`,
      );
    }
    return () => {
      const slot = this.#slots.get(normalized.key);
      if (slot === undefined) return;
      const index = slot.sources.indexOf(source);
      if (index >= 0) slot.sources.splice(index, 1);
      if (slot.sources.length === 0) this.#slots.delete(normalized.key);
    };
  };

  readonly list = (): readonly ProjectionUnit[] =>
    [...this.#slots.values()].map((slot) => slot.unit);

  /** 目前每一個 key 的登記，依第一次登記的順序；快照。 */
  readonly entries = (): readonly ProjectionEntry[] =>
    [...this.#slots.values()].map((slot) => ({ unit: slot.unit, sources: [...slot.sources] }));

  /** 登記筆數（每一次登記一筆，共用的 key 每個登記者各算一筆）：一致性套件的 `residue` 用它。 */
  readonly registrations = (): number =>
    [...this.#slots.values()].reduce((sum, slot) => sum + slot.sources.length, 0);
}
