/**
 * 對話行程接上葉子薄層的那一塊：這個葉子認得哪些新契約插件、
 * 每種 handle 怎麼接到這個行程的樹。薄層本身（`kernel-leaf.ts`）不認得任何一顆插件或任何一種登記處。
 *
 * @module
 */

import { compositionMcpInterface } from './composition-mcp-bridge.js';
import { errorMessage } from './error-message.js';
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
import type { KernelCut, KernelRowOutcome, LeafTree } from './leaf-tree.js';
import type { RowScope } from './kernel-leaf.js';
import type { SubscriptionEnd } from './row-subscriptions.js';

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

/** 只有事件訂閱分得出兩種收回（{@link SubscriptionEnd}），其他登記不看。 */
type Adoption = () => (by: SubscriptionEnd) => void;

interface Registration {
  readonly adopt: Adoption;
  release?: (by: SubscriptionEnd) => void;
}

interface RowTools {
  readonly registrations: Registration[];
  /** 掛好了。之後才登記的東西不上樹：上不上得去不能看它跟回覆誰快。 */
  applied: boolean;
  /** 這一列的登記現在在樹上。 */
  holding: boolean;
}

const newRow = (): RowTools => ({ registrations: [], applied: false, holding: false });

function releaseRow(row: RowTools): void {
  row.holding = false;
  for (const registration of [...row.registrations].reverse()) {
    registration.release?.('row');
    delete registration.release;
  }
}

/** 一列的登記全有或全無。 */
function adoptRow(row: RowTools): void {
  try {
    for (const registration of row.registrations) registration.release = registration.adopt();
    row.holding = true;
  } catch (error) {
    releaseRow(row);
    throw error;
  }
}

/**
 * 同一個列 id 在葉子上掛著的每一份（舊的、新的、被退回的候選）各登記了什麼，鍵是內核給的列編號。
 *
 * 不變量：它只記登記，不判哪一份算數。樹上的登記只可能是最近一次成功回覆指名的那一份的；
 * 那一份收掉之後、下一次回覆之前，這個列 id 在樹上什麼都沒有。
 */
type Stage = Map<number, RowTools>;

/** `tree` 回覆裡的一列：內核現在算數的那一份。 */
interface ListedRow {
  readonly key?: number;
  readonly state: string;
  readonly reason?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @throws {Error} 回覆不是 `{rows: {<列 id>: {key?, state, reason?}}}`：不知道哪一列算數就不接手，不猜。 */
function listedRows(reply: unknown): ReadonlyMap<string, ListedRow> {
  const rows = isRecord(reply) ? reply['rows'] : undefined;
  if (!isRecord(rows)) {
    throw new Error(
      `組合行程的 tree 回覆沒有列的名單（要 {rows}，拿到 ${JSON.stringify(reply) ?? 'undefined'}）`,
    );
  }
  return new Map(
    Object.entries(rows).map(([id, row]) => {
      if (
        !isRecord(row) ||
        typeof row['state'] !== 'string' ||
        (row['key'] !== undefined && typeof row['key'] !== 'number') ||
        (row['reason'] !== undefined && typeof row['reason'] !== 'string')
      ) {
        throw new Error(`組合行程的 tree 回覆裡 ${id} 那一列看不懂：${JSON.stringify(row)}`);
      }
      return [id, row as unknown as ListedRow];
    }),
  );
}

/** 省略就是沒有。@throws {Error} 看不懂。 */
function kernelCuts(reply: unknown): readonly KernelCut[] {
  const cuts = isRecord(reply) ? (reply['cuts'] ?? []) : undefined;
  const isCut = (cut: unknown): cut is KernelCut =>
    isRecord(cut) &&
    typeof cut['row'] === 'string' &&
    typeof cut['service'] === 'string' &&
    Array.isArray(cut['cycle']) &&
    cut['cycle'].every((id) => typeof id === 'string');
  if (!Array.isArray(cuts) || !cuts.every(isCut)) {
    throw new Error(`組合行程的 tree 回覆裡 cuts 看不懂：${JSON.stringify(cuts)}`);
  }
  return cuts;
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
 * @param commit - 把清單上 `v2` 的列整份送上橋（`tree`），交回組合行程的回覆（正式列的名單）、被拒就拋。
 * @param log - 行程的日誌。
 * @param plugins - 這個葉子認得的插件；省略就是照清單查：只認這一份清單上 `contract: 'v2'` 的列（{@link LeafTree.kernelModuleOf}），
 *   取它模組的 v2 入口（`manifest` 加 `apply`）經 `leafShapeOf` 轉成葉子收的形狀；不是 v2 入口就拋，那一列報 `failed`。
 */
export function createKernelLeaf(
  tree: LeafTree,
  report: (body: LeafReportBody) => Promise<void>,
  commit: (rows: readonly KernelRow[], host: readonly KernelHostService[]) => Promise<unknown>,
  log: (line: string) => void,
  plugins: Readonly<Record<string, AnyLeafPlugin>> | LeafPluginLookup = listedPlugins(tree),
  take: (row: string, service: string) => Promise<void> = () =>
    Promise.reject(new Error('denied: 這個葉子沒有接上內核的授權，不給宿主介面')),
): KernelLeaf {
  const staged = new Map<string, Stage>();
  const rowOf = (plugin: string, key: number): RowTools => {
    const stage = staged.get(plugin) ?? new Map<number, RowTools>();
    staged.set(plugin, stage);
    const row = stage.get(key) ?? newRow();
    stage.set(key, row);
    return row;
  };
  const stageAdoption = (scope: RowScope, adopt: Adoption): (() => void) => {
    const registration: Registration = { adopt };
    // 先掛收尾：這一份已經收掉的話 `defer` 就拋，不會留下一筆沒人刪的記錄。
    scope.defer(() => {
      const closing = staged.get(scope.plugin)?.get(scope.row);
      if (closing !== undefined) releaseRow(closing);
    });
    const row = rowOf(scope.plugin, scope.row);
    if (!row.applied) row.registrations.push(registration);
    return () => {
      const index = row.registrations.indexOf(registration);
      if (index < 0) return;
      row.registrations.splice(index, 1);
      // 插件在 `signal` 中止時順手退訂的，也是列卸載。
      registration.release?.(scope.signal.aborted ? 'row' : 'plugin');
    };
  };
  /**
   * 照回覆的名單接手：先放掉不在名單上的，再照清單順序接上還沒持有的（已經持有的因此優先）。
   * 只在收到成功回覆時做；`tree` 送出到回覆之間只放手、不接手。
   */
  const takeOver = (
    listed: ReadonlyMap<string, ListedRow>,
    order: readonly string[],
  ): ReadonlyMap<string, KernelRowOutcome> => {
    for (const [plugin, stage] of staged) {
      for (const [key, row] of stage) {
        if (row.holding && listed.get(plugin)?.key !== key) releaseRow(row);
      }
    }
    const outcomeOf = (plugin: string): KernelRowOutcome => {
      const entry = listed.get(plugin);
      if (entry === undefined) {
        return { kind: 'dropped', stage: 'apply', message: `內核的名單上沒有 ${plugin}` };
      }
      if (entry.state !== 'active') {
        return {
          kind: 'dropped',
          stage: entry.state === 'waiting' ? 'requires' : 'apply',
          message: entry.reason ?? entry.state,
        };
      }
      const row = entry.key === undefined ? undefined : staged.get(plugin)?.get(entry.key);
      if (row === undefined) {
        return { kind: 'dropped', stage: 'apply', message: `葉子沒有掛著 ${plugin} 算數的那一列` };
      }
      if (row.holding) return { kind: 'active' };
      try {
        adoptRow(row);
      } catch (error) {
        // 只影響登記，不報回內核：那一列在內核仍算起著，依賴它服務的列照常。
        const message = errorMessage(error);
        log(`[葉子薄層] ${plugin} 登記失敗：${message}`);
        return { kind: 'dropped', stage: 'apply', message };
      }
      return { kind: 'active' };
    };
    return new Map(order.map((plugin) => [plugin, outcomeOf(plugin)]));
  };
  tree.bindKernelSink({
    commit: async (rows, host) => {
      const reply = await commit(rows, host);
      const listed = listedRows(reply);
      const cuts = kernelCuts(reply);
      const outcomes = takeOver(
        listed,
        rows.map((row) => row.manifest.name),
      );
      tree.noteKernelCuts(cuts);
      return outcomes;
    },
  });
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
          return stageAdoption(scope, () =>
            tree.adoptKernelListener(scope.plugin, name, listener, { row: scope.signal, log }),
          );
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
      rowOf(plugin, row).applied = true;
    },
    onClosed: (plugin, row) => staged.get(plugin)?.delete(row),
    log,
  });
}
