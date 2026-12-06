/**
 * 組合模式葉子的根（`--kernel` 的對話行程）：沒有 Cordis 的 `Context`，樹是 {@link LeafTree}，組裝直接呼叫 `createCliAgent`。
 *
 * @module
 */

import { buildCliAgent } from './assembly-host.js';
import type { AssemblyRoot } from './assembly-host.js';
import { LeafTree } from './leaf-tree.js';
import type { LeafTreeOptions } from './leaf-tree.js';
import { HostShutdown } from './shutdown-owner.js';

/** 葉子的根：樹的型別是 {@link LeafTree}。 */
export interface LeafRoot extends AssemblyRoot {
  readonly tree: LeafTree;
}

export function createLeafRoot(options: LeafTreeOptions = {}): LeafRoot {
  const tree = new LeafTree(options);
  const shutdown = new HostShutdown();
  /** 組出來還沒收的 agent。 */
  const agents = new Set<() => Promise<void>>();
  let booted = false;
  return {
    tree,
    shutdown,
    async attachLog() {},
    async shutdownOwner() {
      return shutdown;
    },
    async boot(_surface, config) {
      if (booted) throw new Error('葉子的根已經建過了');
      booted = true;
      const host = { ...config, sessionLookup: tree.threadSessions };
      return {
        async create(invocation, assembleOptions) {
          const built = await buildCliAgent(host, invocation, assembleOptions);
          const release = (): Promise<void> => {
            agents.delete(release);
            return built.dispose();
          };
          agents.add(release);
          return { ...built, dispose: release };
        },
      };
    },
    async dispose() {
      try {
        await shutdown.dispose();
      } finally {
        for (const release of [...agents].reverse()) await release();
        await tree.dispose();
      }
    },
  };
}
