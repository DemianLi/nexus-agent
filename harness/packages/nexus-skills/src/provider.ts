/**
 * 技能來源登記處的**邏輯**（三角色紀律的提供者那一角，決議 §3-4 第 16 條；#1446）。不依 Cordis：包成樹上服務的那一層在
 * `harness/apps/harness` 的 `cordis-registries.ts`（#3622）。
 *
 * 跟定義（`./index.ts`）分在兩個入口：消費者插件只 import 定義，不 import 這裡（測試要量真的登記內容時除外）。
 *
 * ## 行程級、一列；只收路徑，不掃描
 *
 * 一棵樹只掛一列提供者。每顆消費者經 `ctx.skillSources.addSource(path)` 登記，登記是 effect，消費者那一列卸載時登記處自己撤掉。
 * **宿主**（`harness/apps/harness`）經 {@link SkillSourceRegistrations.entries} 讀每一條路徑連同登記它的那一列的 id，把來源是那一列的
 * 路徑折進每條 thread 的 `registry.skills.addSource`（照那一列登記的順序，`sources` 依序即優先序）；那一面不在
 * {@link SkillSourceRegistry} 的契約裡，消費者看不到。
 *
 * ## 驗證在這裡（#1446 Q2 (a)）
 *
 * 路徑格式在**登記時**就驗：寫錯的列在讀清單那一步就掉在 `apply` 階段，訊息帶列 id，不用等到組 thread。實作是 `@nexus/core` 匯出
 * 的 `assertLoadableSkillsPath`，**不搬進定義套件**：定義套件不 import core，搬過去 core 的 registry 就得反過來 import 它。
 * core registry 那一側仍保留給相容層的列用，兩邊呼叫同一支函式，同一個錯誤沒有兩個出處。
 *
 * ## 重名（#1446 Q3 (a)）
 *
 * 同一個目錄（正規化後，`/skills/` 等於 `/skills`）只收一次，不論是同一列登記兩次還是兩列各一次，後登記的拋，跟 core 的 `NamedEntries` 一致。**這跟投影接縫的引用計數共用不同**：投影共用是因為多列貢獻同一個
 * 單元是正常的，技能來源兩列指到同一個目錄只會讓同名 skill 自己覆蓋自己。
 *
 * 同一列改設定重掛不會被自己舊的那一份判成重名：卸載的 effect 先撤掉舊的登記，新的才掛上（有測試釘著）。
 *
 * @module
 */

import { assertLoadableSkillsPath } from '@nexus/core';

/** 一條路徑的登記。 */
export interface SkillSourceEntry {
  /** 登記時寫的原文（可能帶結尾斜線）。 */
  readonly path: string;
  /** 登記者那一列的 id（Cordis 的列 id；沒有列就是插件名）。 */
  readonly source: string;
}

/** 登記處本體：狀態活在實例裡。方法是自己的屬性，解構出去照樣能呼叫。 */
export class SkillSourceRegistrations {
  /** key 是正規化後的路徑（`/skills/` 與 `/skills` 同一把）；`Map` 保住登記順序。 */
  readonly #slots = new Map<string, SkillSourceEntry>();

  /**
   * 現在就驗路徑（不合當場拋），回傳的函式才寫進登記處；同一個目錄在寫的時候拋。
   *
   * @param source - 登記者那一列的 id。
   * @param path - 登記時寫的原文。
   * @param name - 錯誤訊息裡的插件名。
   */
  readonly prepare = (source: string, path: string, name = source): (() => () => void) => {
    const normalized = assertLoadableSkillsPath(path, { id: source, name });
    return () => {
      const existing = this.#slots.get(normalized);
      if (existing !== undefined) {
        throw new Error(
          `skill 來源 "${path}" 與 ${existing.source} 登記的 "${existing.path}" 是同一個目錄：` +
            `同一個目錄只收一次（後登記的 ${source} 拒絕），兩列指到同一處只會讓同名 skill 自己覆蓋自己`,
        );
      }
      const slot: SkillSourceEntry = { path, source };
      this.#slots.set(normalized, slot);
      return () => {
        // 只撤自己那一筆：同一個目錄被別的登記者拿走之後，這支 disposer 什麼也不動。
        if (this.#slots.get(normalized) === slot) this.#slots.delete(normalized);
      };
    };
  };

  /** 驗路徑並登記一條。回收回這一筆的函式。 */
  readonly adopt = (source: string, path: string): (() => void) => this.prepare(source, path)();

  readonly sources = (): readonly string[] => [...this.#slots.values()].map((slot) => slot.path);

  /** 目前每一條路徑的登記，依登記順序；快照。 */
  readonly entries = (): readonly SkillSourceEntry[] => [...this.#slots.values()];

  /** 登記筆數：一致性套件的 `residue` 用它。 */
  readonly registrations = (): number => this.#slots.size;
}
