/**
 * workspace-changes 的**舊外殼**：`NexusPlugin` 形狀，給測試用（#3554）。檔名帶 `.test.` 是為了落在 SDK lint 的排除樣式裡
 * （`PLUGIN_LINT_IGNORES`）：它 import `@nexus/core`，只有測試可以。
 *
 * 手搭 `PluginEntry` 清單、直接派事件的測試要一顆掛在**一份** registry 上的東西，就走這個外殼：服務、三位監聽者與逐條 thread 的來源
 * 取自同一份（{@link createWorkspaceChangesPlugin}），只有 handle 換成直接接在 registry 上的三個。
 *
 * **不能出現在任何產品路徑上**：`resolveEntryModule`、出貨清單、`fixtures.ts` 的 `shippedPlugins` 都不引用它。
 *
 * @module
 */

import type { Disposer, NexusPlugin, PluginEntry, PluginRegistry } from '@nexus/core';
import { runThreadSources } from '@nexus/tool-adapter';
import type { ToolThreadSource, ToolThreadSourceOptions } from '@nexus/tools';
import type { z } from 'zod';

import {
  createWorkspaceChangesPlugin,
  WORKSPACE_CHANGES_SERVICE,
  workspaceChangesConfigSchema,
} from '../src/index.js';
import type { WorkspaceChangesConfig, WorkspaceChangesSeams } from '../src/index.js';

export type WorkspaceChangesOptions = z.input<typeof workspaceChangesConfigSchema> &
  WorkspaceChangesSeams;

function applyOn(
  seams: WorkspaceChangesSeams,
  registry: PluginRegistry,
  config: WorkspaceChangesConfig,
): void {
  const sources: { threadSource: ToolThreadSource; services: readonly string[] }[] = [];
  const provided = createWorkspaceChangesPlugin(seams).apply(
    {
      log: { info: () => undefined },
      tools: {
        threadSource: (threadSource: ToolThreadSource, options?: ToolThreadSourceOptions) => {
          sources.push({ threadSource, services: options?.services ?? [] });
          return () => undefined;
        },
      },
      events: { on: (name, listener) => registry.events.on(name, listener) },
    } as Parameters<ReturnType<typeof createWorkspaceChangesPlugin>['apply']>[0],
    config,
    new AbortController().signal,
  );
  // 呼叫端同步叫 `apply`、不等。同步的來源在第一個 await 之前就把登記做完，只有 `runThreadSources` 最後交 disposer 那一步落在
  // `apply` 之外、registry 會拒絕。所以那一步收進清單，`apply` 之內先替接上了會話的來源登記一位收尾的。
  let joined = false;
  const disposers: Disposer[] = [];
  const deferred: PluginRegistry = {
    ...registry,
    sessions: {
      ...registry.sessions,
      join: (participant) => {
        joined = true;
        return registry.sessions.join(participant);
      },
    },
    lifecycle: {
      ...registry.lifecycle,
      onDispose: (dispose) => {
        disposers.push(dispose);
        return () => undefined;
      },
    },
  };
  void runThreadSources(deferred as Parameters<typeof runThreadSources>[0], sources, {
    id: 'workspace-changes#0',
    module: registry,
  });
  if (joined) {
    registry.lifecycle.onDispose(async () => {
      for (const dispose of disposers.splice(0).reverse()) await dispose();
    });
  }
  registry.services.provide(
    WORKSPACE_CHANGES_SERVICE,
    (provided as { [WORKSPACE_CHANGES_SERVICE]: never })[WORKSPACE_CHANGES_SERVICE],
  );
}

export function createWorkspaceChanges(options: WorkspaceChangesOptions): PluginEntry {
  const { warn, info, ...config } = options;
  const seams: WorkspaceChangesSeams = {
    ...(warn === undefined ? {} : { warn }),
    ...(info === undefined ? {} : { info }),
  };
  return {
    plugin: {
      name: 'workspace-changes',
      Config: workspaceChangesConfigSchema,
      apply: (registry, resolved) => applyOn(seams, registry, resolved),
    } satisfies NexusPlugin<WorkspaceChangesConfig>,
    config,
  };
}
