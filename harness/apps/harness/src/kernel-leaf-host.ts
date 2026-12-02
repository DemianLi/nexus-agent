/**
 * 對話行程接上葉子薄層的那一塊（[#3444](https://github.com/DemianLi/nexus-agent/issues/3444)）：這個葉子認得哪些新契約插件、
 * 每種 handle 怎麼接到這個行程的樹。薄層本身（`kernel-leaf.ts`）不認得任何一顆插件或任何一種登記處。
 *
 * @module
 */

import { TREE_HOST_SERVICE_NAMES } from './kernel-tree.js';
import { plugin as echoPlugin } from '@nexus/plugin-echo';
import { leafShapeOf } from '@nexus/sdk/v2';

import { KernelLeaf } from './kernel-leaf.js';
import type { KernelRow } from './kernel-tree.js';
import type { AnyLeafPlugin, LeafReportBody } from './kernel-leaf.js';
import type { PluginTree } from './plugin-tree.js';

type Tool = Parameters<PluginTree['adoptKernelTool']>[1];

interface RowTools {
  readonly tools: Tool[];
  applied: boolean;
  release: (() => void) | undefined;
}

class PluginTools {
  readonly rows = new Map<number, RowTools>();
}

/**
 * @param tree - 葉子薄層把列掛進去的那棵樹（開了 `--kernel` 的對話行程）。
 * @param report - 把 `report` 送上橋。
 * @param commit - 把清單上 `v2` 的列整份送上橋（`tree`），提交完成才回、被拒就拋；接到樹的 {@link PluginTree.bindKernelSink}。
 * @param log - 行程的日誌。
 * @param plugins - 這個葉子認得的插件；省略就是出貨的那張表。
 */
export function createKernelLeaf(
  tree: PluginTree,
  report: (body: LeafReportBody) => Promise<void>,
  commit: (rows: readonly KernelRow[]) => Promise<void>,
  log: (line: string) => void,
  plugins: Readonly<Record<string, AnyLeafPlugin>> = { echo: leafShapeOf(echoPlugin) },
): KernelLeaf {
  tree.bindKernelSink({ commit });
  const staged = new Map<string, PluginTools>();
  const stageOf = (plugin: string): PluginTools => {
    const found = staged.get(plugin);
    if (found !== undefined) return found;
    const created = new PluginTools();
    staged.set(plugin, created);
    return created;
  };
  const holder = (stage: PluginTools): RowTools | undefined =>
    [...stage.rows.values()].find((row) => row.release !== undefined);
  const promote = (plugin: string, stage: PluginTools): void => {
    if (holder(stage) !== undefined) return;
    const next = [...stage.rows.values()].find((row) => row.applied && row.tools.length > 0);
    if (next === undefined) return;
    const releases = next.tools.map((tool) => tree.adoptKernelTool(plugin, tool));
    next.release = () => {
      for (const release of releases.splice(0).reverse()) release();
    };
  };
  return new KernelLeaf({
    plugins,
    handles: {
      tools: (scope) => ({
        register: (tool: Tool) => {
          const stage = stageOf(scope.plugin);
          const row = stage.rows.get(scope.row) ?? {
            tools: [],
            applied: false,
            release: undefined,
          };
          stage.rows.set(scope.row, row);
          row.tools.push(tool);
          scope.defer(() => {
            row.release?.();
            row.release = undefined;
            stage.rows.delete(scope.row);
          });
        },
      }),
      ...Object.fromEntries(
        TREE_HOST_SERVICE_NAMES.map((name) => [name, () => tree.hostService(name)]),
      ),
      log: (scope) => ({ info: (message: string) => log(`[${scope.plugin}] ${message}`) }),
    },
    report,
    onApplied: (plugin, row) => {
      const stage = stageOf(plugin);
      const mine = stage.rows.get(row) ?? { tools: [], applied: false, release: undefined };
      stage.rows.set(row, mine);
      mine.applied = true;
      promote(plugin, stage);
      tree.markKernelRow(plugin, row, true);
    },
    onDisposed: (plugin, row) => tree.markKernelRow(plugin, row, false),
    onReleased: (plugin, row) => {
      const stage = stageOf(plugin);
      stage.rows.get(row)?.release?.();
      stage.rows.delete(row);
      promote(plugin, stage);
    },
    onFailed: (plugin, message) => tree.failKernelRow(plugin, message),
    log,
  });
}
