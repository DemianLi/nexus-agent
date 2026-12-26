/**
 * 組合模式的根給行程內測試用：`createLeafRoot` 加一對（組合行程加宿主，`cli-composition.ts` 的 `startCliPair`），
 * 測試行程自己當葉子。接上橋之後讀清單（`{ tree: root.tree }`），`contract: 'v2'` 的列就照 CLI 組合模式那條路掛上。
 *
 * @module
 */

import { COMPOSITION_BIN_ENV, startCliPair } from './cli-composition.js';
import type { CliPair } from './cli-composition.js';
import { createLeafRoot } from './leaf-root.js';
import type { LeafRoot } from './leaf-root.js';
import type { LeafTreeOptions } from './leaf-tree.js';

const THREAD = 'test';
const HOST_ENDED = '[宿主] 結束了';

/** 叫 {@link CompositionRoots.close} 的 `afterEach` 時限：卡住的行程要到 `cli-composition.ts` 的收尾時限（約 15 秒）才被強制收，vitest 預設的 10 秒會先逾時、留下孤兒行程。 */
export const COMPOSITION_CLOSE_HOOK_MS = 30_000;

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
  /**
   * 收掉 {@link CompositionRoots.open} 開過的每一個根與它的一對；還在開的先等它開完。先收一對、再卸根。`afterEach` 叫。
   *
   * @throws 收的途中任一步失敗，或收之前已經收到宿主結束的事件。
   */
  close(): Promise<void>;
}

export function compositionRoots({
  createRoot = createLeafRoot,
  start = startCliPair,
}: {
  readonly createRoot?: typeof createLeafRoot;
  readonly start?: typeof startCliPair;
} = {}): CompositionRoots {
  const opened: { readonly root: LeafRoot; readonly pair: CliPair; readonly broken: string[] }[] =
    [];
  const opening = new Set<Promise<LeafRoot>>();

  async function openOne(options: LeafTreeOptions): Promise<LeafRoot> {
    const binary = requireCompositionBinary();
    const root = createRoot(options);
    const broken: string[] = [];
    let pair: CliPair;
    try {
      pair = await start({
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
    opened.push({ root, pair, broken });
    return root;
  }

  return {
    open(options = {}) {
      const promise = openOne(options);
      opening.add(promise);
      void promise.catch(() => {}).finally(() => opening.delete(promise));
      return promise;
    },
    async close() {
      await Promise.allSettled(opening);
      const errors: unknown[] = [];
      for (const { root, pair, broken } of opened.splice(0).reverse()) {
        errors.push(
          ...broken.filter((line) => line.startsWith(HOST_ENDED)).map((line) => new Error(line)),
        );
        for (const step of [() => pair.close(), () => root.dispose()]) {
          await step().catch((error: unknown) => errors.push(error));
        }
      }
      if (errors.length > 0) throw new AggregateError(errors, '收組合模式的根失敗');
    },
  };
}
