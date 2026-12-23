/**
 * 對話行程接上葉子薄層的那一塊：這個葉子認得哪些新契約插件、
 * 每種 handle 怎麼接到這個行程的樹。薄層本身（`kernel-leaf.ts`）不認得任何一顆插件或任何一種登記處。
 *
 * @module
 */

import { compositionMcpInterface } from './composition-mcp-bridge.js';
import { MCP_HOST_INTERFACE_NAMES, TREE_HOST_SERVICE_NAMES } from './kernel-tree.js';
import type { CommandRegistry } from '@nexus/commands';
import type { ProjectionRegistry } from '@nexus/projections';
import { leafShapeOf } from '@nexus/sdk/v2';
import type { SessionLookupService } from '@nexus/session';
import type { SkillSourceRegistry } from '@nexus/skills';

import { markLeafInternal } from './call-site.js';
import { KernelLeaf } from './kernel-leaf.js';
import { handleCollectingDisposers, isV2Module } from './v2-module.js';
import type { KernelHostService, KernelRow } from './kernel-tree.js';
import type { AnyLeafPlugin, LeafPluginLookup, LeafReportBody } from './kernel-leaf.js';
import type { LeafTree } from './leaf-tree.js';
import type { RowScope } from './kernel-leaf.js';

markLeafInternal(import.meta.url);

export const LEAF_HANDLE_NAMES: readonly string[] = [
  'tools',
  'log',
  'events',
  'memory',
  ...TREE_HOST_SERVICE_NAMES,
  ...MCP_HOST_INTERFACE_NAMES,
];

type Tool = Parameters<LeafTree['adoptKernelTool']>[1];

type ToolOptions = Parameters<LeafTree['adoptKernelTool']>[2];

type ResultListener = Parameters<LeafTree['adoptKernelResult']>[1];

type Gate = Parameters<LeafTree['authorizeKernelGate']>[1];

type GateListener = NonNullable<Gate['listener']>;

type GateRuleSet = NonNullable<Gate['ruleSet']>;

type ThreadSource = Parameters<LeafTree['adoptKernelThreadSource']>[1];

type ThreadSourceOptions = Parameters<LeafTree['adoptKernelThreadSource']>[2];

type PreStepListener = Parameters<LeafTree['adoptKernelPreStep']>[2];

type Participant = Parameters<LeafTree['adoptKernelParticipant']>[1];

type EventName = Parameters<LeafTree['adoptKernelListener']>[1];

type EventListener = Parameters<LeafTree['adoptKernelListener']>[2];

type Adoption = () => () => void;

interface Registration {
  readonly adopt: Adoption;
  release?: () => void;
}

interface RowTools {
  readonly registrations: Registration[];
  applied: boolean;
  /** 這一列現在持有：它的登記在樹上，可能一筆都沒有（同一個插件同時只有一列持有）。 */
  holding: boolean;
  /** 接手時登記失敗過：收掉之前不再挑它，也不換別列接手。 */
  failed: boolean;
}

const newRow = (): RowTools => ({
  registrations: [],
  applied: false,
  holding: false,
  failed: false,
});

function releaseRow(row: RowTools): void {
  row.holding = false;
  for (const registration of [...row.registrations].reverse()) {
    registration.release?.();
    delete registration.release;
  }
}

class PluginTools {
  readonly rows = new Map<number, RowTools>();
}

function listedPlugins(tree: LeafTree): LeafPluginLookup {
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
 * @param commit - 把清單上 `v2` 的列整份送上橋（`tree`），每一列都收斂了才回、被拒就拋；接到樹的 {@link LeafTree.bindKernelSink}。
 * @param log - 行程的日誌。
 * @param plugins - 這個葉子認得的插件；省略就是照清單查：只認這一份清單上 `contract: 'v2'` 的列（{@link LeafTree.kernelModuleOf}），
 *   取它模組的 v2 入口（`manifest` 加 `apply`）經 `leafShapeOf` 轉成葉子收的形狀；不是 v2 入口就拋，那一列報 `failed`。
 */
export function createKernelLeaf(
  tree: LeafTree,
  report: (body: LeafReportBody) => Promise<void>,
  commit: (rows: readonly KernelRow[], host: readonly KernelHostService[]) => Promise<void>,
  log: (line: string) => void,
  plugins: Readonly<Record<string, AnyLeafPlugin>> | LeafPluginLookup = listedPlugins(tree),
  take: (row: string, service: string) => Promise<void> = () =>
    Promise.reject(new Error('denied: 這個葉子沒有接上內核的授權，不給宿主介面')),
): KernelLeaf {
  // 最後一次送出、沒被退回的清單上的插件名；還沒送過就不擋。
  let listed: ReadonlySet<string> | undefined;
  tree.bindKernelSink({
    async commit(rows, host) {
      const before = listed;
      listed = new Set(rows.map((row) => row.manifest.name));
      try {
        await commit(rows, host);
      } catch (error) {
        listed = before;
        throw error;
      }
    },
  });
  const staged = new Map<string, PluginTools>();
  const stageOf = (plugin: string): PluginTools => {
    const found = staged.get(plugin);
    if (found !== undefined) return found;
    const created = new PluginTools();
    staged.set(plugin, created);
    return created;
  };
  const stageAdoption = (scope: RowScope, adopt: Adoption): (() => void) => {
    const stage = stageOf(scope.plugin);
    const row = stage.rows.get(scope.row) ?? newRow();
    stage.rows.set(scope.row, row);
    const registration: Registration = { adopt };
    row.registrations.push(registration);
    scope.defer(() => {
      releaseRow(row);
      stage.rows.delete(scope.row);
    });
    return () => {
      const index = row.registrations.indexOf(registration);
      if (index < 0) return;
      row.registrations.splice(index, 1);
      registration.release?.();
    };
  };
  const promote = (plugin: string, stage: PluginTools): void => {
    // 清單已拿掉的插件晚回來的列不接手：它馬上會被收掉。
    if (listed !== undefined && !listed.has(plugin)) return;
    if ([...stage.rows.values()].some((row) => row.holding || row.failed)) return;
    const next = [...stage.rows.values()].find((row) => row.applied);
    if (next === undefined) return;
    next.holding = true;
    try {
      for (const registration of next.registrations) registration.release = registration.adopt();
    } catch (error) {
      releaseRow(next);
      next.failed = true;
      throw error;
    }
  };
  return new KernelLeaf({
    plugins,
    handles: {
      tools: (scope) => ({
        register: (tool: Tool, options?: ToolOptions) => {
          stageAdoption(scope, () => tree.adoptKernelTool(scope.plugin, tool, options));
        },
        gate: (listener: GateListener) => {
          const gate = tree.authorizeKernelGate(scope.plugin, { listener });
          return stageAdoption(scope, () => tree.adoptKernelGate(scope.plugin, gate));
        },
        gateRules: (ruleSet: GateRuleSet) => {
          const gate = tree.authorizeKernelGate(scope.plugin, { ruleSet });
          return stageAdoption(scope, () => tree.adoptKernelGate(scope.plugin, gate));
        },
        onResult: (listener: ResultListener) => {
          stageAdoption(scope, () => tree.adoptKernelResult(scope.plugin, listener));
        },
        threadSource: (source: ThreadSource, options?: ThreadSourceOptions) =>
          stageAdoption(scope, () => tree.adoptKernelThreadSource(scope.plugin, source, options)),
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
      ...Object.fromEntries(
        MCP_HOST_INTERFACE_NAMES.map((name) => [
          name,
          (scope: RowScope) => ({
            forThread: async () => {
              await take(scope.plugin, name);
              return compositionMcpInterface(name);
            },
          }),
        ]),
      ),
      projections: (scope) => ({
        register: (unit: Parameters<ProjectionRegistry['register']>[0]) =>
          stageAdoption(scope, () => tree.adoptKernelProjection(scope.plugin, unit)),
        list: () => (tree.hostService('projections') as ProjectionRegistry).list(),
      }),
      skillSources: (scope) => ({
        addSource: (path: string) =>
          stageAdoption(scope, () => tree.adoptKernelSkillSource(scope.plugin, path)),
        sources: () => (tree.hostService('skillSources') as SkillSourceRegistry).sources(),
      }),
      memory: (scope) => ({
        addSource: (path: string) =>
          stageAdoption(scope, () => tree.adoptKernelMemorySource(scope.plugin, path)),
      }),
      sessionLookup: (scope) => ({
        forCall: (invocation: unknown) =>
          (tree.hostService('sessionLookup') as SessionLookupService).forCall(invocation),
        join: (participant: Participant) =>
          stageAdoption(scope, () => tree.adoptKernelParticipant(scope.plugin, participant)),
      }),
      commands: (scope) => ({
        register: (definition: Parameters<CommandRegistry['register']>[0]) =>
          stageAdoption(scope, () => tree.adoptKernelCommand(scope.plugin, definition)),
        list: () => (tree.hostService('commands') as CommandRegistry).list(),
      }),
      agentLoop: (scope) => ({
        preStep: (name: string, listener: PreStepListener) => {
          stageAdoption(scope, () => tree.adoptKernelPreStep(scope.plugin, name, listener));
        },
      }),
      events: (scope) => ({
        on: (name: EventName, listener: EventListener) => {
          if (!scope.subscribes.includes(name)) {
            throw new Error(
              `${scope.plugin} 沒在 manifest 的 subscribes 宣告 ${name}，events.on 回 Denied`,
            );
          }
          tree.authorizeKernelListener(scope.plugin, name);
          return stageAdoption(scope, () => tree.adoptKernelListener(scope.plugin, name, listener));
        },
      }),
      log: (scope) => ({ info: (message: string) => log(`[${scope.plugin}] ${message}`) }),
    },
    report,
    onProvide: (scope, services) => {
      for (const { name, version, value } of services) {
        stageAdoption(scope, () => tree.adoptKernelService(scope.plugin, name, version, value));
      }
    },
    onApplied: (plugin, row) => {
      const stage = stageOf(plugin);
      const mine = stage.rows.get(row) ?? newRow();
      stage.rows.set(row, mine);
      mine.applied = true;
      promote(plugin, stage);
      tree.markKernelRow(plugin, row, true);
    },
    onDisposed: (plugin, row) => tree.markKernelRow(plugin, row, false),
    onReleased: (plugin, row) => {
      const stage = stageOf(plugin);
      const gone = stage.rows.get(row);
      if (gone !== undefined) releaseRow(gone);
      stage.rows.delete(row);
      try {
        promote(plugin, stage);
      } catch (error) {
        // 接手的那一列早就報了 applied，內核不會再問它；這裡不記，它在樹上看起來起著、卻什麼都沒登記。
        const message = error instanceof Error ? error.message : String(error);
        for (const [key, staged] of stage.rows) {
          if (staged.failed) tree.markKernelRow(plugin, key, false);
        }
        tree.failKernelRow(plugin, message);
        log(`[葉子薄層] ${plugin} 接手的那一列登記失敗：${message}`);
      }
    },
    onFailed: (plugin, message) => tree.failKernelRow(plugin, message),
    log,
  });
}
