/**
 * 「活著的設定版本 → 用到它的 thread」那張表。
 *
 * ## 回答什麼
 *
 * 改了設定之後，進行中的舊 thread 還握著組裝當下那一份宣告，新 thread 才用新的（`docs/internals/plugin-contract.md`）。
 * 這張表回答「哪些 thread 還在用舊設定」，是 serve 行程記憶體裡的一份對照：
 * **列 id → 宣告的簽章 → 綁著它的 thread id**，經快照檔（`plugin-snapshot.ts` 每列的 `live`）列給管理員。
 *
 * **交付的是「設定版本 → thread」，不是「程式碼版本 → thread」**：寫入口沒有換模組的動作，`import()` 有 ESM 快取，所以同一列
 * 在一個行程裡只會因為**宣告**（模組名加設定）改了而出現兩版。
 *
 * ## 綁什麼、什麼時候綁、什麼時候放
 *
 * - **只綁實際掛上的列**：交給組裝的那一顆沒停用，而且不在這一次的 `dropped` 裡。所以停用的列、這條 thread
 *   掉的列、樹上自我停用判成 `off` 的橋接列（交給組裝時是停用的）都不綁。
 * - **起動期讀的列不進表**（`STARTUP_READ_PLUGINS`）：它們生效的是啟動那一份，不是 thread 清單上的宣告；改了就是
 *   `sync: restart`，快照已經表達了。
 * - **組裝成功之後才綁**：`read()` 在組裝之前就寫了快照，組裝還可能失敗（`serve-run.ts`）。
 * - **thread 拆掉才放**：今天只有 serve 關機才拆（`wire-handler.ts` 的 `close()`），所以清單只增不減，直到重啟。
 *   只看過歷史、沒跑過一輪的 thread 也算，因為它下一輪真的會用那一版。
 * - **只綁 root thread id**：子代理沿用 root 那一份清單，不另綁自己的 id。
 * - **引用計數不跨重啟**：表只活在行程記憶體裡。
 *
 * ## 偏離登記
 *
 * 1. **單位**：一版是一列的一份宣告。本專案不做 preset，版本路由以列為單位。
 * 2. **計數 → 清單**：記 thread id，因為要「列出受影響的 thread」。
 * 3. **出口**：寫進快照檔，不開 wire 路由（沒有管理員身分）。
 * 4. **不回收**：舊版只是 thread 的閉包，沒有 fiber 可撤。
 *
 * @module
 */

import type { PluginEntry } from '@nexus/core';

import { withMcpUrlsHeldByHost } from './composition-mcp-bridge.js';
import type { ConfigEntry, LoadedPluginConfig } from './plugin-config.js';
import { classOfRow } from './plugin-row-classes.js';
import { declarationSignature } from './plugin-row-state.js';

/** 一條 thread 綁著的一列：列 id 與它那一份宣告的簽章（{@link declarationSignature}，含設定明文，不往外送）。 */
export interface LiveRowBinding {
  readonly id: string;
  readonly signature: string;
  /** 只有組合模式的 MCP 列有：真的宣告的 HMAC（`mcpDeclarationDigest`）。**只留在這個行程**，對話行程答前台時換成 {@link onDisk}。 */
  readonly digest?: string;
  /** 對話行程答前台的組合模式 MCP 列才有：綁著的那一份是不是跟磁碟上這一刻的一樣。 */
  readonly onDisk?: boolean;
}

/**
 * 組合模式的 MCP 列在這張表上的簽章：占位網址的宣告加一個代號。
 *
 * 對話行程手上沒有真的網址，網址與它的摘要也不能出行程、不能進檔，所以「是哪一份」由隨機的代號分
 * （`thread-plugin-list.ts` 配），簽章與由它算的 `version` 都不含網址，也不含網址的摘要。
 */
export const mcpVariantSignature = (id: string, declared: ConfigEntry, variant: string): string => {
  const [held = declared] = withMcpUrlsHeldByHost([declared]);
  return withVariant(declarationSignature(id, held.name, held.config), variant);
};

/** 對話行程回報的簽章（已經是占位網址的）加上代號，跟 {@link mcpVariantSignature} 同一個寫法。 */
export const withVariant = (signature: string, variant: string): string =>
  `${signature}\0${variant}`;

/** 組裝時掉了的條目，只用到辨認是哪一列的那幾格（`AssemblyDropInput` 的子集）。 */
export interface LiveDropInput {
  readonly entry: PluginEntry;
  readonly drop?: { readonly origin?: { readonly id: string } };
}

/**
 * 一條 thread 組裝成功之後，它實際掛上的列與各自的宣告簽章。
 *
 * @param list - 這條 thread 讀到的那一份（`ThreadPluginList` 的子集）。
 * @param dropped - 這一次組裝時掉了的條目（`built.dropped`）。
 * @returns 每一列一筆，照清單順序。
 */
export function liveBindingsOf(
  list: {
    readonly loaded: Pick<LoadedPluginConfig, 'entries' | 'ids' | 'rows' | 'mcpDeclarationDigests'>;
    readonly plugins: readonly PluginEntry[];
  },
  dropped: readonly LiveDropInput[],
): LiveRowBinding[] {
  const droppedIds = new Set<string>();
  for (const { entry, drop } of dropped) {
    // 判準同 `thread-plugin-list.ts` 的 `noteDropped`：優先用掉的來源那一列，沒有再用條目自己那一列。
    const id = drop?.origin?.id ?? list.loaded.rows.get(entry)?.id;
    if (id !== undefined) droppedIds.add(id);
  }
  const mounted = new Map<string, PluginEntry>();
  for (const entry of list.plugins) {
    const row = list.loaded.rows.get(entry);
    if (row !== undefined) mounted.set(row.id, entry);
  }
  const bindings: LiveRowBinding[] = [];
  for (const [index, declared] of list.loaded.entries.entries()) {
    const id = list.loaded.ids[index];
    if (id === undefined) continue;
    const entry = mounted.get(id);
    // 交給組裝的那一顆不在（模組那一步就掉了）、停用的（含樹上自我停用判成 `off` 的）、這條 thread 掉的：沒掛上。
    if (entry === undefined || entry.disabled === true || droppedIds.has(id)) continue;
    // 起動期讀的列生效的是啟動那一份，不是這條 thread 的清單。
    if (classOfRow(id, entry.plugin.name) === 'startup-read') continue;
    const digest = list.loaded.mcpDeclarationDigests?.[index];
    bindings.push({
      id,
      signature: declarationSignature(id, declared.name, declared.config),
      ...(digest !== undefined && { digest }),
    });
  }
  return bindings;
}

/** 一列底下各版本綁著的 thread：簽章 → thread id 集合，照第一次出現的順序。 */
export type LiveVersionRows = ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>;

export interface LiveVersionTable {
  /**
   * 一條 thread 綁上它實際掛上的那幾列。同一個 thread id 再綁一次，先放掉上一次的。
   *
   * @param threadId - root thread id。
   * @param bindings - {@link liveBindingsOf} 的結果。
   * @returns 放掉：只動記憶體，不寫檔；呼叫第二次是空操作。
   */
  bind(threadId: string, bindings: readonly LiveRowBinding[]): () => void;
  /** 目前的對照：列 id → 簽章 → thread id。**唯讀的一份，之後的綁定與放掉不影響已經拿到的。** */
  rows(): LiveVersionRows;
}

export function createLiveVersionTable(): LiveVersionTable {
  const rows = new Map<string, Map<string, Set<string>>>();
  const held = new Map<string, readonly LiveRowBinding[]>();

  function release(threadId: string, bindings: readonly LiveRowBinding[]): void {
    for (const { id, signature } of bindings) {
      const versions = rows.get(id);
      const threads = versions?.get(signature);
      if (versions === undefined || threads === undefined) continue;
      threads.delete(threadId);
      if (threads.size === 0) versions.delete(signature);
      if (versions.size === 0) rows.delete(id);
    }
  }

  return {
    bind(threadId, bindings) {
      const previous = held.get(threadId);
      if (previous !== undefined) release(threadId, previous);
      held.set(threadId, bindings);
      for (const { id, signature } of bindings) {
        let versions = rows.get(id);
        if (versions === undefined) rows.set(id, (versions = new Map()));
        let threads = versions.get(signature);
        if (threads === undefined) versions.set(signature, (threads = new Set()));
        threads.add(threadId);
      }
      return () => {
        // 已經被同一個 thread id 的下一次綁定換掉的，這一支什麼也不放。
        if (held.get(threadId) !== bindings) return;
        held.delete(threadId);
        release(threadId, bindings);
      };
    },
    rows() {
      return new Map(
        [...rows].map(
          ([id, versions]) =>
            [
              id,
              new Map([...versions].map(([signature, threads]) => [signature, new Set(threads)])),
            ] as const,
        ),
      );
    },
  };
}
