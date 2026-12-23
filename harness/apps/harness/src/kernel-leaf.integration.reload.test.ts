import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PairClient } from '@nexus/host-bridge';
import { afterEach, describe, expect, it } from 'vitest';

import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { failNextApply, RELOAD_BAD_ID } from './kernel-reload-bad.fixture.js';
import {
  holdNextApply,
  RELOAD_CONSUMER_ID,
  RELOAD_CONSUMER_TOOL,
} from './kernel-reload-consumer.fixture.js';
import { providerTool, RELOAD_PROVIDER_ID } from './kernel-reload-provider.fixture.js';
import { armStall, RELOAD_STALL_ID } from './kernel-reload-stall.fixture.js';
import {
  holdNextRowApply,
  RELOAD_ROW_ID,
  reloadCommand,
  reloadEarlyTool,
  reloadTool,
} from './kernel-reload-row.fixture.js';
import { SERVICE_PROVIDER_ID } from './kernel-service-provider.fixture.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { createLeafRoot } from './leaf-root.js';
import type { LeafRoot } from './leaf-root.js';
import { loadPluginConfig } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';

const ROW_MODULE = import.meta.resolve('./kernel-reload-row.fixture.ts');
const MODULES: Readonly<Record<string, string>> = {
  [RELOAD_STALL_ID]: import.meta.resolve('./kernel-reload-stall.fixture.ts'),
  [RELOAD_ROW_ID]: ROW_MODULE,
  [RELOAD_CONSUMER_ID]: import.meta.resolve('./kernel-reload-consumer.fixture.ts'),
  [RELOAD_BAD_ID]: import.meta.resolve('./kernel-reload-bad.fixture.ts'),
  [RELOAD_PROVIDER_ID]: import.meta.resolve('./kernel-reload-provider.fixture.ts'),
  [SERVICE_PROVIDER_ID]: import.meta.resolve('./kernel-service-provider.fixture.ts'),
  goal: '@nexus/plugin-goal',
  memory: '@nexus/plugin-memory',
  skills: '@nexus/plugin-skills',
  'session-persistence': '@nexus/core/session-persistence',
};

interface Booted {
  readonly composition: Composition;
  readonly root: LeafRoot;
  readonly logs: string[];
  list(rows: Readonly<Record<string, object>>): Promise<LoadedPluginConfig>;
  holdDispose(plugin: string): { readonly reached: Promise<void>; release(): void };
  flushReplies(): Promise<void>;
  reported(plugin: string, outcome: 'applied' | 'disposed'): number;
  treesSent(): number;
}

const dirs: string[] = [];
const booted: { close(): Promise<void> }[] = [];

afterEach(async () => {
  for (const one of booted.splice(0)) await one.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function boot(): Promise<Booted> {
  const composition = await Composition.start(kernelTreeDocument());
  const root = createLeafRoot({ toolGateGrants: new Set([ROW_MODULE]) });
  const logs: string[] = [];
  const holder: { client?: PairClient } = {};
  const mounted = new Map<number, string>();
  const reports: string[] = [];
  let trees = 0;
  const leaf = createKernelLeaf(
    root.tree,
    async (body) => {
      await holder.client?.call('report', { ...body });
      reports.push(`${mounted.get(body.row) ?? ''}:${body.outcome}`);
    },
    async (rows, host) => {
      const sent = holder.client?.call('tree', { rows: rows as never, host: host as never });
      trees += 1;
      await sent;
    },
    (line) => logs.push(line),
  );
  const methods = leaf.methods();
  const holds = new Map<string, (deliver: () => void) => void>();
  const client = await PairClient.connect({
    socketPath: composition.pairSocket,
    startupDeadlineMs: 20_000,
    register: { tools: [], hooks: [] },
    methods: {
      begin: methods.begin,
      apply: (payload) => {
        const { row, plugin } = payload as { row: number; plugin: string };
        mounted.set(row, plugin);
        return methods.apply(payload);
      },
      dispose: (payload) => {
        const plugin = mounted.get((payload as { row: number }).row) ?? '';
        const hold = holds.get(plugin);
        if (hold === undefined) return methods.dispose(payload);
        holds.delete(plugin);
        hold(() => methods.dispose(payload));
        return null;
      },
    },
  });
  holder.client = client;
  await until(
    '葉子握手成功',
    () => composition.log().includes('葉子握手成功'),
    () => composition.log(),
  );
  const dir = mkdtempSync(join(tmpdir(), 'nexus-kernel-reload-'));
  dirs.push(dir);
  chmodSync(dir, 0o700);
  const shipped = join(dir, 'cordis.yml');
  booted.push({
    async close() {
      client.close();
      await root.dispose().catch(() => undefined);
      await composition.stop();
    },
  });
  return {
    composition,
    root,
    logs,
    reported: (plugin, outcome) => reports.filter((one) => one === `${plugin}:${outcome}`).length,
    treesSent: () => trees,
    list(rows) {
      const yaml = Object.entries(rows)
        .map(
          ([id, config]) =>
            `- id: ${id}\n  name: '${MODULES[id]!}'\n  config: ${JSON.stringify(config)}\n`,
        )
        .join('');
      writeFileSync(shipped, yaml, { mode: 0o600 });
      chmodSync(shipped, 0o600);
      return loadPluginConfig(
        { shipped, overlays: [], warn: () => undefined },
        { tree: root.tree },
      );
    },
    holdDispose(plugin) {
      let reach!: () => void;
      let deliver: (() => void) | undefined;
      const reached = new Promise<void>((resolve) => (reach = resolve));
      holds.set(plugin, (send) => {
        deliver = send;
        reach();
      });
      return { reached, release: () => deliver?.() };
    },
    async flushReplies() {
      await client
        .call('take_service', { row: '沒有這一列', service: 'hostPool' })
        .catch(() => undefined);
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

const registered = (one: Booted, id: string) => ({
  tools: one.root.tree.kernelTools(id),
  gates: one.root.tree.kernelGates(id),
  commands: one.root.tree.kernelRegistrations(id).commands,
});

const ofLabel = (label: string) => ({
  tools: [reloadTool(label)],
  gates: 1,
  commands: [reloadCommand(label)],
});

const listed = (list: LoadedPluginConfig, id: string) => ({
  disabled: list.plugins.find((entry) => list.rows.get(entry)?.id === id)?.disabled === true,
  dropped: list.dropped.map((row) => row.id),
});

async function listReturnedWhileHeld(
  one: Booted,
  reading: Promise<LoadedPluginConfig>,
  reached: Promise<void>,
  id: string,
): Promise<ReturnType<typeof registered> | undefined> {
  let seen: ReturnType<typeof registered> | undefined;
  const returned = reading.then(() => {
    seen = registered(one, id);
  });
  // 讀清單先回來、舊列根本沒停住時，也要當場走到斷言。
  await Promise.race([reached, returned]);
  await one.flushReplies();
  return seen;
}

const rows = (label: string, onDispose: 'none' | 'hold' | 'never' | 'throw' = 'none') => ({
  [RELOAD_STALL_ID]: {},
  [RELOAD_ROW_ID]: { label, onDispose },
});

function snapshotOnReturn<T>(reading: Promise<LoadedPluginConfig>, look: () => T) {
  let seen: { value: T } | undefined;
  const done = reading.then((list) => {
    seen = { value: look() };
    return list;
  });
  return { done, seen: () => seen?.value };
}

async function reportedAndFlushed(one: Booted, ready: () => boolean): Promise<void> {
  await until('葉子回報送達', ready, () => one.composition.log());
  await one.flushReplies();
}

async function rejectAfterApplied(
  one: Booted,
  list: Readonly<Record<string, object>>,
  plugin: string,
): Promise<void> {
  const before = one.reported(plugin, 'applied');
  const bad = failNextApply();
  const reading = one.list({ ...list, [RELOAD_BAD_ID]: {} });
  await reportedAndFlushed(one, () => one.reported(plugin, 'applied') > before);
  bad.release();
  const rejected = await reading;
  expect(rejected.dropped.find((row) => row.id === RELOAD_BAD_ID)?.message).toContain(
    `${RELOAD_BAD_ID}：掛上時拋錯`,
  );
  expect(listed(rejected, plugin).disabled).toBe(true);
}

const rejectedRow = {
  [RELOAD_STALL_ID]: {},
  [RELOAD_ROW_ID]: { label: 'b', onDisposeLate: 'hold' },
};

const toolsOf = (one: Booted) => ({
  provider: one.root.tree.kernelTools(RELOAD_PROVIDER_ID),
  consumer: one.root.tree.kernelTools(RELOAD_CONSUMER_ID),
});

describe.skipIf(BIN === undefined)(
  '重讀清單回來時舊列已經交接完（真的樹、真的葉子薄層、真的內核，#4353）',
  { timeout: 60_000 },
  () => {
    it('舊列停在收回途中：讀清單等它收完，回來時是新設定的工具、閘門與命令', async () => {
      const one = await boot();
      await one.list(rows('a', 'hold'));
      expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('a'));
      const stall = armStall();
      const reading = one.list(rows('b'));
      expect(
        await listReturnedWhileHeld(one, reading, stall.reached, RELOAD_ROW_ID),
      ).toBeUndefined();
      expect(registered(one, RELOAD_ROW_ID)).toEqual({ tools: [], gates: 0, commands: [] });
      stall.release();
      expect(listed(await reading, RELOAD_ROW_ID)).toEqual({ disabled: false, dropped: [] });
      expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('b'));
    });

    it('停點只攔 `hold` 的列：佈好停點、收 `none` 的列，不用放行就收得完', async () => {
      const one = await boot();
      await one.list(rows('a'));
      armStall();
      expect(listed(await one.list(rows('c')), RELOAD_ROW_ID)).toEqual({
        disabled: false,
        dropped: [],
      });
    });

    it('goal：舊列還沒開始收，讀清單也不先回來', async () => {
      const one = await boot();
      await one.list({ goal: {} });
      const held = one.holdDispose('goal');
      const reading = one.list({ goal: { defaultMaxGoalRounds: 3 } });
      expect(await listReturnedWhileHeld(one, reading, held.reached, 'goal')).toBeUndefined();
      held.release();
      expect(listed(await reading, 'goal')).toEqual({ disabled: false, dropped: [] });
      expect(registered(one, 'goal').commands).toEqual(['goal']);
      expect(one.root.tree.kernelServices('goal')).toEqual(['goals']);
    });

    it('舊列收回時拋錯：新列照樣接手', async () => {
      const one = await boot();
      await one.list(rows('a', 'throw'));
      expect(listed(await one.list(rows('b')), RELOAD_ROW_ID)).toEqual({
        disabled: false,
        dropped: [],
      });
      expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('b'));
      // 組合行程的 stderr 跟橋是兩條管子，回覆到了日誌未必到了。
      await until(
        '收回的錯寫進組合行程的日誌',
        () => one.composition.log().includes('收回時拋錯'),
        () => one.composition.log(),
      );
    });

    it('舊列永遠收不完：內核到時限斷橋、日誌指名那一列，讀清單回來是整份掉了，不是靜默少一列', async () => {
      const one = await boot();
      await one.list(rows('a', 'never'));
      const list = await one.list(rows('b'));
      expect(list.dropped.map((row) => row.id)).toEqual([RELOAD_STALL_ID, RELOAD_ROW_ID]);
      expect(list.dropped[1]?.message).toContain('連線斷了');
      await until(
        '時限寫進組合行程的日誌',
        () => /reload-row[^\n]*收尾超過時限/.test(one.composition.log()),
        () => one.composition.log(),
      );
    });

    it('設定沒變的重讀：不重掛，也不等', async () => {
      const one = await boot();
      await one.list(rows('a'));
      const held = one.holdDispose(RELOAD_ROW_ID);
      expect(listed(await one.list(rows('a')), RELOAD_ROW_ID)).toEqual({
        disabled: false,
        dropped: [],
      });
      expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('a'));
      expect(one.logs.filter((line) => line.includes('收掉'))).toEqual([]);
      held.release();
    });

    it('改了提供者的設定：依賴它、設定沒變的那一列重掛完了才回', async () => {
      const one = await boot();
      const both = (provider: object) => ({
        [SERVICE_PROVIDER_ID]: provider,
        [RELOAD_CONSUMER_ID]: {},
      });
      await one.list(both({}));
      const apply = holdNextApply();
      const reading = one.list(both({ omit: false }));
      expect(
        await listReturnedWhileHeld(one, reading, apply.reached, RELOAD_CONSUMER_ID),
      ).toBeUndefined();
      apply.release();
      expect(listed(await reading, RELOAD_CONSUMER_ID)).toEqual({ disabled: false, dropped: [] });
      expect(registered(one, RELOAD_CONSUMER_ID).tools).toEqual([RELOAD_CONSUMER_TOOL]);
    });

    it('一列掛上就失敗、另一列還沒回：當場回、指名失敗那一列；改好再讀也不等被放棄的那一列', async () => {
      const one = await boot();
      const base = (row: object) => ({
        [SERVICE_PROVIDER_ID]: {},
        [RELOAD_STALL_ID]: {},
        [RELOAD_ROW_ID]: row,
      });
      await one.list(base({ label: 'a' }));
      const apply = holdNextApply();
      const failed = await one.list({
        ...base({ label: 'b', fail: true }),
        [RELOAD_CONSUMER_ID]: {},
      });
      expect(failed.dropped.find((row) => row.id === RELOAD_ROW_ID)?.message).toContain(
        `${RELOAD_ROW_ID}：掛上時拋錯`,
      );
      await apply.reached;
      const fixed = await one.list({ ...base({ label: 'c' }), [RELOAD_CONSUMER_ID]: {} });
      expect(fixed.dropped).toEqual([]);
      expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('c'));
      expect(registered(one, RELOAD_CONSUMER_ID).tools).toEqual([RELOAD_CONSUMER_TOOL]);
      apply.release();
    });

    for (const [name, initial] of [
      ['原本就有的列換設定被退回', rows('a')],
      ['新加的列被退回', { [RELOAD_STALL_ID]: {} }],
    ] as const) {
      it(`${name}、候選停在登記之後的收回：改好那次等它收完，回來是新的`, async () => {
        const one = await boot();
        await one.list(initial);
        const stall = armStall();
        await rejectAfterApplied(one, rejectedRow, RELOAD_ROW_ID);
        await stall.reached;
        const applied = one.reported(RELOAD_ROW_ID, 'applied');
        const gone = one.reported(RELOAD_ROW_ID, 'disposed');
        const fixed = snapshotOnReturn(one.list(rows('c')), () => registered(one, RELOAD_ROW_ID));
        const replaced = RELOAD_ROW_ID in initial ? 1 : 0;
        await reportedAndFlushed(
          one,
          () =>
            one.reported(RELOAD_ROW_ID, 'applied') > applied &&
            one.reported(RELOAD_ROW_ID, 'disposed') >= gone + replaced,
        );
        stall.release();
        expect(listed(await fixed.done, RELOAD_ROW_ID)).toEqual({ disabled: false, dropped: [] });
        expect(fixed.seen()).toEqual(ofLabel('c'));
        await one.flushReplies();
        expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('c'));
      });
    }

    it('被放棄的提供者已掛上、依賴它的列還在 `apply`：改好那次等兩列收完', async () => {
      const one = await boot();
      const both = (label: string) => ({
        [RELOAD_PROVIDER_ID]: { label },
        [RELOAD_CONSUMER_ID]: {},
      });
      const apply = holdNextApply();
      await rejectAfterApplied(one, both('1'), RELOAD_PROVIDER_ID);
      await apply.reached;
      const applied = one.reported(RELOAD_CONSUMER_ID, 'applied');
      const fixed = snapshotOnReturn(one.list(both('2')), () => toolsOf(one));
      await reportedAndFlushed(one, () => one.reported(RELOAD_CONSUMER_ID, 'applied') > applied);
      apply.release();
      expect((await fixed.done).dropped).toEqual([]);
      const wanted = { provider: [providerTool('2')], consumer: [RELOAD_CONSUMER_TOOL] };
      expect(fixed.seen()).toEqual(wanted);
      await one.flushReplies();
      expect(toolsOf(one)).toEqual(wanted);
    });

    it('被放棄的列依賴這次要換掉的提供者：改好那次要等它的 `apply` 回來', async () => {
      const one = await boot();
      await one.list({ [RELOAD_PROVIDER_ID]: { label: '0' } });
      const apply = holdNextApply();
      const bad = failNextApply();
      const rejected = one.list({
        [RELOAD_PROVIDER_ID]: { label: '0' },
        [RELOAD_CONSUMER_ID]: {},
        [RELOAD_BAD_ID]: {},
      });
      await apply.reached;
      bad.release();
      await rejected;
      const applied = one.reported(RELOAD_PROVIDER_ID, 'applied');
      const fixed = snapshotOnReturn(one.list({ [RELOAD_PROVIDER_ID]: { label: '2' } }), () =>
        toolsOf(one),
      );
      await reportedAndFlushed(one, () => one.reported(RELOAD_PROVIDER_ID, 'applied') > applied);
      expect(fixed.seen()).toBeUndefined();
      apply.release();
      expect((await fixed.done).dropped).toEqual([]);
      expect(fixed.seen()).toEqual({ provider: [providerTool('2')], consumer: [] });
    });

    it('退回之後把那一列拿掉：等候選收完，回來時沒有它的登記', async () => {
      const one = await boot();
      await one.list({ [RELOAD_STALL_ID]: {} });
      const stall = armStall();
      await rejectAfterApplied(one, rejectedRow, RELOAD_ROW_ID);
      await stall.reached;
      const sent = one.treesSent();
      const removed = snapshotOnReturn(one.list({ [RELOAD_STALL_ID]: {} }), () =>
        registered(one, RELOAD_ROW_ID),
      );
      await reportedAndFlushed(one, () => one.treesSent() > sent);
      stall.release();
      await removed.done;
      expect(removed.seen()).toEqual({ tools: [], gates: 0, commands: [] });
    });

    it('退回之後拿掉的列還停在 `apply`：不等它，它晚回來讀到的也不變', async () => {
      const one = await boot();
      const base = { [SERVICE_PROVIDER_ID]: {} };
      await one.list(base);
      const apply = holdNextApply();
      const bad = failNextApply();
      const rejected = one.list({ ...base, [RELOAD_CONSUMER_ID]: {}, [RELOAD_BAD_ID]: {} });
      await apply.reached;
      bad.release();
      await rejected;
      const applied = one.reported(RELOAD_CONSUMER_ID, 'applied');
      expect((await one.list(base)).dropped).toEqual([]);
      expect(toolsOf(one)).toEqual({ provider: [], consumer: [] });
      const dispose = one.holdDispose(RELOAD_CONSUMER_ID);
      apply.release();
      await dispose.reached;
      await reportedAndFlushed(one, () => one.reported(RELOAD_CONSUMER_ID, 'applied') > applied);
      expect(toolsOf(one)).toEqual({ provider: [], consumer: [] });
      dispose.release();
    });

    it('只在被退回的清單上的插件，晚回來也不接手', async () => {
      const one = await boot();
      const base = { [SERVICE_PROVIDER_ID]: {} };
      await one.list(base);
      const apply = holdNextApply();
      const bad = failNextApply();
      const rejected = one.list({ ...base, [RELOAD_CONSUMER_ID]: {}, [RELOAD_BAD_ID]: {} });
      await apply.reached;
      bad.release();
      await rejected;
      const applied = one.reported(RELOAD_CONSUMER_ID, 'applied');
      const dispose = one.holdDispose(RELOAD_CONSUMER_ID);
      apply.release();
      await dispose.reached;
      await reportedAndFlushed(one, () => one.reported(RELOAD_CONSUMER_ID, 'applied') > applied);
      expect(toolsOf(one)).toEqual({ provider: [], consumer: [] });
      dispose.release();
    });

    it('拿掉的正式列還沒收完：等它收完才回', async () => {
      const one = await boot();
      await one.list(rows('a'));
      const held = one.holdDispose(RELOAD_ROW_ID);
      const reading = one.list({ [RELOAD_STALL_ID]: {} });
      expect(
        await listReturnedWhileHeld(one, reading, held.reached, RELOAD_ROW_ID),
      ).toBeUndefined();
      held.release();
      await reading;
      expect(registered(one, RELOAD_ROW_ID)).toEqual({ tools: [], gates: 0, commands: [] });
    });

    it('退回後改回原設定：那一列一直持有登記，不等被放棄的候選', async () => {
      const one = await boot();
      await one.list(rows('a'));
      const stall = armStall();
      await rejectAfterApplied(one, rejectedRow, RELOAD_ROW_ID);
      await stall.reached;
      expect(listed(await one.list(rows('a')), RELOAD_ROW_ID)).toEqual({
        disabled: false,
        dropped: [],
      });
      expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('a'));
      stall.release();
    });

    for (const registers of ['none', 'tools', 'all'] as const) {
      const config = (label: string) => ({
        [RELOAD_STALL_ID]: {},
        [RELOAD_ROW_ID]: { label, registers },
      });
      const wanted = (label: string) => ({
        tools: registers === 'none' ? [] : [reloadTool(label)],
        gates: registers === 'all' ? 1 : 0,
        commands: registers === 'all' ? [reloadCommand(label)] : [],
      });
      for (const [official, label] of [
        ['沒重掛（改回原設定）', 'a'],
        ['重掛（改成另一份）', 'c'],
      ] as const) {
        it(`正式列登記 ${registers}、${official}，候選已 \`applied\`：讀到正式列那一份`, async () => {
          const one = await boot();
          await one.list(config('a'));
          const stall = armStall();
          await rejectAfterApplied(one, rejectedRow, RELOAD_ROW_ID);
          await stall.reached;
          const applied = one.reported(RELOAD_ROW_ID, 'applied');
          const gone = one.reported(RELOAD_ROW_ID, 'disposed');
          const fixed = snapshotOnReturn(one.list(config(label)), () =>
            registered(one, RELOAD_ROW_ID),
          );
          if (label === 'c') {
            await reportedAndFlushed(
              one,
              () =>
                one.reported(RELOAD_ROW_ID, 'applied') > applied &&
                one.reported(RELOAD_ROW_ID, 'disposed') > gone,
            );
            stall.release();
          }
          expect((await fixed.done).dropped).toEqual([]);
          expect(fixed.seen()).toEqual(wanted(label));
          stall.release();
          await one.flushReplies();
          expect(registered(one, RELOAD_ROW_ID)).toEqual(wanted(label));
        });

        it(`正式列登記 ${registers}、${official}，候選還在 \`apply\`：讀到正式列那一份`, async () => {
          const one = await boot();
          await one.list(config('a'));
          const stall = armStall();
          const apply = holdNextRowApply();
          const bad = failNextApply();
          const rejected = one.list({ ...rejectedRow, [RELOAD_BAD_ID]: {} });
          await apply.reached;
          bad.release();
          expect(listed(await rejected, RELOAD_ROW_ID).disabled).toBe(true);
          expect((await one.list(config(label))).dropped).toEqual([]);
          expect(registered(one, RELOAD_ROW_ID)).toEqual(wanted(label));
          apply.release();
          await stall.reached;
          expect(registered(one, RELOAD_ROW_ID)).toEqual(wanted(label));
          stall.release();
        });
      }
    }

    it('正式列的依賴被拿掉、被退回的候選停在收回途中：讀清單等它收完，那一列判停用', async () => {
      const one = await boot();
      await one.list(rows('a'));
      const stall = armStall();
      await rejectAfterApplied(one, rejectedRow, RELOAD_ROW_ID);
      await stall.reached;
      const sent = one.treesSent();
      const reading = one.list({ [RELOAD_ROW_ID]: { label: 'a' } });
      const returned = snapshotOnReturn(reading, () => registered(one, RELOAD_ROW_ID));
      await reportedAndFlushed(one, () => one.treesSent() > sent);
      expect(returned.seen()).toBeUndefined();
      stall.release();
      expect(listed(await returned.done, RELOAD_ROW_ID).disabled).toBe(true);
      expect(returned.seen()).toEqual({ tools: [], gates: 0, commands: [] });
    });

    it('沒有任何登記的列換成有登記的設定：新的接手', async () => {
      const one = await boot();
      await one.list({ [RELOAD_STALL_ID]: {}, [RELOAD_ROW_ID]: { registers: 'none' } });
      expect(registered(one, RELOAD_ROW_ID)).toEqual({ tools: [], gates: 0, commands: [] });
      await one.list(rows('b'));
      expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('b'));
    });

    it('接手的那一列第二筆登記失敗：第一筆也收回，那一列判停用', async () => {
      const one = await boot();
      await one.list(rows('a'));
      const loaded = await one.list({
        [RELOAD_STALL_ID]: {},
        [RELOAD_ROW_ID]: { label: 'b', registers: 'clash' },
      });
      expect(listed(loaded, RELOAD_ROW_ID).disabled).toBe(true);
      expect(registered(one, RELOAD_ROW_ID)).toEqual({ tools: [], gates: 0, commands: [] });
      expect(one.logs.join('\n')).toContain('接手的那一列登記失敗');
    });

    const row = (config: object) => ({ [RELOAD_STALL_ID]: {}, [RELOAD_ROW_ID]: config });
    const clash = { label: 'b', registers: 'clash' };
    const nothing = { tools: [], gates: 0, commands: [] };

    it('沒有登記的列換成接手失敗的設定：之後改好、改回沒有登記都收得下', async () => {
      const one = await boot();
      await one.list(row({ registers: 'none' }));
      expect(listed(await one.list(row(clash)), RELOAD_ROW_ID).disabled).toBe(true);
      expect(listed(await one.list(row(clash)), RELOAD_ROW_ID).disabled).toBe(true);
      expect((await one.list(row({ label: 'c' }))).dropped).toEqual([]);
      expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('c'));
      expect((await one.list(row({ registers: 'none' }))).dropped).toEqual([]);
      expect(registered(one, RELOAD_ROW_ID)).toEqual(nothing);
    });

    it('接手失敗之後，被退回的候選晚回來也不接手', async () => {
      const one = await boot();
      await one.list(row({ label: 'a' }));
      await one.list(row(clash));
      const apply = holdNextRowApply();
      const bad = failNextApply();
      const rejected = one.list({ ...row({ label: 'z' }), [RELOAD_BAD_ID]: {} });
      await apply.reached;
      bad.release();
      await rejected;
      expect(listed(await one.list(row(clash)), RELOAD_ROW_ID).disabled).toBe(true);
      const dispose = one.holdDispose(RELOAD_ROW_ID);
      apply.release();
      await dispose.reached;
      await one.flushReplies();
      expect(registered(one, RELOAD_ROW_ID)).toEqual(nothing);
      dispose.release();
    });

    it('舊候選接手失敗：之後接手成功的正式列不算掉了', async () => {
      const one = await boot();
      await one.list(row({ label: 'a' }));
      const stall = armStall();
      await rejectAfterApplied(one, row({ ...clash, onDisposeLate: 'hold' }), RELOAD_ROW_ID);
      await stall.reached;
      const official = one.holdDispose(RELOAD_ROW_ID);
      const reading = one.list(row({ label: 'c' }));
      await official.reached;
      const gone = one.reported(RELOAD_ROW_ID, 'disposed');
      official.release();
      await reportedAndFlushed(one, () => one.reported(RELOAD_ROW_ID, 'disposed') > gone);
      expect(one.logs.join('\n')).toContain('接手的那一列登記失敗');
      stall.release();
      expect((await reading).dropped).toEqual([]);
      expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('c'));
    });

    it('清單切換落盤、設定沒變的正式列就地重掛：仍等被放棄的候選收完', async () => {
      const one = await boot();
      await one.list(row({ label: 'a' }));
      const stall = armStall();
      await rejectAfterApplied(one, rejectedRow, RELOAD_ROW_ID);
      await stall.reached;
      const applied = one.reported(RELOAD_ROW_ID, 'applied');
      const switched = snapshotOnReturn(
        one.list({ 'session-persistence': {}, ...row({ label: 'a' }) }),
        () => registered(one, RELOAD_ROW_ID),
      );
      await reportedAndFlushed(one, () => one.reported(RELOAD_ROW_ID, 'applied') > applied);
      stall.release();
      expect((await switched.done).dropped).toEqual([]);
      expect(switched.seen()).toEqual(ofLabel('a'));
    });

    it('候選登記了一部分還停在 `apply`：改好那次讀到新的，不是那一部分', async () => {
      const one = await boot();
      await one.list(row({ label: 'a' }));
      const apply = holdNextRowApply();
      const bad = failNextApply();
      const rejected = one.list({ ...row({ label: 'b', early: true }), [RELOAD_BAD_ID]: {} });
      await apply.reached;
      bad.release();
      await rejected;
      expect((await one.list(row({ label: 'c' }))).dropped).toEqual([]);
      expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('c'));
      apply.release();
    });

    for (const early of [true, false])
      it(`\`apply\` 停住前後登記的，回來才一起上樹（early=${early}）`, async () => {
        const one = await boot();
        const apply = holdNextRowApply();
        const listing = one.list(row({ label: 'a', early }));
        await apply.reached;
        expect(registered(one, RELOAD_ROW_ID).tools).toEqual([]);
        apply.release();
        expect((await listing).dropped).toEqual([]);
        expect([...registered(one, RELOAD_ROW_ID).tools].sort()).toEqual(
          [...(early ? [reloadEarlyTool('a')] : []), reloadTool('a')].sort(),
        );
      });

    it('換提供者後正式列重掛失敗、候選晚回來：原因照講，改好就清掉', async () => {
      const one = await boot();
      const both = (label: string, failOn: string) => ({
        [RELOAD_PROVIDER_ID]: { label },
        [RELOAD_CONSUMER_ID]: { failOn },
      });
      await one.list(both('1', '2'));
      const apply = holdNextApply();
      const bad = failNextApply();
      const rejected = one.list({ ...both('1', '9'), [RELOAD_BAD_ID]: {} });
      await apply.reached;
      bad.release();
      await rejected;
      const failing = snapshotOnReturn(one.list(both('2', '2')), () => toolsOf(one));
      await reportedAndFlushed(one, () => one.reported(RELOAD_PROVIDER_ID, 'applied') > 1);
      apply.release();
      const reason = (list: LoadedPluginConfig) =>
        list.dropped.find((entry) => entry.id === RELOAD_CONSUMER_ID)?.message;
      expect(reason(await failing.done)).toContain('遇到提供者 2 就拋錯');
      expect(reason(await one.list(both('2', '2')))).toContain('遇到提供者 2 就拋錯');
      expect((await one.list(both('2', ''))).dropped).toEqual([]);
      const without = await one.list({ [RELOAD_CONSUMER_ID]: {} });
      expect(listed(without, RELOAD_CONSUMER_ID)).toEqual({ disabled: true, dropped: [] });
    });

    for (const [plugin, broken] of [
      ['memory', ['relative/AGENTS.md']],
      ['skills', ['/nexus-test/skills', '/nexus-test/skills']],
    ] as const) {
      it(`${plugin} 的設定登記失敗之後改好：收得下`, async () => {
        const one = await boot();
        const sources = (list: readonly string[]) => ({ [plugin]: { sources: list } });
        expect((await one.list(sources(['/nexus-test/a']))).dropped).toEqual([]);
        expect(listed(await one.list(sources(broken)), plugin).disabled).toBe(true);
        expect(listed(await one.list(sources(['/nexus-test/b'])), plugin)).toEqual({
          disabled: false,
          dropped: [],
        });
      });
    }
  },
);
