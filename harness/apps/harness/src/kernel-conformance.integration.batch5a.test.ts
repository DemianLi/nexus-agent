import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createRegistry, loadPlugins } from '@nexus/core';
import { GOALS_SERVICE } from '@nexus/goal';
import { PairClient } from '@nexus/host-bridge';
import {
  GOAL_CLEARED_MESSAGE,
  GOAL_CREATE_TOOL_NAME,
  GOAL_GET_TOOL_NAME,
  GOAL_UPDATE_TOOL_NAME,
  manifest as goalManifest,
  plugin as goal,
} from '@nexus/plugin-goal';
import { leafShapeOf } from '@nexus/sdk/v2';
import { toLangChainTool } from '@nexus/tool-adapter';
import type { ConversationState, ToolEntry } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { foldTurn } from './fixtures.js';
import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';
import type { RowScope } from './kernel-leaf.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { startPaired } from './kernel-paired.testkit.js';
import type { Paired } from './kernel-paired.testkit.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { loadPluginConfig } from './plugin-config.js';

const GUARD = { timeout: 120_000 };
const OBJECTIVE = '批 5a 的長期目標';
const TOOL_NAMES = [GOAL_CREATE_TOOL_NAME, GOAL_GET_TOOL_NAME, GOAL_UPDATE_TOOL_NAME].sort();

type Bindings = ReturnType<KernelConformanceTarget['bindings']>;

/** `leaks` 列的 handle 登記了卻不交 disposer（突變用）。 */
function bindings(leaks: readonly string[] = []): Bindings {
  const live = new Set<object>();
  const take = (scope: RowScope, name: string): (() => void) => {
    const token = {};
    live.add(token);
    const dispose = (): void => {
      live.delete(token);
    };
    if (!leaks.includes(name)) scope.defer(dispose);
    return dispose;
  };
  return {
    handles: {
      tools: (scope) => ({ register: () => take(scope, 'tools') }),
      commands: (scope) => ({ register: () => take(scope, 'commands') }),
      sessionLookup: () => ({ forCall: () => ({ kind: 'not-attached' }) }),
    },
    residue: () => live.size,
  };
}

describe.skipIf(BIN === undefined)(
  '批 5a 的新一致性套件：真的內核加真的葉子（#3413）',
  GUARD,
  () => {
    const target = {
      row: 'goal',
      manifest: goalManifest,
      plugin: leafShapeOf(goal),
      config: {},
      bindings: () => bindings(),
    };

    it('goal（contract: v2）七格全綠，而且真的跑了', async () => {
      const result = await checkKernelConformance(target);
      expect(result.failures).toEqual([]);
      expect(result.ran).toBe(true);
    });

    it('突變：把 commands 從 manifest 拿掉、apply 仍用 → 掛不上來，unload 紅', async () => {
      const result = await checkKernelConformance({
        ...target,
        manifest: {
          ...goalManifest,
          consumes: goalManifest.consumes.filter((item) => item.token !== 'commands'),
        },
      });
      expect(result.ran).toBe(true);
      expect(result.failures.map((failure) => failure.check)).toContain('unload');
      expect(result.failures.map((failure) => failure.message).join('\n')).toContain('掛不上來');
    });

    it('突變：dispose 漏收一個 effect（`/goal` 登記了卻沒交 disposer）→ unload 紅', async () => {
      const result = await checkKernelConformance({
        ...target,
        bindings: () => bindings(['commands']),
      });
      expect(result.ran).toBe(true);
      expect(result.failures.map((failure) => failure.check)).toEqual(['unload']);
      expect(result.failures[0]?.message).toContain('卸載後活資源是 1，掛載前是 0');
    });
  },
);

const opened: Paired[] = [];
interface Booted {
  readonly composition: Composition;
  readonly root: CordisRoot;
  readonly client: PairClient;
  readonly logs: string[];
}
const booted: Booted[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const paired of opened.splice(0)) await paired.close();
  for (const one of booted.splice(0)) {
    one.client.close();
    await one.root.dispose().catch(() => undefined);
    await one.composition.stop();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function say(one: Paired, text: string): Promise<ConversationState> {
  const events = await one.client.openEvents(one.thread);
  await one.client.runStart(one.thread, text);
  const state = await foldTurn(events);
  await events.return?.(undefined);
  return state;
}

const card = (state: ConversationState, name: string): ToolEntry | undefined =>
  state.entries.find((entry): entry is ToolEntry => entry.kind === 'tool' && entry.name === name);

describe.skipIf(BIN === undefined)(
  '批 5a 在組合模式的 serve：三顆工具與 /goal（真的組合行程加真的對話行程）',
  GUARD,
  () => {
    it('清單列掛上、建目標、讀、改（過期 ref 被域拒絕）、/goal 查與清', async () => {
      const one = await startPaired({
        turns: [
          {
            content: '建。',
            toolCalls: [{ name: GOAL_CREATE_TOOL_NAME, args: { objective: OBJECTIVE } }],
          },
          { content: '建好了。' },
          {
            content: '看。',
            toolCalls: [
              { name: GOAL_GET_TOOL_NAME, args: {} },
              {
                name: GOAL_UPDATE_TOOL_NAME,
                args: { goal_id: 'goal-不存在', revision: 1, action: 'pause' },
              },
            ],
          },
          { content: '看完。' },
        ],
        extraRows: '- id: goal\n  disabled: false\n',
        // 目標一建好續行排程器就自己開輪，會跟下面第二句話搶腳本裡的輪次。
        serveArgs: ['--no-goal-driver'],
      });
      opened.push(one);
      const diagnose = (): string => `${one.compositionLog()}\n${one.leafLog()}`;

      const created = await say(one, '幫我定一個長期目標');
      await until(
        'goal 在內核判 Active',
        () => one.compositionLog().includes('goal Loading → Active'),
        diagnose,
      );
      expect(card(created, GOAL_CREATE_TOOL_NAME)?.status).toBe('done');
      expect(card(created, GOAL_CREATE_TOOL_NAME)?.text).toContain(OBJECTIVE);

      const read = await say(one, '看一下目標，然後暫停');
      const got = card(read, GOAL_GET_TOOL_NAME);
      expect(got?.status).toBe('done');
      expect(got?.text).toContain(OBJECTIVE);
      const id = /goal-[0-9a-f-]{36}/u.exec(got?.text ?? '')?.[0];
      expect(id).toBeDefined();
      const updated = card(read, GOAL_UPDATE_TOOL_NAME);
      expect(updated?.status).toBe('failed');
      expect(updated?.text).toContain(`目前是 "${id}" 的 1`);

      const shown = await one.client.slashRun(one.thread, '/goal');
      expect(JSON.stringify(shown)).toContain(OBJECTIVE);
      const cleared = await one.client.slashRun(one.thread, '/goal clear');
      expect(JSON.stringify(cleared)).toContain(GOAL_CLEARED_MESSAGE);
      expect(one.compositionLog()).not.toMatch(/goal.*(Failed|ApplyFailed)/);
    });
  },
);

async function boot(): Promise<
  Booted & { list(rows: string): ReturnType<typeof loadPluginConfig> }
> {
  const composition = await Composition.start(kernelTreeDocument());
  const root = createCordisRoot();
  root.tree.hostKernel();
  const logs: string[] = [];
  const holder: { client?: PairClient } = {};
  const kernel = createKernelLeaf(
    root.tree,
    async (body) => {
      await holder.client?.call('report', { ...body });
    },
    async (rows, host) => {
      await holder.client?.call('tree', { rows: rows as never, host: host as never });
    },
    (line) => logs.push(line),
  );
  const client = await PairClient.connect({
    socketPath: composition.pairSocket,
    startupDeadlineMs: 20_000,
    register: { tools: [], hooks: [] },
    methods: kernel.methods(),
  });
  holder.client = client;
  const dir = mkdtempSync(join(tmpdir(), 'nexus-kernel-batch5a-'));
  dirs.push(dir);
  chmodSync(dir, 0o700);
  const shipped = join(dir, 'cordis.yml');
  const one = { composition, root, client, logs };
  booted.push(one);
  return {
    ...one,
    list: (rows) => {
      writeFileSync(shipped, rows, { mode: 0o600 });
      chmodSync(shipped, 0o600);
      return loadPluginConfig(
        { shipped, overlays: [], warn: () => undefined },
        { tree: root.tree },
      );
    },
  };
}

describe.skipIf(BIN === undefined)(
  '批 5a 在組合模式的樹：宿主取得到 goals、卸載後三樣都撤掉（真的樹、真的葉子薄層、真的內核）',
  GUARD,
  () => {
    async function hostReads(mounted: Awaited<ReturnType<typeof loadPluginConfig>>) {
      const { registry, dispose } = await loadPlugins(
        [...mounted.plugins],
        createRegistry({ adaptTool: toLangChainTool }),
      );
      const goals = registry.services.get(GOALS_SERVICE);
      const tools = TOOL_NAMES.filter((name) => registry.tools.resolve(name) !== undefined);
      const read = {
        serves: goals !== undefined && typeof goals.serviceFor === 'function',
        tools,
        rootOnly: tools.filter((name) => registry.tools.isRootOnly(name)),
      };
      await dispose();
      return read;
    }

    it('掛上後工具（rootOnly）、/goal 與 goals 都在；列拿掉之後都不在', async () => {
      const one = await boot();
      const mounted = await one.list("- id: goal\n  name: '@nexus/plugin-goal'\n");
      expect(mounted.dropped).toEqual([]);
      await until(
        'goal 在內核判 Active',
        () => one.composition.log().includes('goal Loading → Active'),
        () => `${one.composition.log()}\n${one.logs.join('\n')}`,
      );
      expect([...one.root.tree.kernelTools('goal')].sort()).toEqual(TOOL_NAMES);
      expect(one.root.tree.kernelRegistrations('goal').commands).toEqual(['goal']);
      expect(one.root.tree.kernelServices('goal')).toEqual([GOALS_SERVICE]);
      expect(await hostReads(mounted)).toEqual({
        serves: true,
        tools: TOOL_NAMES,
        rootOnly: TOOL_NAMES,
      });

      const removed = await one.list('[]\n');
      expect(removed.dropped).toEqual([]);
      await until(
        'goal 收掉',
        () => one.logs.some((line) => line.includes('收掉 goal')),
        () => `${one.composition.log()}\n${one.logs.join('\n')}`,
      );
      expect(one.root.tree.kernelTools('goal')).toEqual([]);
      expect(one.root.tree.kernelRegistrations('goal').commands).toEqual([]);
      expect(one.root.tree.kernelServices('goal')).toEqual([]);
      expect(await hostReads(removed)).toEqual({ serves: false, tools: [], rootOnly: [] });
    });
  },
);
