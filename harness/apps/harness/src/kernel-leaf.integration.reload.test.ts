import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PairClient } from '@nexus/host-bridge';
import { afterEach, describe, expect, it } from 'vitest';

import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { shippedPlugins } from './fixtures.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { RELOAD_GUARD_ID } from './kernel-reload-guard.fixture.js';
import { RELOAD_HOSTVER_GUARD_ID } from './kernel-reload-hostver-guard.fixture.js';
import { RELOAD_HOSTVER_ID } from './kernel-reload-hostver.fixture.js';
import { RELOAD_LATE_ID, RELOAD_LATE_TOOL } from './kernel-reload-late.fixture.js';
import { RELOAD_THREAD_GUARD_ID } from './kernel-reload-thread-guard.fixture.js';
import { RELOAD_THREAD_ID } from './kernel-reload-thread.fixture.js';
import { failNextApply, RELOAD_BAD_ID } from './kernel-reload-bad.fixture.js';
import {
  holdNextApply,
  RELOAD_CONSUMER_ID,
  RELOAD_CONSUMER_TOOL,
} from './kernel-reload-consumer.fixture.js';
import { RELOAD_OPTIONAL_ID } from './kernel-reload-optional.fixture.js';
import { RELOAD_PROVIDER_ID } from './kernel-reload-provider.fixture.js';
import { armStall, RELOAD_STALL_ID } from './kernel-reload-stall.fixture.js';
import { RELOAD_ROW_ID, reloadCommand, reloadTool } from './kernel-reload-row.fixture.js';
import { SERVICE_PROVIDER_ID } from './kernel-service-provider.fixture.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { createLeafRoot } from './leaf-root.js';
import type { LeafRoot } from './leaf-root.js';
import { loadPluginConfig } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { AssemblyDropError } from './agent-factory.js';
import { auditStartupEntries, optionalEntriesOf } from './startup-audit.js';

const ROW_MODULE = import.meta.resolve('./kernel-reload-row.fixture.ts');
const MODULES: Readonly<Record<string, string>> = {
  [RELOAD_STALL_ID]: import.meta.resolve('./kernel-reload-stall.fixture.ts'),
  [RELOAD_ROW_ID]: ROW_MODULE,
  [RELOAD_CONSUMER_ID]: import.meta.resolve('./kernel-reload-consumer.fixture.ts'),
  [RELOAD_BAD_ID]: import.meta.resolve('./kernel-reload-bad.fixture.ts'),
  [RELOAD_PROVIDER_ID]: import.meta.resolve('./kernel-reload-provider.fixture.ts'),
  [SERVICE_PROVIDER_ID]: import.meta.resolve('./kernel-service-provider.fixture.ts'),
  [RELOAD_GUARD_ID]: import.meta.resolve('./kernel-reload-guard.fixture.ts'),
  [RELOAD_OPTIONAL_ID]: import.meta.resolve('./kernel-reload-optional.fixture.ts'),
  [RELOAD_LATE_ID]: import.meta.resolve('./kernel-reload-late.fixture.ts'),
  [RELOAD_THREAD_ID]: import.meta.resolve('./kernel-reload-thread.fixture.ts'),
  [RELOAD_THREAD_GUARD_ID]: import.meta.resolve('./kernel-reload-thread-guard.fixture.ts'),
  [RELOAD_HOSTVER_ID]: import.meta.resolve('./kernel-reload-hostver.fixture.ts'),
  [RELOAD_HOSTVER_GUARD_ID]: import.meta.resolve('./kernel-reload-hostver-guard.fixture.ts'),
  goal: '@nexus/plugin-goal',
};

/** 列 id 尾巴的 `-2`、`-3` 是同一個模組再掛一列。 */
const moduleOf = (id: string): string => MODULES[id.replace(/-\d+$/u, '')]!;

interface Booted {
  /** 這個葉子死掉。 */
  die(): void;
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
  for (const one of booted.splice(0).reverse()) await one.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** 給 `existing` 就是同一個組合行程補起的下一個葉子。 */
async function boot(existing?: Composition): Promise<Booted> {
  const composition = existing ?? (await Composition.start(kernelTreeDocument()));
  const shaken = composition.log().split('葉子握手成功').length;
  existing?.announceLeaf();
  const root = createLeafRoot({ toolGateGrants: new Set([ROW_MODULE]) });
  const logs: string[] = [];
  if (existing !== undefined) {
    // 真的對話行程在接橋之前讀過一次清單，認得舊列的模組；這裡直接交給它。
    const known = new Map<string, unknown>();
    known.set('goal', await import(moduleOf('goal')));
    const fromList = root.tree.kernelModuleOf.bind(root.tree);
    root.tree.kernelModuleOf = (id) => fromList(id) ?? known.get(id);
  }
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
      return sent;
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
    () => composition.log().split('葉子握手成功').length > shaken,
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
      if (existing === undefined) await composition.stop();
    },
  });
  return {
    die: () => client.close(),
    composition,
    root,
    logs,
    reported: (plugin, outcome) => reports.filter((one) => one === `${plugin}:${outcome}`).length,
    treesSent: () => trees,
    list(rows) {
      const yaml = Object.entries(rows)
        .map(
          ([id, config]) =>
            `- id: ${id}\n  name: '${moduleOf(id)}'\n  config: ${JSON.stringify(config)}\n`,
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
  await Promise.race([reached, returned]);
  await one.flushReplies();
  return seen;
}

const rows = (label: string, onDispose: 'none' | 'hold' | 'never' | 'throw' = 'none') => ({
  [RELOAD_STALL_ID]: {},
  [RELOAD_ROW_ID]: { label, onDispose },
});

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
  [RELOAD_ROW_ID]: { label: 'b', onFirstDispose: 'hold' },
};

const ROW2 = `${RELOAD_ROW_ID}-2`;
const ROW3 = `${RELOAD_ROW_ID}-3`;
const CONSUMER2 = `${RELOAD_CONSUMER_ID}-2`;
const NOTHING = { tools: [], gates: 0, commands: [] };

const droppedOf = (list: LoadedPluginConfig) =>
  list.dropped.map(({ id, message }) => ({ id, message }));

/** `id` 那一列掉了，原因是 `tool` 這個名字已經被登記；別的列沒掉。 */
function expectCollision(list: LoadedPluginConfig, id: string, tool: string): void {
  expect(list.dropped.map((row) => row.id)).toEqual([id]);
  expect(list.dropped[0]?.message).toContain(tool);
  expect(list.dropped[0]?.message).toContain('已經由');
}

const withStall = (rows_: Readonly<Record<string, object>>) => ({
  [RELOAD_STALL_ID]: {},
  ...rows_,
});

describe.skipIf(BIN === undefined)(
  '重讀清單：內核指名哪一列算數，收斂才回（真的樹、真的葉子薄層、真的內核，#4401）',
  { timeout: 60_000 },
  () => {
    describe('改一列設定', () => {
      it('舊列停在收回途中：讀清單等它收完，回來時是新設定的工具、閘門與命令', async () => {
        const one = await boot();
        await one.list(rows('a', 'hold'));
        const stall = armStall();
        const reading = one.list(rows('b'));
        expect(
          await listReturnedWhileHeld(one, reading, stall.reached, RELOAD_ROW_ID),
        ).toBeUndefined();
        stall.release();
        expect(droppedOf(await reading)).toEqual([]);
        expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('b'));
      });

      it('goal：舊列還沒開始收，讀清單也不先回來', async () => {
        const one = await boot();
        await one.list({ goal: {} });
        const held = one.holdDispose('goal');
        const reading = one.list({ goal: { defaultMaxGoalRounds: 3 } });
        expect(await listReturnedWhileHeld(one, reading, held.reached, 'goal')).toBeUndefined();
        held.release();
        expect(droppedOf(await reading)).toEqual([]);
        expect(registered(one, 'goal').commands).toEqual(['goal']);
        expect(one.root.tree.kernelServices('goal')).toEqual(['goals']);
      });

      it('舊列收回時拋錯：新列照樣接手，錯寫進組合行程的日誌', async () => {
        const one = await boot();
        await one.list(rows('a', 'throw'));
        expect(droppedOf(await one.list(rows('b')))).toEqual([]);
        expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('b'));
        await until(
          '收回的錯寫進組合行程的日誌',
          () => one.composition.log().includes('收回時拋錯'),
          () => one.composition.log(),
        );
      });

      it('舊列永遠收不完：到時限斷橋、日誌指名那一列，整份掉了，不是靜默少一列', async () => {
        const one = await boot();
        await one.list(rows('a', 'never'));
        const list = await one.list(rows('b'));
        expect(list.dropped.map((row) => row.id)).toEqual([RELOAD_STALL_ID, RELOAD_ROW_ID]);
        expect(list.dropped[1]?.message).toContain('連線斷了');
        await until(
          '時限寫進組合行程的日誌',
          () => /reload-row[^\n]*收尾超過時限/u.test(one.composition.log()),
          () => one.composition.log(),
        );
      });

      it('設定沒變的重讀：不重掛，也不等', async () => {
        const one = await boot();
        await one.list(rows('a'));
        const held = one.holdDispose(RELOAD_ROW_ID);
        expect(droppedOf(await one.list(rows('a')))).toEqual([]);
        expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('a'));
        expect(one.logs.filter((line) => line.includes('收掉'))).toEqual([]);
        held.release();
      });

      it('依賴它的列設定沒變：重掛完了才回', async () => {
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
        expect(droppedOf(await reading)).toEqual([]);
        expect(registered(one, RELOAD_CONSUMER_ID).tools).toEqual([RELOAD_CONSUMER_TOOL]);
      });
    });

    describe('被退回', () => {
      it('改壞被退回、馬上改好（候選還沒收完）：只讀到改好的', async () => {
        const one = await boot();
        await one.list(rows('a'));
        const stall = armStall();
        await rejectAfterApplied(one, rejectedRow, RELOAD_ROW_ID);
        await stall.reached;
        expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('a'));
        expect(droppedOf(await one.list(rows('c')))).toEqual([]);
        expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('c'));
        stall.release();
        expect(droppedOf(await one.list(rows('c')))).toEqual([]);
        expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('c'));
      });

      it('只在被退回的清單上的列，晚回來也不接手', async () => {
        const one = await boot();
        await one.list(withStall({}));
        const apply = holdNextApply();
        const bad = failNextApply();
        const rejected = one.list({
          [RELOAD_STALL_ID]: {},
          [SERVICE_PROVIDER_ID]: {},
          [RELOAD_CONSUMER_ID]: {},
          [RELOAD_BAD_ID]: {},
        });
        await apply.reached;
        bad.release();
        await rejected;
        apply.release();
        expect(droppedOf(await one.list(withStall({})))).toEqual([]);
        expect(registered(one, RELOAD_CONSUMER_ID).tools).toEqual([]);
      });
    });

    describe('對話行程死掉、補起之後', () => {
      it('補起的葉子讀到改過的設定：等掛回去的舊列收完才回，/goal 在', async () => {
        const first = await boot();
        await first.list({ goal: { defaultMaxGoalRounds: 3 } });
        first.die();
        await until(
          '內核看到橋斷了',
          () => first.composition.log().includes('葉子斷線，換到世代'),
          () => first.composition.log(),
        );
        const one = await boot(first.composition);
        await until(
          '舊設定的列掛回新葉子',
          () => one.reported('goal', 'applied') > 0,
          () => one.composition.log(),
        );
        const held = one.holdDispose('goal');
        const reading = one.list({ goal: { defaultMaxGoalRounds: 4 } });
        expect(await listReturnedWhileHeld(one, reading, held.reached, 'goal')).toBeUndefined();
        held.release();
        expect(droppedOf(await reading)).toEqual([]);
        expect(registered(one, 'goal').commands).toEqual(['goal']);
      });
    });

    describe('撞名：只拿掉撞名的那一列，講明原因', () => {
      it('第一次起樹：清單前面的那一列拿到名字，後面的掉了，其餘照掛', async () => {
        const one = await boot();
        const list = await one.list(
          withStall({
            [RELOAD_ROW_ID]: { label: 'x' },
            [ROW2]: { label: 'x' },
            [ROW3]: { label: 'z' },
          }),
        );
        expectCollision(list, ROW2, 'reload_tool_x');
        expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('x'));
        expect(registered(one, ROW2)).toEqual(NOTHING);
        expect(registered(one, ROW3)).toEqual(ofLabel('z'));
      });

      it('新加的列撞名、改設定後撞名（舊列有沒有登記都一樣）：整份不退回', async () => {
        const one = await boot();
        await one.list(withStall({ [RELOAD_ROW_ID]: { label: 'x' } }));
        expectCollision(
          await one.list(withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'x' } })),
          ROW2,
          'reload_tool_x',
        );
        const good = withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'y' } });
        expect(droppedOf(await one.list(good))).toEqual([]);
        expectCollision(
          await one.list(withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'x' } })),
          ROW2,
          'reload_tool_x',
        );
        expect(registered(one, ROW2)).toEqual(NOTHING);
        await one.list(
          withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'x', silent: true } }),
        );
        expectCollision(
          await one.list(withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'x' } })),
          ROW2,
          'reload_tool_x',
        );
      });

      it('一列的登記全有或全無：第二筆撞名，第一筆也收回', async () => {
        const one = await boot();
        await one.list(withStall({ [RELOAD_ROW_ID]: { label: 'x' } }));
        one.root.tree.adoptKernelCommand('host', {
          name: reloadCommand('y'),
          description: '佔名',
          recordInput: false,
          handler: () => Promise.resolve({ kind: 'success', text: '' }),
        });
        const list = await one.list(
          withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'y' } }),
        );
        expect(list.dropped.map((row) => row.id)).toEqual([ROW2]);
        expect(registered(one, ROW2)).toEqual(NOTHING);
      });

      it('對方讓出名字之後，同一份清單再讀一次就接上，不用重啟', async () => {
        const one = await boot();
        const clash = withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'x' } });
        expectCollision(await one.list(clash), ROW2, 'reload_tool_x');
        expect(droppedOf(await one.list(withStall({ [ROW2]: { label: 'x' } })))).toEqual([]);
        expect(registered(one, ROW2)).toEqual(ofLabel('x'));
      });

      it('接手失敗只影響登記：內核仍算那一列起著，依賴它服務的列照常', async () => {
        const one = await boot();
        const list = await one.list({
          [RELOAD_PROVIDER_ID]: { label: 'p' },
          [`${RELOAD_PROVIDER_ID}-2`]: { label: 'p' },
          [RELOAD_CONSUMER_ID]: {},
        });
        // 兩列提供同一個服務名是另一回事：同一個插件的後一列在送進內核之前就判掉。
        expect(list.dropped.map((row) => row.id)).toEqual([`${RELOAD_PROVIDER_ID}-2`]);
        expect(registered(one, RELOAD_CONSUMER_ID).tools).toEqual([RELOAD_CONSUMER_TOOL]);
      });

      it('兩列撞名、提供者換設定：照清單順序，不看誰先回來', async () => {
        const one = await boot();
        const both = (provider: object) => ({
          [SERVICE_PROVIDER_ID]: provider,
          [RELOAD_CONSUMER_ID]: {},
          [CONSUMER2]: {},
        });
        expectCollision(await one.list(both({})), CONSUMER2, RELOAD_CONSUMER_TOOL);
        // 清單上第一列的重掛被扣住，第二列先回來：名字仍然是第一列的。
        const apply = holdNextApply();
        const reading = one.list(both({ omit: false }));
        await apply.reached;
        await reportedAndFlushed(one, () => one.reported(CONSUMER2, 'applied') >= 2);
        apply.release();
        expectCollision(await reading, CONSUMER2, RELOAD_CONSUMER_TOOL);
        expect(registered(one, RELOAD_CONSUMER_ID).tools).toEqual([RELOAD_CONSUMER_TOOL]);
      });

      it('已經持有的優先：執行中加在前面的列拿不到；重啟之後由清單前面的那一列持有', async () => {
        const later = withStall({ [ROW2]: { label: 'x' } });
        const both = withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'x' } });
        const running = await boot();
        await running.list(later);
        expectCollision(await running.list(both), RELOAD_ROW_ID, 'reload_tool_x');
        expect(registered(running, ROW2)).toEqual(ofLabel('x'));

        const restarted = await boot();
        expectCollision(await restarted.list(both), ROW2, 'reload_tool_x');
        expect(registered(restarted, RELOAD_ROW_ID)).toEqual(ofLabel('x'));
      });
    });

    describe('名字換手', () => {
      it('工具名從一列搬到另一列', async () => {
        const one = await boot();
        await one.list(withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'y' } }));
        const list = await one.list(
          withStall({ [RELOAD_ROW_ID]: { label: 'z' }, [ROW2]: { label: 'x' } }),
        );
        expect(droppedOf(list)).toEqual([]);
        expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('z'));
        expect(registered(one, ROW2)).toEqual(ofLabel('x'));
      });

      it('兩列互換', async () => {
        const one = await boot();
        await one.list(withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'y' } }));
        const list = await one.list(
          withStall({ [RELOAD_ROW_ID]: { label: 'y' }, [ROW2]: { label: 'x' } }),
        );
        expect(droppedOf(list)).toEqual([]);
        expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('y'));
        expect(registered(one, ROW2)).toEqual(ofLabel('x'));
      });

      it('改列 id', async () => {
        const one = await boot();
        await one.list(withStall({ [RELOAD_ROW_ID]: { label: 'x' } }));
        expect(droppedOf(await one.list(withStall({ [ROW2]: { label: 'x' } })))).toEqual([]);
        expect(registered(one, RELOAD_ROW_ID)).toEqual(NOTHING);
        expect(registered(one, ROW2)).toEqual(ofLabel('x'));
      });
    });

    describe('依賴沒了、重掛失敗', () => {
      it('提供者從清單拿掉：依賴它的列掉了，原因寫缺哪個服務', async () => {
        const one = await boot();
        await one.list({ [SERVICE_PROVIDER_ID]: {}, [RELOAD_CONSUMER_ID]: {} });
        const list = await one.list({ [RELOAD_CONSUMER_ID]: {} });
        expect(list.dropped).toMatchObject([{ id: RELOAD_CONSUMER_ID, stage: 'requires' }]);
        expect(list.dropped[0]?.message).toContain('kernelGreeter');
        expect(registered(one, RELOAD_CONSUMER_ID).tools).toEqual([]);
      });

      it('提供者換設定、依賴它的列重掛失敗：原因進 dropped', async () => {
        const one = await boot();
        const both = (provider: object) => ({
          [SERVICE_PROVIDER_ID]: provider,
          [RELOAD_CONSUMER_ID]: {},
        });
        await one.list(both({}));
        const apply = holdNextApply();
        const reading = one.list(both({ omit: false }));
        await apply.reached;
        apply.fail('重掛時壞了');
        const list = await reading;
        expect(list.dropped.map((row) => row.id)).toEqual([RELOAD_CONSUMER_ID]);
        expect(list.dropped[0]?.message).toContain('重掛時壞了');
      });
    });

    describe('新加的列依賴剛換設定的提供者', () => {
      it('第一次沒帶到依賴掛得上、第二次帶著它 `apply` 失敗：dropped 有它的原因', async () => {
        const one = await boot();
        await one.list({ [SERVICE_PROVIDER_ID]: {} });
        const list = await one.list({
          [SERVICE_PROVIDER_ID]: { omit: false },
          [RELOAD_OPTIONAL_ID]: {},
        });
        expect(one.reported(RELOAD_OPTIONAL_ID, 'applied')).toBe(1);
        expect(list.dropped.find((row) => row.id === RELOAD_OPTIONAL_ID)?.message).toContain(
          '第二次掛上時壞了',
        );
      });
    });

    describe('PR #4355 第四次判定的形狀', () => {
      it('甲：接手撞名、收回停住，同一份另有壞列；改好那次拿到新的', async () => {
        const one = await boot();
        await one.list(withStall({ [RELOAD_ROW_ID]: { label: 'x' } }));
        const stall = armStall();
        await rejectAfterApplied(
          one,
          withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'x', onDispose: 'hold' } }),
          ROW2,
        );
        await stall.reached;
        const fixed = withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'mine' } });
        expect(droppedOf(await one.list(fixed))).toEqual([]);
        expect(registered(one, ROW2)).toEqual(ofLabel('mine'));
        stall.release();
        expect(droppedOf(await one.list(fixed))).toEqual([]);
        expect(registered(one, ROW2)).toEqual(ofLabel('mine'));
      });

      it('乙：被退回的候選晚回來；之後什麼都不登記、再登記、再改名都照清單', async () => {
        const one = await boot();
        await one.list(withStall({ [RELOAD_ROW_ID]: { label: 'x' } }));
        const stall = armStall();
        await rejectAfterApplied(
          one,
          withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'x', onDispose: 'hold' } }),
          ROW2,
        );
        await stall.reached;
        for (const [config, expected] of [
          [{ silent: true }, NOTHING],
          [{ silent: true }, NOTHING],
          [{ label: 'c' }, ofLabel('c')],
          [{ label: 'c' }, ofLabel('c')],
          [{ label: 'd' }, ofLabel('d')],
        ] as const) {
          const list = await one.list(
            withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: config }),
          );
          expect(droppedOf(list)).toEqual([]);
          expect(registered(one, ROW2)).toEqual(expected);
          stall.release();
        }
      });
    });

    describe('限制類的列裝不上，對話不開', () => {
      it('宣告了擋工具接法的部署方插件撞名：起不來，訊息指名那一列', async () => {
        const one = await boot();
        const list = await one.list(
          withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [RELOAD_GUARD_ID]: { label: 'x' } }),
        );
        expect(list.dropped).toMatchObject([{ id: RELOAD_GUARD_ID, fatal: true }]);
        expect(() => auditStartupEntries(list, { live: false })).toThrow(
          new RegExp(RELOAD_GUARD_ID, 'u'),
        );
      });

      it('沒宣告的部署方插件撞名：對話照開', async () => {
        const one = await boot();
        const list = await one.list(
          withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'x' } }),
        );
        expect(() => auditStartupEntries(list, { live: false })).not.toThrow();
      });

      /** 照這一份清單組一條 thread，可少掛的照清單算；回掉了的列 id。 */
      async function assembledDrops(one: Booted, list: LoadedPluginConfig) {
        const plugins = [...(await shippedPlugins()), ...list.plugins];
        const assembly = await one.root.boot('serve', { plugins });
        const built = await assembly.create(
          { live: false, optionalEntries: optionalEntriesOf(list, { live: false }) },
          { plugins },
        );
        await built.dispose();
        return built.dropped.map(({ drop }) => drop.origin.id);
      }

      const atAssembly = [
        ['登記基座保留的工具名', 'base-name'],
        ['逐 thread 來源拋錯', 'source-throws'],
        ['逐 thread 工具撞到別列', 'thread-collision'],
      ] as const;
      const listedAt = (id: string, fail: string) => ({
        [RELOAD_STALL_ID]: {},
        [RELOAD_ROW_ID]: { label: 'x' },
        [id]: { fail },
      });

      it.each(atAssembly)(
        '組 thread 時才掉（%s）：限制類的列，這條對話不開',
        async (_name, fail) => {
          const one = await boot();
          const list = await one.list(listedAt(RELOAD_THREAD_GUARD_ID, fail));
          expect(droppedOf(list)).toEqual([]);
          const failure = await assembledDrops(one, list).then(
            () => undefined,
            (error: unknown) => error,
          );
          expect(failure).toBeInstanceOf(AssemblyDropError);
          const { dropped, fatal } = failure as AssemblyDropError;
          expect(
            dropped.filter(({ entry }) => fatal.has(entry)).map(({ drop }) => drop.origin.id),
          ).toEqual([RELOAD_THREAD_GUARD_ID]);
        },
      );

      it.each(atAssembly)('組 thread 時才掉（%s）：一般的列，對話照開', async (_name, fail) => {
        const one = await boot();
        const list = await one.list(listedAt(RELOAD_THREAD_ID, fail));
        expect(await assembledDrops(one, list)).toEqual([RELOAD_THREAD_ID]);
      });

      it('宿主服務版本不合：限制類的列起不來，一般的列照開', async () => {
        const one = await boot();
        const general = await one.list(withStall({ [RELOAD_HOSTVER_ID]: {} }));
        expect(general.dropped.map((row) => row.id)).toEqual([RELOAD_HOSTVER_ID]);
        expect(() => auditStartupEntries(general, { live: false })).not.toThrow();
        const guarded = await one.list(withStall({ [RELOAD_HOSTVER_GUARD_ID]: {} }));
        expect(guarded.dropped).toMatchObject([{ id: RELOAD_HOSTVER_GUARD_ID, fatal: true }]);
        expect(() => auditStartupEntries(guarded, { live: false })).toThrow(
          new RegExp(RELOAD_HOSTVER_GUARD_ID, 'u'),
        );
      });
    });

    describe('第一次 apply 什麼都沒登記、之後原地重掛才登記的列', () => {
      const on = { [RELOAD_PROVIDER_ID]: { label: 'on' }, [RELOAD_LATE_ID]: {} };
      it.each([
        ['提供者換設定', [{ [RELOAD_PROVIDER_ID]: { label: 'off' }, [RELOAD_LATE_ID]: {} }, on]],
        ['選配的提供者後來才加', [{ [RELOAD_LATE_ID]: {} }, on]],
        [
          '第一次起樹，排在提供者前面',
          [{ [RELOAD_LATE_ID]: {}, [RELOAD_PROVIDER_ID]: { label: 'on' } }],
        ],
      ])('%s：登記在樹上', async (_name, lists) => {
        const one = await boot();
        let list!: LoadedPluginConfig;
        for (const rows_ of lists) list = await one.list(rows_);
        expect(droppedOf(list)).toEqual([]);
        expect(registered(one, RELOAD_LATE_ID).tools).toEqual([RELOAD_LATE_TOOL]);
      });
    });
  },
);
