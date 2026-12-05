/**
 * 命令登記處的**邏輯**（三角色紀律的提供者那一角，決議 §3-4 第 16 條；#1456）。不依 Cordis：包成樹上服務的那一層在
 * `harness/apps/harness` 的 `cordis-registries.ts`（#3622）。
 *
 * 跟定義（`./index.ts`）分在兩個入口：消費者插件只 import 定義，不 import 這裡（測試要量真的登記內容時除外）。
 *
 * ## 行程級、一列；只收定義，不執行
 *
 * 一棵樹只掛一列提供者。每顆消費者經 `ctx.commands.register(definition)` 登記，登記是 effect，消費者那一列卸載時登記處
 * 自己撤掉。**宿主**（`harness/apps/harness`）經 {@link CommandRegistrations.entries} 讀每一個命令連同登記它的那一列的 id，把
 * active 的那一列登記的命令折進每條 thread 的 `registry.commands`；那一面不在 {@link CommandRegistry} 的契約裡，消費者
 * 看不到。
 *
 * ## 驗證與重名在這裡（#1456 Q5 (a)）
 *
 * 中繼資料在**登記時**就驗，同名在 `ctx.effect` 內拋，所以寫錯或撞名的那一列在讀清單那一步就掉在 `apply`，訊息帶列 id，
 * 不用等到組 thread。同一列改設定重掛不會被自己舊的那一份判成重名：卸載的 effect 先撤掉舊的登記，新的才掛上。
 *
 * **已知的縫**：樹上的命令跟**相容層**的命令撞名，要到組 thread 時才掉——相容層的列直接寫進 `registry.commands`，不經這個
 * 提供者，所以這裡看不到它們。那一刻拋的是 core `NamedEntries` 的訊息，掛 `registry.commands.register` 的那一列失敗。
 *
 * @module
 */

import { normalizeCommandDefinition } from '@nexus/core';
import type { CommandDefinition, CommandDescriptor } from '@nexus/core';

/** 一個命令的登記。 */
export interface CommandEntry {
  /** 驗過、凍過的定義（含 handler）。 */
  readonly definition: CommandDefinition;
  /** 登記者那一列的 id（Cordis 的列 id；沒有列就是插件名）。 */
  readonly source: string;
}

interface Slot extends CommandEntry {
  readonly descriptor: CommandDescriptor;
}

/** 登記處本體：狀態活在實例裡。方法是自己的屬性，解構出去照樣能呼叫。 */
export class CommandRegistrations {
  /** key 是命令名；`Map` 保住登記順序。 */
  readonly #slots = new Map<string, Slot>();

  /** 現在就驗定義（不合當場拋），回傳的函式才寫進登記處；同名在寫的時候拋。 */
  readonly prepare = (source: string, definition: CommandDefinition): (() => () => void) => {
    const normalized = normalizeCommandDefinition(definition);
    return () => {
      const name = normalized.definition.name;
      const existing = this.#slots.get(name);
      if (existing !== undefined) {
        throw new Error(
          `命令 "/${name}" 已經由 ${existing.source} 登記過，${source} 又登記一次：` +
            '一個名字只能有一個 handler——讓後來的靜靜蓋掉前面的，等於使用者打的那一行意思會隨載入順序改變',
        );
      }
      const slot: Slot = {
        definition: normalized.definition,
        descriptor: normalized.descriptor,
        source,
      };
      this.#slots.set(name, slot);
      return () => {
        // 只撤自己那一筆：同一個名字被別的登記者拿走之後，這支 disposer 什麼也不動。
        if (this.#slots.get(name) === slot) this.#slots.delete(name);
      };
    };
  };

  /** 驗定義並登記一個命令。回收回這一筆的函式。 */
  readonly adopt = (source: string, definition: CommandDefinition): (() => void) =>
    this.prepare(source, definition)();

  readonly find = (name: string): CommandDefinition | undefined =>
    this.#slots.get(name)?.definition;

  readonly list = (): readonly CommandDescriptor[] =>
    [...this.#slots.values()]
      .map((slot) => slot.descriptor)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  /** 目前每一個命令的登記，依登記順序；快照。 */
  readonly entries = (): readonly CommandEntry[] =>
    [...this.#slots.values()].map(({ definition, source }) => ({ definition, source }));

  /** 登記筆數：一致性套件的 `residue` 用它。 */
  readonly registrations = (): number => this.#slots.size;
}
