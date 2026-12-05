/**
 * 批 5b（workspace-changes）的新一致性套件，加上帶組合行程的 serve 與組合模式的樹各一次（#3554）。
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SessionLog } from '@nexus/core';
import { WORKSPACE_CHANGES_SERVICE, WORKSPACE_ROOT_SERVICE } from '@nexus/fs';
import { PairClient } from '@nexus/host-bridge';
import { manifest, plugin } from '@nexus/plugin-workspace-changes';
import { TurnRecorder } from '@nexus/plugin-workspace-changes/src/recorder.js';
import { leafShapeOf } from '@nexus/sdk/v2';
import { changesDiffUrl, changesSummaryUrl, isChangesDiff, isChangesSummary } from '@nexus/wire';
import type { ConversationState } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { foldTurn } from './fixtures.js';
import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import { stepPayload, toolExec } from './kernel-conformance-hooks.testkit.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';
import type { RowScope } from './kernel-leaf.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { startPaired } from './kernel-paired.testkit.js';
import type { Paired } from './kernel-paired.testkit.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { loadPluginConfig } from './plugin-config.js';

const GUARD = { timeout: 120_000 };
const SUBSCRIBED = ['tools/pre-execute', 'tools/execute', 'agent/turn-stopping'];

type Bindings = ReturnType<KernelConformanceTarget['bindings']>;
type Source = (thread: unknown) => void;

const originalDispose = TurnRecorder.prototype.dispose;

/**
 * 假宿主在登記來源的當下就替它開一條 thread，讓記錄器真的出生；這一列收掉時跑來源交的 `onDispose`。活資源除了兩種登記，
 * 還有「出生了而沒被 `dispose` 的記錄器」。
 */
function bindings(root: string): Bindings {
  const live = new Set<object>();
  let born = 0;
  const disposed = new Set<object>();
  vi.spyOn(TurnRecorder.prototype, 'dispose').mockImplementation(function (this: TurnRecorder) {
    disposed.add(this);
    return originalDispose.call(this);
  });
  const take = (scope: RowScope): (() => void) => {
    const token = {};
    live.add(token);
    const dispose = (): void => {
      live.delete(token);
    };
    scope.defer(dispose);
    return dispose;
  };
  const openThread = (scope: RowScope, source: Source): void => {
    const log = new SessionLog('conformance-thread');
    const cleanups: (() => unknown)[] = [];
    source({
      services: { get: (name: string) => (name === WORKSPACE_ROOT_SERVICE ? root : undefined) },
      logger: { warn: () => undefined },
      join: (install: (subject: unknown) => unknown) => {
        born += 1;
        install({ address: { kind: 'root' }, log, rootLog: log, observe: () => () => undefined });
        return () => undefined;
      },
      onDispose: (cleanup: () => unknown) => cleanups.push(cleanup),
    });
    scope.defer(() => {
      for (const cleanup of cleanups.splice(0)) void cleanup();
    });
  };
  return {
    handles: {
      tools: (scope) => ({
        threadSource: (source: Source) => {
          const dispose = take(scope);
          openThread(scope, source);
          return dispose;
        },
      }),
      events: (scope) => ({
        on: (name: string) => {
          if (!scope.subscribes.includes(name as never)) {
            throw new Error(`${scope.plugin} 沒在 manifest 的 subscribes 宣告 ${name}`);
          }
          return take(scope);
        },
      }),
    },
    residue: () => live.size + born - disposed.size,
    threadServices: { [WORKSPACE_ROOT_SERVICE]: root },
    samples: {
      'tools/pre-execute': [
        [
          toolExec('write_file', { agent: { kind: 'root' }, thread: 'conformance-thread' }),
          () => Promise.resolve({ kind: 'allow' }),
        ],
      ],
      'tools/execute': [
        [
          toolExec('write_file', {
            args: { file_path: '/a.txt', content: 'x' },
            agent: { kind: 'root' },
            thread: 'conformance-thread',
          }),
          () => Promise.resolve({ kind: 'message', content: 'ok', isError: false }),
        ],
      ],
      'agent/turn-stopping': [[stepPayload()]],
    },
  };
}

describe.skipIf(BIN === undefined)(
  '批 5b 的新一致性套件：真的內核加真的葉子（#3554）',
  GUARD,
  () => {
    const dirs: string[] = [];
    afterEach(() => {
      vi.restoreAllMocks();
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });
    const target = (): KernelConformanceTarget => {
      const root = mkdtempSync(join(tmpdir(), 'nexus-5b-root-'));
      dirs.push(root);
      return {
        row: 'workspace-changes',
        manifest,
        plugin: leafShapeOf(plugin),
        config: { git: null },
        bindings: () => bindings(root),
      };
    };

    it('workspace-changes（contract: v2）九格全綠，而且真的跑了', async () => {
      const result = await checkKernelConformance(target());
      expect(result.failures).toEqual([]);
      expect(result.ran).toBe(true);
    });

    it('突變：manifest 的 subscribes 拿掉 agent/turn-stopping → 掛不上來，unload 紅', async () => {
      const base = target();
      const subscribes = (manifest.subscribes ?? []).filter(
        (name) => name !== 'agent/turn-stopping',
      );
      const result = await checkKernelConformance({
        ...base,
        manifest: { ...manifest, subscribes },
        plugin: { ...base.plugin, subscribes },
      });
      expect(result.ran).toBe(true);
      expect(result.failures.map((failure) => failure.check)).toContain('unload');
      expect(result.failures.map((failure) => failure.message).join('\n')).toContain(
        'agent/turn-stopping',
      );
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

function directory(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  chmodSync(dir, 0o700);
  return dir;
}

async function say(one: Paired, text: string): Promise<ConversationState> {
  const events = await one.client.openEvents(one.thread);
  await one.client.runStart(one.thread, text);
  const state = await foldTurn(events);
  await events.return?.(undefined);
  return state;
}

describe.skipIf(BIN === undefined)(
  '批 5b 在組合模式的 serve（真的組合行程加真的對話行程）',
  GUARD,
  () => {
    it('掛上、跑一輪改檔、兩條路由讀得到那一輪的摘要與比較', async () => {
      const workspace = directory('nexus-5b-ws-');
      const one = await startPaired({
        turns: [
          {
            content: '寫。',
            toolCalls: [{ name: 'write_file', args: { file_path: '/new.md', content: 'hi\n' } }],
          },
          { content: '寫好了。' },
        ],
        serveArgs: ['--workspace', workspace],
        // 不找 git：這條測試的對話行程沒有沙箱 spawner 的平台上起不了 git，只列檔案工具的副本就夠量接線。
        extraRows: '- id: workspace-changes\n  config: { git: null }\n',
      });
      opened.push(one);
      const diagnose = (): string => `${one.compositionLog()}\n${one.leafLog()}`;

      const state = await say(one, '寫一個檔');
      await until(
        'workspace-changes 在內核判 Active',
        () => one.compositionLog().includes('workspace-changes Loading → Active'),
        diagnose,
      );
      const entry = state.entries.find((candidate) => candidate.kind === 'workspace-changes');
      expect(entry, diagnose()).toBeDefined();
      const seq = (entry as { seq: number }).seq;
      const get = async (url: string): Promise<unknown> =>
        (
          await one.fetch(`http://localhost${url}`, {
            headers: { 'content-type': 'application/json' },
          })
        ).json();
      const summary = await get(changesSummaryUrl(one.thread, seq));
      expect(isChangesSummary(summary)).toBe(true);
      expect((summary as { files: { path: string }[] }).files.map((file) => file.path)).toEqual([
        'new.md',
      ]);
      const diff = await get(changesDiffUrl(one.thread, seq, 0));
      expect(isChangesDiff(diff)).toBe(true);
      expect(JSON.stringify(diff)).toContain('hi');
      expect(one.compositionLog()).not.toMatch(/workspace-changes.*(Failed|ApplyFailed)/);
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
  const shipped = join(directory('nexus-kernel-batch5b-'), 'cordis.yml');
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
  '批 5b 在組合模式的樹：掛上、卸載（真的樹、真的葉子薄層、真的內核）',
  GUARD,
  () => {
    it('掛上後服務與三顆訂閱都在；列拿掉之後都不在', async () => {
      const one = await boot();
      const mounted = await one.list(
        "- id: workspace-changes\n  name: '@nexus/plugin-workspace-changes'\n",
      );
      expect(mounted.dropped).toEqual([]);
      const diagnose = (): string => `${one.composition.log()}\n${one.logs.join('\n')}`;
      await until(
        'workspace-changes 在內核判 Active',
        () => one.composition.log().includes('workspace-changes Loading → Active'),
        diagnose,
      );
      expect([...one.root.tree.kernelSubscriptions('workspace-changes')].sort()).toEqual(
        [...SUBSCRIBED].sort(),
      );
      expect(one.root.tree.kernelServices('workspace-changes')).toEqual([
        WORKSPACE_CHANGES_SERVICE,
      ]);

      const removed = await one.list('[]\n');
      expect(removed.dropped).toEqual([]);
      await until(
        'workspace-changes 收掉',
        () => one.logs.some((line) => line.includes('收掉 workspace-changes')),
        diagnose,
      );
      expect(one.root.tree.kernelSubscriptions('workspace-changes')).toEqual([]);
      expect(one.root.tree.kernelServices('workspace-changes')).toEqual([]);
    });
  },
);
