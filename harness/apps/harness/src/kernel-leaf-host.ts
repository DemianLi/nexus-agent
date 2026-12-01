/**
 * 對話行程接上葉子薄層的那一塊（[#3444](https://github.com/DemianLi/nexus-agent/issues/3444)）：這個葉子認得哪些新契約插件、
 * 每種 handle 怎麼接到這個行程的樹。薄層本身（`kernel-leaf.ts`）不認得任何一顆插件或任何一種登記處。
 *
 * @module
 */

import { v2 as echo } from '@nexus/plugin-echo';

import { KernelLeaf } from './kernel-leaf.js';
import type { AnyLeafPlugin, LeafReportBody } from './kernel-leaf.js';
import type { PluginTree } from './plugin-tree.js';

/**
 * @param tree - 葉子薄層把列掛進去的那棵樹（`--kernel-row` 指名過的列）。
 * @param report - 把 `report` 送上橋。
 * @param log - 行程的日誌。
 * @param plugins - 這個葉子認得的插件；省略就是出貨的那張表。
 */
export function createKernelLeaf(
  tree: PluginTree,
  report: (body: LeafReportBody) => Promise<void>,
  log: (line: string) => void,
  plugins: Readonly<Record<string, AnyLeafPlugin>> = { echo },
): KernelLeaf {
  return new KernelLeaf({
    plugins,
    handles: {
      tools: (scope) => ({
        register: (tool: Parameters<PluginTree['adoptKernelTool']>[1]) => {
          scope.defer(tree.adoptKernelTool(scope.plugin, tool));
        },
      }),
      log: (scope) => ({ info: (message: string) => log(`[${scope.plugin}] ${message}`) }),
    },
    report,
    onApplied: (plugin) => tree.markKernelRow(plugin, true),
    onDisposed: (plugin) => tree.markKernelRow(plugin, false),
    onFailed: (plugin, message) => tree.failKernelRow(plugin, message),
    log,
  });
}
