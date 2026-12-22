/**
 * 組合模式的根給行程內測試用：`createLeafRoot` 加一對（組合行程加宿主，`cli-composition.ts` 的 `startCliPair`），
 * 測試行程自己當葉子。接上橋之後讀清單（`{ tree: root.tree }`），`contract: 'v2'` 的列就照 CLI 組合模式那條路掛上。
 *
 * 只建 `createLeafRoot` 不接一對的話，v2 列一律推不進內核、判掉或留著沒掛，測試會假綠。
 *
 * @module
 */

import { COMPOSITION_BIN_ENV, startCliPair } from './cli-composition.js';
import type { CliPair } from './cli-composition.js';
import { createLeafRoot } from './leaf-root.js';
import type { LeafRoot } from './leaf-root.js';
import type { LeafTreeOptions } from './leaf-tree.js';

const THREAD = 'test';

/**
 * 缺組合行程時直接拋錯、不跳過：要用它的測試檔在沒有執行檔的地方要紅。
 *
 * @throws `NEXUS_COMPOSITION_BIN` 沒設。
 */
export function requireCompositionBinary(env: NodeJS.ProcessEnv = process.env): string {
  const binary = env[COMPOSITION_BIN_ENV];
  if (binary === undefined || binary === '') {
    throw new Error(
      `${COMPOSITION_BIN_ENV} 沒設：這個測試要真的組合行程（cargo build -p nexus-host，再指到 nexus-composition，宿主 nexus-host 要在它旁邊）`,
    );
  }
  return binary;
}

export interface CompositionRoots {
  /** 起一個接好一對的葉子根；{@link CompositionRoots.close} 收掉。 */
  open(options?: LeafTreeOptions): Promise<LeafRoot>;
  /** 收掉 {@link CompositionRoots.open} 開過的每一個根與它的一對。`afterEach` 叫。 */
  close(): Promise<void>;
}

export function compositionRoots(): CompositionRoots {
  const opened: { readonly root: LeafRoot; readonly pair: CliPair }[] = [];
  return {
    async open(options = {}) {
      const binary = requireCompositionBinary();
      const root = createLeafRoot(options);
      const broken: string[] = [];
      let pair: CliPair;
      try {
        pair = await startCliPair({
          tree: root.tree,
          threadId: THREAD,
          env: process.env,
          binary,
          hostPlugins: [],
          log: (line) => broken.push(line),
          exit: (code) => {
            throw new Error(`組合行程的橋斷了（${String(code)}）：${broken.join('\n')}`);
          },
        });
      } catch (error) {
        await root.dispose();
        throw error;
      }
      opened.push({ root, pair });
      return root;
    },
    async close() {
      // 先收一對（它收到 stdin 的 EOF 會對葉子發 `dispose`），再卸根，順序同 `cli.ts`。
      const errors: unknown[] = [];
      for (const { root, pair } of opened.splice(0).reverse()) {
        for (const step of [() => pair.close(), () => root.dispose()]) {
          await step().catch((error: unknown) => errors.push(error));
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, '收組合模式的根失敗');
    },
  };
}
