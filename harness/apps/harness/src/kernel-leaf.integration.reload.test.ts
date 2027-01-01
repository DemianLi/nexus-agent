import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { attachSessionPersistence, SessionRegistry } from '@nexus/core';
import { SessionAlreadyOwnedError } from '@nexus/core/session-files';
import { PairClient } from '@nexus/host-bridge';
import { afterEach, describe, expect, it } from 'vitest';

import { openJsonlSessionStore } from './jsonl-session-store.js';
import { BIN, Composition, until } from './kernel-composition-testkit.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import { RELOAD_GUARD_ID } from './kernel-reload-guard.fixture.js';
import { failNextApply, RELOAD_BAD_ID } from './kernel-reload-bad.fixture.js';
import {
  holdNextApply,
  RELOAD_CONSUMER_ID,
  RELOAD_CONSUMER_TOOL,
} from './kernel-reload-consumer.fixture.js';
import { RELOAD_GUARDED_CONSUMER_ID } from './kernel-reload-guarded-consumer.fixture.js';
import { RELOAD_BOTH_ID } from './kernel-reload-both.fixture.js';
import { RELOAD_EAGER_ID } from './kernel-reload-eager.fixture.js';
import { RELOAD_END_ID, RELOAD_END_TOOL } from './kernel-reload-end.fixture.js';
import { RELOAD_LATE_ID, RELOAD_LATE_TOOL } from './kernel-reload-late.fixture.js';
import { RELOAD_NEXT_ID } from './kernel-reload-next.fixture.js';
import { RELOAD_OPTIONAL_ID } from './kernel-reload-optional.fixture.js';
import { BAD_LABEL, RELOAD_PICKY_ID } from './kernel-reload-picky.fixture.js';
import { providerTool, RELOAD_PROVIDER_ID } from './kernel-reload-provider.fixture.js';
import {
  RELAY_COMMAND,
  RELAY_SERVICE,
  RELAY_TOOL,
  RELOAD_RELAY_ID,
  stopWatching,
  watchSession,
} from './kernel-reload-relay.fixture.js';
import { RELOAD_SECOND_ID } from './kernel-reload-second.fixture.js';
import { armStall, RELOAD_STALL_ID } from './kernel-reload-stall.fixture.js';
import { RELOAD_ROW_ID, reloadCommand, reloadTool } from './kernel-reload-row.fixture.js';
import { SERVICE_PROVIDER_ID } from './kernel-service-provider.fixture.js';
import { kernelTreeDocument } from './kernel-tree.js';
import { createLeafRoot } from './leaf-root.js';
import type { LeafRoot } from './leaf-root.js';
import { loadPluginConfig } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { auditStartupEntries, optionalEntriesOf } from './startup-audit.js';

const ROW_MODULE = import.meta.resolve('./kernel-reload-row.fixture.ts');
const RELAY_MODULE = import.meta.resolve('./kernel-reload-relay.fixture.ts');
const MODULES: Readonly<Record<string, string>> = {
  [RELOAD_STALL_ID]: import.meta.resolve('./kernel-reload-stall.fixture.ts'),
  [RELOAD_ROW_ID]: ROW_MODULE,
  [RELOAD_CONSUMER_ID]: import.meta.resolve('./kernel-reload-consumer.fixture.ts'),
  [RELOAD_BAD_ID]: import.meta.resolve('./kernel-reload-bad.fixture.ts'),
  [RELOAD_PROVIDER_ID]: import.meta.resolve('./kernel-reload-provider.fixture.ts'),
  [SERVICE_PROVIDER_ID]: import.meta.resolve('./kernel-service-provider.fixture.ts'),
  [RELOAD_GUARD_ID]: import.meta.resolve('./kernel-reload-guard.fixture.ts'),
  [RELOAD_GUARDED_CONSUMER_ID]: import.meta.resolve('./kernel-reload-guarded-consumer.fixture.ts'),
  [RELOAD_PICKY_ID]: import.meta.resolve('./kernel-reload-picky.fixture.ts'),
  [RELOAD_OPTIONAL_ID]: import.meta.resolve('./kernel-reload-optional.fixture.ts'),
  'reload-latecall': import.meta.resolve('./kernel-reload-latecall.fixture.ts'),
  [RELOAD_LATE_ID]: import.meta.resolve('./kernel-reload-late.fixture.ts'),
  [RELOAD_RELAY_ID]: RELAY_MODULE,
  [RELOAD_END_ID]: import.meta.resolve('./kernel-reload-end.fixture.ts'),
  [RELOAD_EAGER_ID]: import.meta.resolve('./kernel-reload-eager.fixture.ts'),
  [RELOAD_SECOND_ID]: import.meta.resolve('./kernel-reload-second.fixture.ts'),
  [RELOAD_BOTH_ID]: import.meta.resolve('./kernel-reload-both.fixture.ts'),
  [RELOAD_NEXT_ID]: import.meta.resolve('./kernel-reload-next.fixture.ts'),
  'session-persistence': '@nexus/core/session-persistence',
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
  const root = createLeafRoot({ toolGateGrants: new Set([ROW_MODULE, RELAY_MODULE]) });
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

      it('提供者加回來、等著它的列重掛失敗：原因進 dropped', async () => {
        const one = await boot();
        const both = { [SERVICE_PROVIDER_ID]: {}, [RELOAD_CONSUMER_ID]: {} };
        await one.list(both);
        await one.list({ [RELOAD_CONSUMER_ID]: {} });
        const apply = holdNextApply();
        const reading = one.list(both);
        await apply.reached;
        apply.fail('重掛時壞了');
        const list = await reading;
        expect(list.dropped.map((row) => row.id)).toEqual([RELOAD_CONSUMER_ID]);
        expect(list.dropped[0]?.message).toContain('重掛時壞了');
      });
    });

    // 壞的提供者要在、依賴它的列要掛失敗：先拿掉提供者，讓依賴它的列停在等待，再加回壞的。
    // 直接把起著的提供者改壞會整份退回，走不到這個起點。
    describe('改壞的提供者從清單拿掉（#4412）', () => {
      const withoutProvider = (consumer: string) =>
        withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [consumer]: {} });
      const withProvider = (label: string, consumer: string) => ({
        ...withoutProvider(consumer),
        [RELOAD_PROVIDER_ID]: { label },
      });
      const missingLines = (one: Booted, consumer: string) =>
        one.composition
          .log()
          .split('\n')
          .filter((line) => line.includes(`${consumer} 缺服務 kernelGreeter`));

      it('再開三條都開得了，只少它與依賴它的列，日誌指名缺的服務一次；加回好的就恢復', async () => {
        const one = await boot();
        expect(droppedOf(await one.list(withProvider('a', RELOAD_PICKY_ID)))).toEqual([]);
        await one.list(withoutProvider(RELOAD_PICKY_ID));
        const broken = await one.list(withProvider(BAD_LABEL, RELOAD_PICKY_ID));
        expect(broken.dropped.map((row) => row.id)).toEqual([RELOAD_PICKY_ID]);

        for (const thread of [1, 2, 3]) {
          const list = await one.list(withoutProvider(RELOAD_PICKY_ID));
          expect(list.dropped, `第 ${String(thread)} 條`).toMatchObject([
            { id: RELOAD_PICKY_ID, stage: 'requires' },
          ]);
          expect(list.dropped[0]?.message).toContain('kernelGreeter');
          expect(() => auditStartupEntries(list, { live: false })).not.toThrow();
          expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('x'));
          expect(registered(one, RELOAD_PROVIDER_ID)).toEqual(NOTHING);
        }
        expect(missingLines(one, RELOAD_PICKY_ID)).toHaveLength(1);

        expect(droppedOf(await one.list(withProvider('c', RELOAD_PICKY_ID)))).toEqual([]);
      });

      it('選配依賴它的列照掛，只是不帶那個服務', async () => {
        const one = await boot();
        expect(droppedOf(await one.list(withoutProvider(RELOAD_OPTIONAL_ID)))).toEqual([]);
        const broken = await one.list(withProvider('a', RELOAD_OPTIONAL_ID));
        expect(broken.dropped.map((row) => row.id)).toEqual([RELOAD_OPTIONAL_ID]);
        expect(droppedOf(await one.list(withoutProvider(RELOAD_OPTIONAL_ID)))).toEqual([]);
        expect(missingLines(one, RELOAD_OPTIONAL_ID)).toEqual([]);
      });

      it('依賴它的是限制類的列：對話照舊不開，訊息指名那一列與缺的服務；加回好的就開得了', async () => {
        const one = await boot();
        expect(droppedOf(await one.list(withProvider('a', RELOAD_GUARDED_CONSUMER_ID)))).toEqual(
          [],
        );
        await one.list(withoutProvider(RELOAD_GUARDED_CONSUMER_ID));
        const broken = await one.list(withProvider(BAD_LABEL, RELOAD_GUARDED_CONSUMER_ID));
        expect(broken.dropped.map((row) => row.id)).toEqual([RELOAD_GUARDED_CONSUMER_ID]);
        const gone = await one.list(withoutProvider(RELOAD_GUARDED_CONSUMER_ID));
        expect(gone.dropped).toMatchObject([{ id: RELOAD_GUARDED_CONSUMER_ID, fatal: true }]);
        expect(gone.dropped[0]?.message).toContain('kernelGreeter');
        expect(() => auditStartupEntries(gone, { live: false })).toThrow(
          new RegExp(RELOAD_GUARDED_CONSUMER_ID, 'u'),
        );
        const back = await one.list(withProvider('c', RELOAD_GUARDED_CONSUMER_ID));
        expect(droppedOf(back)).toEqual([]);
        expect(() => auditStartupEntries(back, { live: false })).not.toThrow();
      });

      it('重啟之後第一次送的清單就缺提供者：只少依賴它的那一列，其餘照掛', async () => {
        const one = await boot();
        const list = await one.list(withoutProvider(RELOAD_PICKY_ID));
        expect(list.dropped).toMatchObject([
          { id: RELOAD_PICKY_ID, stage: 'requires', missing: ['kernelGreeter'] },
        ]);
        expect(list.dropped[0]?.message).toBe('缺服務 kernelGreeter');
        expect(registered(one, RELOAD_ROW_ID).tools).toEqual([reloadTool('x')]);
      });
    });

    describe('提供者換設定，依賴它的列連帶重建（#4406）', () => {
      const chain = (label: string) => ({
        [RELOAD_PROVIDER_ID]: { label },
        [RELOAD_RELAY_ID]: {},
        [RELOAD_END_ID]: {},
      });

      it('改壞整份退回、訊息指名掛失敗的那一列，開著的照舊；改回或換一份好的都完整，不用重啟', async () => {
        const one = await boot();
        const all = { ...chain('a'), [RELOAD_ROW_ID]: { label: 'x' }, [RELOAD_STALL_ID]: {} };
        expect(droppedOf(await one.list(all))).toEqual([]);
        const steady = one.reported(RELOAD_ROW_ID, 'applied');
        const before = Object.keys(all).map((id) => registered(one, id));
        for (const thread of [1, 2]) {
          const bad = await one.list({ ...all, ...chain(BAD_LABEL) });
          expect(bad.dropped.map((row) => row.id).sort()).toEqual(Object.keys(all).sort());
          for (const { message } of bad.dropped) {
            expect(message, `第 ${String(thread)} 條`).toContain(`${RELOAD_END_ID}：`);
          }
          expect(Object.keys(all).map((id) => registered(one, id))).toEqual(before);
        }
        for (const label of ['a', 'b']) {
          expect(droppedOf(await one.list({ ...all, ...chain(label) })), label).toEqual([]);
          expect(registered(one, RELOAD_END_ID).tools).toEqual([RELOAD_END_TOOL]);
          expect(registered(one, RELOAD_PROVIDER_ID).tools).toEqual([providerTool(label)]);
        }
        // 沒有依賴它的列兩次換設定都沒被重掛。
        expect(one.reported(RELOAD_ROW_ID, 'applied')).toBe(steady);
      });

      it('起得慢的提供者換成另一份好的，中間列只是選配依賴它：每一次都完整', async () => {
        const one = await boot();
        const all = (label: string) => ({
          [RELOAD_PROVIDER_ID]: { label, delayMs: 80 },
          [RELOAD_EAGER_ID]: {},
          [RELOAD_END_ID]: {},
        });
        expect(droppedOf(await one.list({ [RELOAD_PROVIDER_ID]: { label: 'a' } }))).toEqual([]);
        for (const label of ['a', 'b', 'b', 'c', 'a']) {
          expect(droppedOf(await one.list(all(label))), label).toEqual([]);
          expect(registered(one, RELOAD_END_ID).tools, label).toEqual([RELOAD_END_TOOL]);
        }
      });

      it('拿掉一個提供者、同一次另一個改壞：隔一層依賴它的列停在等待，其餘照常；加回就完整', async () => {
        const one = await boot();
        const rest = (label: string) => ({
          [RELOAD_SECOND_ID]: { label },
          [RELOAD_RELAY_ID]: {},
          [RELOAD_BOTH_ID]: {},
          [RELOAD_STALL_ID]: {},
          [RELOAD_ROW_ID]: { label: 'x' },
        });
        const all = { [RELOAD_PROVIDER_ID]: { label: 'a' }, ...rest('a') };
        expect(droppedOf(await one.list(all))).toEqual([]);
        for (const thread of [1, 2, 3]) {
          const list = await one.list(rest(BAD_LABEL));
          expect(list.dropped, `第 ${String(thread)} 條`).toMatchObject([
            { id: RELOAD_RELAY_ID, stage: 'requires' },
            { id: RELOAD_BOTH_ID, stage: 'requires' },
          ]);
          expect(list.dropped[0]?.message).toContain('kernelGreeter');
          expect(list.dropped[1]?.message).toContain(RELAY_SERVICE);
          expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('x'));
        }
        expect(droppedOf(await one.list(all))).toEqual([]);
      });

      it('提供者換成依賴者不收的版本：只少那一列，對話照開；換回來就完整', async () => {
        const one = await boot();
        const rest = withStall({ [RELOAD_PICKY_ID]: {}, [RELOAD_ROW_ID]: { label: 'x' } });
        const good = { [RELOAD_PROVIDER_ID]: { label: 'a' }, ...rest };
        expect(droppedOf(await one.list(good))).toEqual([]);
        for (const thread of [1, 2, 3]) {
          const list = await one.list({ [RELOAD_NEXT_ID]: {}, ...rest });
          expect(list.dropped, `第 ${String(thread)} 條`).toMatchObject([
            { id: RELOAD_PICKY_ID, stage: 'requires' },
          ]);
          expect(() => auditStartupEntries(list, { live: false })).not.toThrow();
          expect(registered(one, RELOAD_ROW_ID)).toEqual(ofLabel('x'));
        }
        expect(droppedOf(await one.list(good))).toEqual([]);
      });

      it('新舊兩份同時起著：工具、命令、閘門、服務同名都不撞，開著的會話寫鎖不用讓、兩份都落得了盤', async () => {
        const one = await boot();
        const dir = mkdtempSync(join(tmpdir(), 'nexus-kernel-durable-'));
        dirs.push(dir);
        const openStore = () => openJsonlSessionStore({ directory: dir, warn: () => undefined });
        const store = openStore();
        one.root.tree.bindDurableStore(store);
        const sessions = new SessionRegistry('open-thread');
        const persistence = attachSessionPersistence(sessions, store);
        const undo = one.root.tree.threadSessions.register(sessions);
        booted.push({
          async close() {
            stopWatching();
            undo();
            await persistence.dispose();
          },
        });
        sessions.root.append('turn/start', { kind: 'message', text: '問。' });
        const seen = watchSession(sessions.root);
        const list = (label: string) => one.list({ 'session-persistence': {}, ...chain(label) });
        const relay = {
          tools: [RELAY_TOOL],
          gates: 1,
          commands: [RELAY_COMMAND],
        };
        expect(droppedOf(await list('a'))).toEqual([]);
        // 寫鎖真的有人握著：另一個 store 續接不了同一份。
        await expect(openStore().resume('open-thread')).rejects.toThrow(SessionAlreadyOwnedError);
        expect(registered(one, RELOAD_RELAY_ID)).toEqual(relay);

        sessions.root.append('turn/end', {});
        expect(droppedOf(await list('b'))).toEqual([]);
        expect(seen.mounted).toHaveLength(2);
        expect(seen.mostAlive).toBe(2);
        expect(registered(one, RELOAD_RELAY_ID)).toEqual(relay);
        expect(registered(one, RELOAD_END_ID).tools).toEqual([RELOAD_END_TOOL]);
        expect(one.root.tree.kernelServices(RELOAD_RELAY_ID)).toEqual([RELAY_SERVICE]);
        expect(seen.mounted[1]!.greet('')).toMatch(/^b/u);
        await expect(openStore().resume('open-thread')).rejects.toThrow(SessionAlreadyOwnedError);
      });
    });

    describe('選配依賴的提供者後來才加', () => {
      it('第一次沒帶到依賴掛得上、第二次帶著它 `apply` 失敗：dropped 有它的原因', async () => {
        const one = await boot();
        await one.list({ [RELOAD_OPTIONAL_ID]: {} });
        const list = await one.list({ [SERVICE_PROVIDER_ID]: {}, [RELOAD_OPTIONAL_ID]: {} });
        expect(one.reported(RELOAD_OPTIONAL_ID, 'applied')).toBe(1);
        expect(list.dropped.find((row) => row.id === RELOAD_OPTIONAL_ID)?.message).toContain(
          '第二次掛上時壞了',
        );
      });
    });

    describe('第一次 apply 什麼都沒登記、之後原地重掛才登記的列', () => {
      const late = (label: string) => ({
        [RELOAD_PROVIDER_ID]: { label },
        [RELOAD_LATE_ID]: {},
      });

      it.each([
        ['提供者換設定', [late('off'), late('on')]],
        ['選配的提供者後來才加', [{ [RELOAD_LATE_ID]: {} }, late('on')]],
        [
          '第一次起樹，排在提供者前面',
          [{ [RELOAD_LATE_ID]: {}, [RELOAD_PROVIDER_ID]: { label: 'on' } }],
        ],
      ])('%s', async (_name, lists) => {
        const one = await boot();
        for (const next of lists) await one.list(next);
        const list = await one.list(lists.at(-1)!);
        expect(droppedOf(list)).toEqual([]);
        expect(registered(one, RELOAD_LATE_ID).tools).toEqual([RELOAD_LATE_TOOL]);
      });

      it('重掛後什麼都不登記：上一次掛的登記不留在樹上', async () => {
        const one = await boot();
        await one.list(late('on'));
        expect(droppedOf(await one.list(late('off')))).toEqual([]);
        expect(registered(one, RELOAD_LATE_ID).tools).toEqual([]);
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

    it('收掉之後才登記的不混進同一個列編號的下一次', async () => {
      const one = await boot();
      const both = (label: string) => ({ [RELOAD_PROVIDER_ID]: { label }, 'reload-latecall': {} });
      await one.list(both('a'));
      expect(droppedOf(await one.list(both('b')))).toEqual([]);
      expect(registered(one, 'reload-latecall').tools).toEqual(['latecall_b']);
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

      it('組 thread 時才掉（撞基座工具名、來源拋錯）也不能算可少掛', async () => {
        const one = await boot();
        const list = await one.list(
          withStall({ [RELOAD_GUARD_ID]: { label: 'x' }, [ROW2]: { label: 'y' } }),
        );
        expect(droppedOf(list)).toEqual([]);
        const optional = optionalEntriesOf(list, { live: false });
        const entryOf = (id: string) =>
          list.plugins.find((entry) => list.rows.get(entry)?.id === id)!;
        expect(optional.has(entryOf(RELOAD_GUARD_ID))).toBe(false);
        expect(optional.has(entryOf(ROW2))).toBe(true);
      });

      it('沒宣告的部署方插件撞名：對話照開', async () => {
        const one = await boot();
        const list = await one.list(
          withStall({ [RELOAD_ROW_ID]: { label: 'x' }, [ROW2]: { label: 'x' } }),
        );
        expect(() => auditStartupEntries(list, { live: false })).not.toThrow();
      });
    });
  },
);
