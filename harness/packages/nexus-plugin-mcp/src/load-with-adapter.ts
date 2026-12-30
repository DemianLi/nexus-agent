/**
 * 測試用的組裝：`loadPlugins` 的註冊表帶轉接器的 `adaptTool`（MCP 的工具是 `NexusTool`，註冊時要轉成 LangChain 工具，同組裝點），
 * 與 {@link mcpEntry}：把 mcp 那一列經插件的 `apply` 與宿主的 `runThreadSources` 掛進那一份註冊表。
 *
 * @module
 */

// eslint-disable-next-line no-restricted-imports -- 測試輔助檔，只給測試用
import { createRegistry, loadPlugins as load } from '@nexus/core';
// eslint-disable-next-line no-restricted-imports -- 測試輔助檔，只給測試用
import type { NexusPlugin, PluginEntry } from '@nexus/core';
// eslint-disable-next-line no-restricted-imports -- 測試輔助檔，只給測試用
import { hostInterfaceOf, runThreadSources, toLangChainTool } from '@nexus/tool-adapter';
import {
  MCP_CREDENTIALS_SERVICE,
  MCP_GUARD_SERVICE,
  MCP_HOST_ROW_SERVICE,
  MCP_POOL_SERVICE,
  MCP_SANDBOX_SERVICE,
} from '@nexus/tools';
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
 * 跟宿主（harness 的 `plugin-tree.ts` 的 `mountDetached`）不同的地方：授權表全給，來源宣告的服務都讀得到；五個宿主介面的 handle 直接讀這條 thread 的 registry（`hostInterfaceOf`），不經內核授權。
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
      const hostInterface = (name: string): never =>
        ({
          forThread: (thread: object) => Promise.resolve(hostInterfaceOf(thread, name)),
        }) as never;
      mcp.apply(
        {
          log: { info: () => undefined },
          [MCP_POOL_SERVICE]: hostInterface(MCP_POOL_SERVICE),
          [MCP_HOST_ROW_SERVICE]: hostInterface(MCP_HOST_ROW_SERVICE),
          [MCP_CREDENTIALS_SERVICE]: hostInterface(MCP_CREDENTIALS_SERVICE),
          [MCP_SANDBOX_SERVICE]: hostInterface(MCP_SANDBOX_SERVICE),
          [MCP_GUARD_SERVICE]: hostInterface(MCP_GUARD_SERVICE),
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

/**
 * 一次工具呼叫的結果；失敗的結果（`status: 'error'` 的訊息）改成丟出去，訊息是模型看到的那一份。
 *
 * 插件對判得出原因的失敗回結果、不拋，測試用 `rejects.toThrow` 比文字就經這裡。
 */
export async function orThrow<T>(call: Promise<T> | undefined): Promise<T | undefined> {
  const result = await call;
  const { status, content } = (result ?? {}) as { status?: unknown; content?: unknown };
  if (status === 'error') throw new Error(String(content));
  return result;
}
