import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PairClient } from '@nexus/host-bridge';
import { afterEach, describe, expect, it } from 'vitest';

import { createLeafRoot } from './leaf-root.js';
import type { LeafRoot } from './leaf-root.js';
import { BIN, Composition } from './kernel-composition-testkit.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import type { AnyLeafPlugin, LeafReportBody } from './kernel-leaf.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { configSchema, apply, V2_FIXTURE_ID, V2_FIXTURE_TOOL } from './kernel-v2.fixture.js';
import type { V2FixtureConfig } from './kernel-v2.fixture.js';
import { V2_HOST_FIXTURE_ID, seen } from './kernel-v2-host.fixture.js';
import { apply as applyHost, configSchema as hostSchema } from './kernel-v2-host.fixture.js';
import { buildPluginSnapshot } from './plugin-snapshot.js';
import type { SnapshotSource } from './plugin-snapshot.js';
import { loadPluginConfig } from './plugin-config.js';

const V2_MODULE = import.meta.resolve('./kernel-v2.fixture.ts');
const V2_HOST_MODULE = import.meta.resolve('./kernel-v2-host.fixture.ts');

/** 被丟掉的列，只留 id、階段與原因：斷言失敗時印得出為什麼被丟（整個 entry 帶著 zod 物件，印出來看不到原因）。 */
function droppedOf(loaded: {
  readonly dropped: readonly { id: string; stage: string; message: string }[];
}): string[] {
  return loaded.dropped.map((one) => `${one.id}｜${one.stage}｜${one.message}`);
}

/** 第一次 commit 之後樹與葉子的狀態：沒掛上時 dropped 是空的（判定是 off），要看 events 與工具才知道卡在哪（#3734）。 */
function mountedState(
  leaf: Joined,
  loaded: Parameters<typeof droppedOf>[0],
): { dropped: string[]; events: string[]; tools: unknown } {
  return {
    dropped: droppedOf(loaded),
    events: [...leaf.events],
    tools: leaf.root.tree.kernelTools(V2_FIXTURE_ID),
  };
}

interface Joined {
  readonly root: LeafRoot;
  readonly client: PairClient;
  readonly events: string[];
  readonly calls: unknown[];
}

describe.skipIf(BIN === undefined)(
  '組合模式：清單上 v2 的列經內核 commit 組裝，不經 Cordis（#3027）',
  { timeout: 90_000 },
  () => {
    const compositions: Composition[] = [];
    const joined: Joined[] = [];
    const dirs: string[] = [];

    afterEach(async () => {
      for (const one of joined.splice(0)) {
        one.client.close();
        await one.root.dispose().catch(() => undefined);
      }
      for (const one of compositions.splice(0)) await one.stop();
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    });

    async function boot(): Promise<{
      one: Composition;
      leaf: Joined;
      list: (yaml: string) => ReturnType<typeof loadPluginConfig>;
    }> {
      const one = await Composition.start(kernelTreeDocument());
      compositions.push(one);
      const root = createLeafRoot();
      const events: string[] = [];
      const calls: unknown[] = [];
      const observed: Record<string, AnyLeafPlugin> = {
        [V2_HOST_FIXTURE_ID]: { config: hostSchema, apply: applyHost as never },
        [V2_FIXTURE_ID]: {
          config: configSchema,
          apply: ((handles: never, config: V2FixtureConfig, signal: AbortSignal) => {
            events.push(`apply:${config.suffix}`);
            signal.addEventListener('abort', () => events.push(`abort:${config.suffix}`));
            return apply(handles, config, signal);
          }) as never,
        },
      };
      const holder: { client?: PairClient } = {};
      const kernel = createKernelLeaf(
        root.tree,
        async (body: LeafReportBody) => {
          await holder.client?.call('report', { ...body });
        },
        async (rows) => {
          calls.push(rows);
          await holder.client?.call('tree', { rows: rows as never });
        },
        () => undefined,
        observed,
      );
      const client = await PairClient.connect({
        socketPath: one.pairSocket,
        startupDeadlineMs: 20_000,
        register: { tools: [], hooks: [] },
        methods: kernel.methods(),
      });
      holder.client = client;
      const leaf: Joined = { root, client, events, calls };
      joined.push(leaf);
      const dir = mkdtempSync(join(tmpdir(), 'nexus-kernel-commit-'));
      dirs.push(dir);
      chmodSync(dir, 0o700);
      const shipped = join(dir, 'cordis.yml');
      return {
        one,
        leaf,
        list: (yaml) => {
          writeFileSync(shipped, yaml, { mode: 0o600 });
          chmodSync(shipped, 0o600);
          return loadPluginConfig(
            { shipped, overlays: [], warn: () => undefined },
            { tree: root.tree },
          );
        },
      };
    }

    const row = (config: string, extra = ''): string =>
      `- id: ${V2_FIXTURE_ID}\n  name: '${V2_MODULE}'\n${extra}  config:\n${config}`;

    it('清單的設定照樣帶進內核，列掛起來、工具登進樹，Loader 裡沒有這一列', async () => {
      const { leaf, list } = await boot();
      const result = await list(row("    suffix: '？'\n"));
      expect(mountedState(leaf, result)).toEqual({
        dropped: [],
        events: ['apply:？'],
        tools: [V2_FIXTURE_TOOL],
      });
    });

    it('改設定：先掛新的、再收舊的，換掉之後工具還在、那一列仍然起著', async () => {
      const { leaf, list } = await boot();
      expect(mountedState(leaf, await list(row("    suffix: '？'\n")))).toEqual({
        dropped: [],
        events: ['apply:？'],
        tools: [V2_FIXTURE_TOOL],
      });
      const result = await list(row("    suffix: '！！'\n"));
      expect(droppedOf(result)).toEqual([]);
      expect(leaf.events.slice(0, 2)).toEqual(['apply:？', 'apply:！！']);
      await expect
        .poll(() => leaf.events, { timeout: 10_000 })
        .toEqual(['apply:？', 'apply:！！', 'abort:？']);
      expect(leaf.root.tree.kernelTools(V2_FIXTURE_ID)).toEqual([V2_FIXTURE_TOOL]);
      const again = await list(row("    suffix: '！！'\n"));
      expect(droppedOf(again)).toEqual([]);
      expect(leaf.events).toEqual(['apply:？', 'apply:！！', 'abort:？']);
    });

    it('停用：那一列被收掉，工具撤回；再啟用又掛上', async () => {
      const { leaf, list } = await boot();
      expect(mountedState(leaf, await list(row("    suffix: '？'\n")))).toEqual({
        dropped: [],
        events: ['apply:？'],
        tools: [V2_FIXTURE_TOOL],
      });
      const off = await list(row("    suffix: '？'\n", '  disabled: true\n'));
      expect(droppedOf(off)).toEqual([]);
      await expect.poll(() => leaf.root.tree.kernelTools(V2_FIXTURE_ID)).toEqual([]);
      expect(leaf.events).toContain('abort:？');
      expect(droppedOf(await list(row("    suffix: '？'\n")))).toEqual([]);
      expect(leaf.root.tree.kernelTools(V2_FIXTURE_ID)).toEqual([V2_FIXTURE_TOOL]);
    });

    it('葉子拒掛：提交被拒，原因進 dropped，舊的那一列沒動', async () => {
      const { leaf, list } = await boot();
      expect(mountedState(leaf, await list(row("    suffix: '？'\n")))).toEqual({
        dropped: [],
        events: ['apply:？'],
        tools: [V2_FIXTURE_TOOL],
      });
      const result = await list(row('    refuse: true\n'));
      expect(result.dropped.map((one) => one.id)).toEqual([V2_FIXTURE_ID]);
      expect(result.dropped[0]?.stage).toBe('apply');
      expect(result.dropped[0]?.message).toContain('照設定拒絕掛上');
      expect(leaf.root.tree.kernelTools(V2_FIXTURE_ID)).toEqual([V2_FIXTURE_TOOL]);
      expect(leaf.events).not.toContain('abort:？');
    });

    it('宿主服務：v2 的列要的 agentLoop、fs、approvalChannel、sessionLookup 從樹上取，列起得來', async () => {
      const { leaf, list } = await boot();
      const result = await list(
        `- id: ${V2_HOST_FIXTURE_ID}\n  name: '${V2_HOST_MODULE}'\n  config: {}\n`,
      );
      expect(droppedOf(result)).toEqual([]);
      await expect.poll(() => Object.keys(seen).length, { timeout: 10_000 }).toBe(4);
      for (const name of ['agentLoop', 'fs', 'approvalChannel', 'sessionLookup']) {
        expect(seen[name] === undefined, name).toBe(false);
        expect(typeof seen[name], name).toBe(typeof leaf.root.tree.hostService(name));
      }
    });

    it('對照快照：內核那一側的列掛起來是 mounted、被拒是 dropped（apply）、停用是 disabled', async () => {
      const { leaf, list } = await boot();
      const sourceOf = (loaded: Awaited<ReturnType<typeof list>>): SnapshotSource => ({
        entries: loaded.entries,
        ids: loaded.ids,
        plugins: loaded.plugins,
        rows: loaded.rows,
        drops: loaded.dropped.map(({ id, stage }) => ({ id, stage })),
      });
      const mounted = sourceOf(await list(row("    suffix: '？'\n")));
      expect(leaf.root.tree.kernelTools(V2_FIXTURE_ID)).toEqual([V2_FIXTURE_TOOL]);
      const refused = sourceOf(await list(row('    refuse: true\n')));
      const off = sourceOf(await list(row("    suffix: '？'\n", '  disabled: true\n')));
      const find = (snapshot: ReturnType<typeof buildPluginSnapshot>) =>
        snapshot.rows.find((one) => one.id === V2_FIXTURE_ID);
      const generatedAt = new Date(0);
      expect(
        find(buildPluginSnapshot({ running: mounted, saved: mounted, generatedAt })),
      ).toMatchObject({
        running: { state: 'mounted' },
        saved: { state: 'mounted' },
      });
      expect(
        find(buildPluginSnapshot({ running: mounted, saved: refused, generatedAt })),
      ).toMatchObject({
        saved: { state: 'dropped', dropStage: 'apply' },
      });
      expect(
        find(buildPluginSnapshot({ running: mounted, saved: off, generatedAt })),
      ).toMatchObject({
        saved: { state: 'disabled' },
      });
    });
  },
);
