/**
 * 對話行程接上葉子薄層的那一塊（[#3444](https://github.com/DemianLi/nexus-agent/issues/3444)）：這個葉子認得哪些新契約插件、
 * 每種 handle 怎麼接到這個行程的樹。薄層本身（`kernel-leaf.ts`）不認得任何一顆插件或任何一種登記處。
 *
 * @module
 */

import { TREE_HOST_SERVICE_NAMES } from './kernel-tree.js';
import { leafShapeOf } from '@nexus/sdk/v2';

import { KernelLeaf } from './kernel-leaf.js';
import { handleCollectingDisposers, isV2Module } from './v2-adapter.js';
import type { KernelRow } from './kernel-tree.js';
import type { AnyLeafPlugin, LeafPluginLookup, LeafReportBody } from './kernel-leaf.js';
import type { PluginTree } from './plugin-tree.js';
import type { RowScope } from './kernel-leaf.js';

export const LEAF_HANDLE_NAMES: readonly string[] = ['tools', 'log', ...TREE_HOST_SERVICE_NAMES];

type Tool = Parameters<PluginTree['adoptKernelTool']>[1];

type ToolOptions = Parameters<PluginTree['adoptKernelTool']>[2];

type ResultListener = Parameters<PluginTree['adoptKernelResult']>[1];

type PreStepListener = Parameters<PluginTree['adoptKernelPreStep']>[2];

type Adoption = () => () => void;

interface RowTools {
  readonly adoptions: Adoption[];
  applied: boolean;
  release: (() => void) | undefined;
}

class PluginTools {
  readonly rows = new Map<number, RowTools>();
}

function listedPlugins(tree: PluginTree): LeafPluginLookup {
  const shapes = new WeakMap<object, AnyLeafPlugin>();
  return (plugin) => {
    const module = tree.kernelModuleOf(plugin);
    if (module === undefined) return undefined;
    if (!isV2Module(module))
      throw new Error(`${plugin} 的模組不是 v2 入口（要有 contract: 'v2' 的 manifest 與 apply）`);
    if (typeof module.apply !== 'function') throw new Error(`${plugin} 的模組沒有 apply`);
    const found = shapes.get(module);
    if (found !== undefined) return found;
    const shape = leafShapeOf(module as never);
    shapes.set(module, shape);
    return shape;
  };
}

/**
 * @param tree - 葉子薄層把列掛進去的那棵樹（開了 `--kernel` 的對話行程）。
 * @param report - 把 `report` 送上橋。
 * @param commit - 把清單上 `v2` 的列整份送上橋（`tree`），提交完成才回、被拒就拋；接到樹的 {@link PluginTree.bindKernelSink}。
 * @param log - 行程的日誌。
 * @param plugins - 這個葉子認得的插件；省略就是照清單查：只認這一份清單上 `contract: 'v2'` 的列（{@link PluginTree.kernelModuleOf}），
 *   取它模組的 v2 入口（`manifest` 加 `apply`）經 `leafShapeOf` 轉成葉子收的形狀；不是 v2 入口就拋，那一列報 `failed`。
 */
export function createKernelLeaf(
  tree: PluginTree,
  report: (body: LeafReportBody) => Promise<void>,
  commit: (rows: readonly KernelRow[]) => Promise<void>,
  log: (line: string) => void,
  plugins: Readonly<Record<string, AnyLeafPlugin>> | LeafPluginLookup = listedPlugins(tree),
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
  const stageAdoption = (scope: RowScope, adopt: Adoption): void => {
    const stage = stageOf(scope.plugin);
    const row = stage.rows.get(scope.row) ?? { adoptions: [], applied: false, release: undefined };
    stage.rows.set(scope.row, row);
    row.adoptions.push(adopt);
    scope.defer(() => {
      row.release?.();
      row.release = undefined;
      stage.rows.delete(scope.row);
    });
  };
  const holder = (stage: PluginTools): RowTools | undefined =>
    [...stage.rows.values()].find((row) => row.release !== undefined);
  const promote = (stage: PluginTools): void => {
    if (holder(stage) !== undefined) return;
    const next = [...stage.rows.values()].find((row) => row.applied && row.adoptions.length > 0);
    if (next === undefined) return;
    const releases = next.adoptions.map((adopt) => adopt());
    next.release = () => {
      for (const release of releases.splice(0).reverse()) release();
    };
  };
  return new KernelLeaf({
    plugins,
    handles: {
      tools: (scope) => ({
        register: (tool: Tool, options?: ToolOptions) => {
          stageAdoption(scope, () => tree.adoptKernelTool(scope.plugin, tool, options));
        },
        onResult: (listener: ResultListener) => {
          stageAdoption(scope, () => tree.adoptKernelResult(scope.plugin, listener));
        },
      }),
      ...Object.fromEntries(
        TREE_HOST_SERVICE_NAMES.map((name) => [
          name,
          (scope) =>
            handleCollectingDisposers(tree.hostService(name) as object, (dispose) =>
              scope.defer(dispose),
            ),
        ]),
      ),
      agentLoop: (scope) => ({
        preStep: (name: string, listener: PreStepListener) => {
          stageAdoption(scope, () => tree.adoptKernelPreStep(scope.plugin, name, listener));
        },
      }),
      log: (scope) => ({ info: (message: string) => log(`[${scope.plugin}] ${message}`) }),
    },
    report,
    onApplied: (plugin, row) => {
      const stage = stageOf(plugin);
      const mine = stage.rows.get(row) ?? { adoptions: [], applied: false, release: undefined };
      stage.rows.set(row, mine);
      mine.applied = true;
      promote(stage);
      tree.markKernelRow(plugin, row, true);
    },
    onDisposed: (plugin, row) => tree.markKernelRow(plugin, row, false),
    onReleased: (plugin, row) => {
      const stage = stageOf(plugin);
      stage.rows.get(row)?.release?.();
      stage.rows.delete(row);
      promote(stage);
    },
    onFailed: (plugin, message) => tree.failKernelRow(plugin, message),
    log,
  });
}
