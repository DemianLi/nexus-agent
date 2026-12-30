import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';

import type { AssemblyRoot } from './assembly-host.js';
import type { EventInterceptGrants } from './event-intercept-grants.js';
import { EVENTS_ID, EVENTS_TOOL, trail, withdrawal } from './kernel-events.fixture.js';
import { conversations, filePlugin, openHalfway } from './kernel-listener-bench.testkit.js';
import { loadPluginConfig } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import type { FunctionPluginHost } from './plugin-host.js';

const MODULE = import.meta.resolve('./kernel-events.fixture.ts');

type Root = AssemblyRoot & {
  readonly tree: FunctionPluginHost & { attachedListeners(rowId: string): number };
};

/** 一輪呼叫一次探針工具時，監聽與工具本體各留一筆；`label` 是那一份的設定。 */
const heard = (label: string): string[] =>
  [
    `pre:${EVENTS_TOOL}`,
    'pre-next:allow',
    `execute:${EVENTS_TOOL}`,
    'body:false',
    `result:${EVENTS_TOOL}`,
    'stopping',
  ].map((line) => `${line}@${label}`);

/** 只剩工具本體：監聽都撤了。 */
const deaf = (label: string): string[] => [`body:false@${label}`];

const SUBSCRIBED = 4;

/** 換設定、停用與拿掉之後，各條對話聽到的是哪一份。兩種行程模型跑同一組。 */
export function listenerReconfigureScenarios(
  boot: (options: { readonly eventInterceptGrants: EventInterceptGrants }) => Promise<Root>,
): void {
  const cleanups: (() => Promise<void> | void)[] = [];
  beforeEach(() => {
    trail.length = 0;
  });
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  async function start() {
    const dir = mkdtempSync(join(tmpdir(), 'nexus-listener-reconfigure-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const plugin = filePlugin(dir, MODULE);
    const root = await boot({ eventInterceptGrants: new Set([plugin.module]) });
    const shipped = join(dir, 'cordis.yml');
    writeFileSync(shipped, '[]\n', { mode: 0o600 });
    const overlay = join(dir, 'patch.yml');
    // 走 patch 那一層：single 模式的樹只在第一次讀出貨檔。JSON 就是合法的 YAML。
    const list = (row?: { config: object; disabled?: true }): Promise<LoadedPluginConfig> => {
      const rows = row === undefined ? [] : [{ id: EVENTS_ID, name: plugin.module, ...row }];
      writeFileSync(overlay, JSON.stringify(rows.length === 0 ? [] : [{ insert: rows }]), {
        mode: 0o600,
      });
      return loadPluginConfig(
        { shipped, overlays: [overlay], warn: () => undefined },
        { tree: root.tree },
      );
    };
    return {
      attached: () => root.tree.attachedListeners(EVENTS_ID),
      raw: (config: object) => list({ config }),
      breakModule: plugin.breakIt,
      repairModule: plugin.repair,
      disable: (label: unknown) => list({ config: { label }, disabled: true }),
      remove: () => list(),
      async configure(label: string, extra: object = {}) {
        const loaded = await list({ config: { label, ...extra } });
        expect(loaded.dropped).toEqual([]);
        return loaded;
      },
      open: conversations(root, EVENTS_TOOL),
    };
  }

  it('換設定、有人開新對話：開著的沿用舊的而且只有一份，新的用新設定；對話收掉就不留', async () => {
    const one = await start();
    const old = await one.open(await one.configure('v1'));
    expect(await old.turn()).toEqual(heard('v1'));

    const fresh = await one.open(await one.configure('v2'));
    expect(await old.turn()).toEqual(heard('v1'));
    expect(await fresh.turn()).toEqual(heard('v2'));

    await one.configure('v3');
    expect(await old.turn()).toEqual(heard('v1'));
    expect(await fresh.turn()).toEqual(heard('v2'));
    expect(one.attached()).toBe(2 * SUBSCRIBED);

    await old.close();
    expect(one.attached()).toBe(SUBSCRIBED);
    expect(await fresh.turn()).toEqual(heard('v2'));
    await fresh.close();
    expect(one.attached()).toBe(0);
  });

  async function halfway(one: Awaited<ReturnType<typeof start>>, loaded: LoadedPluginConfig) {
    const resume = await openHalfway(one.open, loaded);
    expect(one.attached()).toBe(0);
    return resume;
  }

  it('組裝到一半那一列換了設定：監聽跟工具是同一份', async () => {
    const one = await start();
    const resume = await halfway(one, await one.configure('v1'));
    await one.configure('v2');
    const opened = await resume();
    expect(await opened.turn()).toEqual(heard('v1'));
    await opened.close();
    expect(one.attached()).toBe(0);
  });

  it.each(['停用', '拿掉'] as const)(
    '換過設定再%s：開著的與組到一半的都收不到；再啟用只有新對話有',
    async (how) => {
      const one = await start();
      const old = await one.open(await one.configure('v1'));
      const fresh = await one.open(await one.configure('v2'));
      expect(await old.turn()).toEqual(heard('v1'));

      await (how === '停用' ? one.disable('v2') : one.remove());
      expect(one.attached()).toBe(0);
      expect(await old.turn()).toEqual(deaf('v1'));
      expect(await fresh.turn()).toEqual(deaf('v2'));

      const again = await one.open(await one.configure('v2'));
      expect(await old.turn()).toEqual(deaf('v1'));
      expect(await fresh.turn()).toEqual(deaf('v2'));
      expect(await again.turn()).toEqual(heard('v2'));
      for (const thread of [old, fresh, again]) await thread.close();

      const resume = await halfway(one, await one.configure('v3'));
      await (how === '停用' ? one.disable('v3') : one.remove());
      await one.configure('v3');
      const late = await resume();
      expect(await late.turn()).toEqual(deaf('v3'));
      await late.close();
    },
  );

  it('新設定驗不過：那一列掉了，開著的對話照樣聽得到', async () => {
    const one = await start();
    const old = await one.open(await one.configure('v1'));
    expect((await one.raw({ label: 3 })).dropped).toMatchObject([
      { id: EVENTS_ID, stage: 'config' },
    ]);
    expect(await old.turn()).toEqual(heard('v1'));
    // 設定還是壞的，但清單停用了：照停用算。
    await one.disable(3);
    expect(await old.turn()).toEqual(deaf('v1'));
    await old.close();
  });

  it('模組這一次載不進來：開著的留著，補好之後也在；載不進來時停用或拿掉照樣撤', async () => {
    const one = await start();
    const old = await one.open(await one.configure('v1'));
    one.breakModule();
    expect((await one.raw({ label: 'v2' })).dropped).toMatchObject([
      { id: EVENTS_ID, stage: 'module' },
    ]);
    expect(await old.turn()).toEqual(heard('v1'));

    one.repairModule();
    const fresh = await one.open(await one.configure('v2'));
    expect(await old.turn()).toEqual(heard('v1'));
    expect(await fresh.turn()).toEqual(heard('v2'));

    one.breakModule();
    await one.disable('v2');
    expect(await old.turn()).toEqual(deaf('v1'));
    expect(await fresh.turn()).toEqual(deaf('v2'));

    one.repairModule();
    const again = await one.open(await one.configure('v3'));
    one.breakModule();
    await one.remove();
    expect(await again.turn()).toEqual(deaf('v3'));
    for (const thread of [old, fresh, again]) await thread.close();
  });

  it('插件自己退訂：開著的對話也撤掉那一筆；`signal` 中止時順手退訂的算列卸載', async () => {
    const one = await start();
    const old = await one.open(await one.configure('v1', { withdrawOnAbort: true }));
    await one.configure('v2');
    expect(await old.turn()).toEqual(heard('v1'));
    await old.close();

    const loaded = await one.configure('v2');
    const open = await one.open(loaded);
    withdrawal.run?.();
    const silenced = heard('v2').filter((line) => !line.startsWith('result:'));
    expect(await open.turn()).toEqual(silenced);
    const later = await one.open(loaded);
    expect(await later.turn()).toEqual(silenced);
    for (const thread of [open, later]) await thread.close();
  });
}
