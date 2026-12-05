import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SessionLog, SessionRegistry } from '@nexus/core';
import type { PluginEntry } from '@nexus/core';
import { SANDBOX_MODE_SERVICE } from '@nexus/fs';
import type { FsLookupService } from '@nexus/fs';
import { PairClient } from '@nexus/host-bridge';
import {
  escalationReason,
  manifest,
  plugin,
  SANDBOX_ESCALATION_TOOL_NAME,
  SandboxModeController,
  FS_CONTAINMENT_SERVICE,
  SANDBOX_POLICY_SERVICE,
} from '@nexus/plugin-sandbox-policy';
import { leafShapeOf } from '@nexus/sdk/v2';
import { emptyConversation, reduceConversation, uniformDecisions } from '@nexus/wire';
import type { ConversationState, Event, ToolEntry } from '@nexus/wire';
import { afterEach, describe, expect, it } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot, NexusAssembly } from './cordis-root.js';
import { shippedPlugins, withScriptedModel } from './fixtures.js';
import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { checkKernelConformance } from './kernel-conformance.js';
import type { KernelConformanceTarget } from './kernel-conformance.js';
import type { RowScope } from './kernel-leaf.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { startPaired } from './kernel-paired.testkit.js';
import type { Paired } from './kernel-paired.testkit.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { loadPluginConfig } from './plugin-config.js';
import { toolExec } from './kernel-conformance-hooks.testkit.js';
import type { ScriptedTurn } from './scripted-model.js';

const GUARD = { timeout: 120_000 };
const ROW = 'sandbox-policy';

type Bindings = ReturnType<KernelConformanceTarget['bindings']>;

function threadSourceBindings(release: boolean): () => Bindings {
  return () => {
    const live = new Set<object>();
    const log = new SessionLog('conformance-thread');
    return {
      // 有圍堵的 thread 走得到的那一整套：圍堵在、政策服務在。
      threadServices: {
        [FS_CONTAINMENT_SERVICE]: {},
        [SANDBOX_POLICY_SERVICE]: { thread: {}, initialMode: 'workspace-write' },
      },
      threadSubject: {
        address: { kind: 'root' },
        log,
        rootLog: log,
        observe: () => () => undefined,
      },
      samples: {
        'thread:tools/execute': [[toolExec('conformance-tool'), () => Promise.resolve({})]],
        'thread:section': [[{ call: undefined }]],
      },
      handles: {
        tools: (scope: RowScope) => ({
          threadSource: () => {
            const token = {};
            live.add(token);
            if (!release) return;
            const dispose = (): void => {
              live.delete(token);
            };
            scope.defer(dispose);
            return dispose;
          },
        }),
      },
      residue: () => live.size,
    };
  };
}

const check = (bindings: () => Bindings) =>
  checkKernelConformance({
    row: ROW,
    manifest,
    plugin: leafShapeOf(plugin),
    config: {},
    bindings,
  });

describe.skipIf(BIN === undefined)(
  '批 4b 的新一致性套件：真的內核加真的葉子（#3528）',
  GUARD,
  () => {
    it('sandbox-policy（contract: v2）九格全綠，而且真的跑了', async () => {
      const result = await check(threadSourceBindings(true));
      expect(result.failures).toEqual([]);
      expect(result.ran).toBe(true);
    });

    it('突變：卸載後不撤逐條 thread 的來源 → unload 紅，指名活資源沒回到掛載前', async () => {
      const result = await check(threadSourceBindings(false));
      expect(result.ran).toBe(true);
      expect(result.failures.map((failure) => failure.check)).toEqual(['unload']);
      expect(result.failures[0]?.message).toContain('卸載後活資源是 1，掛載前是 0');
    });
  },
);

const opened: Paired[] = [];
const dirs: string[] = [];

interface Booted {
  readonly composition: Composition;
  readonly root: CordisRoot;
  readonly client: PairClient;
  readonly logs: string[];
  list(rows: boolean): ReturnType<typeof loadPluginConfig>;
}
const booted: Booted[] = [];

afterEach(async () => {
  for (const paired of opened.splice(0)) await paired.close();
  for (const one of booted.splice(0)) {
    one.client.close();
    await one.root.dispose().catch(() => undefined);
    await one.composition.stop();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  dirs.push(dir);
  return dir;
}

const write = (content: string): ScriptedTurn => ({
  content: 'w',
  toolCalls: [{ name: 'write_file', args: { file_path: '/a.txt', content } }],
});

describe.skipIf(BIN === undefined)(
  '批 4b 在組合模式的 serve：掛上、呼叫升級工具（真的組合行程加真的對話行程）',
  GUARD,
  () => {
    it('read-only 下寫入被擋 → 升級掛核准卡 → 核准 → 重寫成功', async () => {
      const workspace = scratch('nkw-');
      const paired = await startPaired({
        turns: [
          write('一'),
          {
            content: 'e',
            toolCalls: [
              {
                name: SANDBOX_ESCALATION_TOOL_NAME,
                args: {
                  file_path: '/a.txt',
                  sandbox_permissions: 'workspace-write',
                  justification: '要寫檔',
                },
              },
            ],
          },
          write('一'),
          { content: '收工。' },
        ],
        serveArgs: ['--workspace', workspace, '--sandbox', 'read-only'],
      });
      opened.push(paired);
      const events = await paired.client.openEvents(paired.thread);
      await paired.client.runStart(paired.thread, '寫一個檔');
      let state: ConversationState = emptyConversation();
      const next = async (): Promise<Event> => {
        const step = await events.next();
        if (step.done === true) throw new Error(`下行斷了\n${paired.leafLog()}`);
        state = reduceConversation(state, step.value);
        return step.value;
      };
      const awaiting = (): boolean => state.status === 'awaiting-input';
      const settled = (): boolean =>
        state.status === 'idle' &&
        state.entries.some((entry) => entry.kind === 'ai' && entry.text === '收工。');
      while (!awaiting()) await next();
      const pending = state.pendings[0];
      if (pending === undefined || pending.kind !== 'approval') {
        throw new Error(`掛著的不是核准卡：${JSON.stringify(pending)}`);
      }
      expect(pending.actions.map((action) => [action.name, action.description])).toEqual([
        [SANDBOX_ESCALATION_TOOL_NAME, escalationReason('/a.txt', 'workspace-write', '要寫檔')],
      ]);
      await paired.client.inputRespond(paired.thread, {
        namespace: [...pending.namespace],
        interrupt_id: pending.interruptId,
        response: uniformDecisions(pending, 'approve'),
      });
      while (!settled()) await next();
      await events.return?.(undefined);
      const calls = state.entries.filter((entry): entry is ToolEntry => entry.kind === 'tool');
      expect(calls.map((call) => [call.name, call.status])).toEqual([
        ['write_file', 'failed'],
        [SANDBOX_ESCALATION_TOOL_NAME, 'done'],
        ['write_file', 'done'],
      ]);
      expect(paired.compositionLog()).toMatch(/sandbox-policy Loading → Active/);
      expect(paired.compositionLog()).not.toMatch(/sandbox-policy.*(Failed|ApplyFailed)/);
    });
  },
);

async function boot(): Promise<Booted> {
  const composition = await Composition.start(kernelTreeDocument());
  const root = createCordisRoot({ contained: true });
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
  const shipped = join(scratch('nexus-kernel-batch4b-'), 'cordis.yml');
  const one: Booted = {
    composition,
    root,
    client,
    logs,
    list: (mounted) => {
      writeFileSync(
        shipped,
        mounted ? `- id: ${ROW}\n  name: '@nexus/plugin-sandbox-policy'\n` : '[]\n',
        { mode: 0o600 },
      );
      chmodSync(shipped, 0o600);
      return loadPluginConfig(
        { shipped, overlays: [], warn: () => undefined },
        { tree: root.tree },
      );
    },
  };
  booted.push(one);
  return one;
}

async function assembled(
  one: Booted,
  assembly: NexusAssembly,
  entries: Awaited<ReturnType<Booted['list']>>['plugins'],
  threadId: string,
  workspace: string,
) {
  const shippedWithoutInProcessRow = (await shippedPlugins()).filter((entry) => entry.id !== ROW);
  const plugins = withScriptedModel(
    [...shippedWithoutInProcessRow, ...entries],
    [{ content: '好。' }],
  );
  const built = await assembly.create(
    { live: false, workspace, sandbox: 'workspace-write' as const },
    { plugins },
  );
  const sessions = new SessionRegistry(threadId);
  const attachment = built.attachSessions(sessions);
  const tree = await one.root.tree.context();
  const looked = (tree.get('fs') as FsLookupService).forCall({
    configurable: { thread_id: threadId, checkpoint_ns: 'tools:a' },
  });
  const hasWorkspace = looked.kind === 'ok' ? looked.fs.hasWorkspace() : looked.kind;
  await attachment.detach();
  await built.dispose();
  return hasWorkspace;
}

describe.skipIf(BIN === undefined)(
  '批 4b：組合模式下同一條 thread 的 fs.hasWorkspace()（真的樹、真的葉子薄層、真的內核）',
  GUARD,
  () => {
    it('掛著為真；卸載後組的新 thread 為假', async () => {
      const one = await boot();
      const dump = (): string => `${one.composition.log()}\n${one.logs.join('\n')}`;
      const mounted = await one.list(true);
      expect(mounted.dropped).toEqual([]);
      await until(
        '在內核判 Active',
        () => one.composition.log().includes(`${ROW} Loading → Active`),
        dump,
      );
      expect(one.root.tree.kernelThreadSources(ROW)).toBe(1);
      const assembly = await one.root.boot('serve', { plugins: mounted.plugins });
      const workspace = scratch('nkw-');
      expect(await assembled(one, assembly, mounted.plugins, 'thread-a', workspace)).toBe(true);

      const removed = await one.list(false);
      await until('收掉', () => one.logs.some((line) => line.includes(`收掉 ${ROW}`)), dump);
      expect(one.root.tree.kernelThreadSources(ROW)).toBe(0);
      expect(removed.plugins.map((entry) => entry.id)).not.toContain(ROW);
      await expect(
        assembled(one, assembly, removed.plugins, 'thread-b', workspace),
      ).rejects.toThrow('sandbox-policy 那一列沒有掛');
      const withoutMode: PluginEntry = { id: ROW, plugin: { name: ROW, apply() {} } };
      await expect(
        assembled(one, assembly, [...removed.plugins, withoutMode], 'thread-c', workspace),
      ).rejects.toThrow('sandboxMode 服務沒有這條 thread');
      const bypassRowChecks: PluginEntry = {
        id: ROW,
        plugin: {
          name: ROW,
          apply(host) {
            const controller = new SandboxModeController('workspace-write');
            host.services.provide(SANDBOX_MODE_SERVICE, { forThread: () => controller });
          },
        },
      };
      expect(
        await assembled(
          one,
          assembly,
          [...removed.plugins, bypassRowChecks],
          'thread-d',
          workspace,
        ),
      ).toBe(false);
    });
  },
);
