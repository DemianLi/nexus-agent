import { buildCliAgent } from './assembly-host.js';
import type { AssemblyRoot } from './assembly-host.js';
import { LeafTree } from './leaf-tree.js';
import type { LeafTreeOptions } from './leaf-tree.js';
import { HostShutdown } from './shutdown-owner.js';

export interface LeafRoot extends AssemblyRoot {
  readonly tree: LeafTree;
}

export function createLeafRoot(options: LeafTreeOptions = {}): LeafRoot {
  const tree = new LeafTree(options);
  const shutdown = new HostShutdown();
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
