/**
 * 測試用的組裝：`loadPlugins` 的註冊表帶轉接器的 `adaptTool`（MCP 的工具是 `NexusTool`，註冊時要轉成 LangChain 工具，同組裝點），
 * 與 {@link mcpEntry}：把 mcp 那一列經樹上的 `apply(ctx)` 與宿主的 `runThreadSources` 掛進那一份註冊表。
 *
 * @module
 */

// eslint-disable-next-line no-restricted-imports -- 測試輔助檔，只給測試用
import { createRegistry, loadPlugins as load } from '@nexus/core';
// eslint-disable-next-line no-restricted-imports -- 測試輔助檔，只給測試用
import type { NexusPlugin, PluginEntry } from '@nexus/core';
// eslint-disable-next-line no-restricted-imports -- 測試輔助檔，只給測試用
import { runThreadSources, toLangChainTool } from '@nexus/tool-adapter';
import type { ToolThreadSource, ToolThreadSourceOptions } from '@nexus/tools';
import * as mcp from './index.js';
import type { McpConfig } from './index.js';

/** 同 `@nexus/core` 的 `loadPlugins`，沒給註冊表時建一個帶 `adaptTool` 的。 */
export function loadPlugins(
  plugins: readonly PluginEntry[],
  registry: Parameters<typeof load>[1] = createRegistry({ adaptTool: toLangChainTool }),
  options?: Parameters<typeof load>[2],
): ReturnType<typeof load> {
  return load(plugins, registry, options);
}

/**
 * mcp 的一列，形狀同宿主清單上的橋接列：`Config` 是 manifest 的 `config`，`apply` 叫插件的 `apply`、handle 只給一個收來源的
 * `tools.threadSource`，再把它登記的來源交給宿主那一份 `runThreadSources`，掛進這一條 thread 的註冊表。
 *
 * 跟宿主（harness 的 `plugin-tree.ts` 的 `mountDetached`）不同的地方：授權表全給，來源宣告的服務都讀得到。
 *
 * @param config - 那一列的 `config`，照宿主清單的寫法（交給 schema 解析之前）。
 * @param id - 列 id；省略就由 `loadPlugins` 補號。
 * @returns 放得進 `loadPlugins` 清單的條目。
 */
export function mcpEntry(config: unknown, id?: string): PluginEntry {
  return { plugin: mcpRow(id ?? mcp.manifest.id), config, ...(id === undefined ? {} : { id }) };
}

/** @param owner - 交給 `runThreadSources` 的列 id：只出現在誤用的錯誤訊息裡（`admit` 的名字 mcp 自己給）。 */
function mcpRow(owner: string): NexusPlugin<McpConfig> {
  return {
    name: mcp.manifest.id,
    Config: mcp.manifest.config,
    async apply(registry, config) {
      const sources: { threadSource: ToolThreadSource; services: readonly string[] }[] = [];
      mcp.apply(
        {
          log: { info: () => undefined },
          tools: {
            threadSource: (threadSource: ToolThreadSource, options?: ToolThreadSourceOptions) => {
              sources.push({ threadSource, services: options?.services ?? [] });
              return () => undefined;
            },
          },
        },
        config,
        new AbortController().signal,
      );
      await runThreadSources(registry, sources, { id: owner, module: mcp });
    },
  };
}
