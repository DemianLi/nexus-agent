import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import type { EventInterceptGrants } from './event-intercept-grants.js';
import { EXPIRING_ID, EXPIRING_TOOL } from './kernel-expiring-listener.fixture.js';
import { conversations, filePlugin, openHalfway } from './kernel-listener-bench.testkit.js';
import { UPSTREAM_ID, UPSTREAM_SERVICE } from './kernel-expiring-upstream.fixture.js';
import type { LeafRoot } from './leaf-root.js';
import { loadPluginConfig } from './plugin-config.js';

const LISTENER = import.meta.resolve('./kernel-expiring-listener.fixture.ts');
const PROVIDER = import.meta.resolve('./kernel-expiring-upstream.fixture.ts');
const RAN = '本體跑過了';

/** 上游那一列收掉之後，開著的對話手上的舊監聽怎麼收場。只有組合模式的 handle 會過期。 */
export function listenerExpiryScenarios(
  boot: (options: {
    readonly eventInterceptGrants: EventInterceptGrants;
  }) => Promise<{ readonly root: LeafRoot; readonly logs: readonly string[] }>,
): void {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
  });

  async function start() {
    const { root, logs } = await boot({ eventInterceptGrants: new Set([LISTENER]) });
    const dir = mkdtempSync(join(tmpdir(), 'nexus-listener-expiry-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const provider = filePlugin(dir, PROVIDER);
    const shipped = join(dir, 'cordis.yml');
    return {
      provider,
      attached: () => root.tree.attachedListeners(EXPIRING_ID),
      expired: () => logs.filter((line) => line.includes('過期的 handle')),
      open: conversations(root, EXPIRING_TOOL),
      /** `upstream` 是提供者那一列的設定；`off` 停用、`gone` 不在清單上。 */
      list(upstream: string, listener: object) {
        const rows = [
          ...(upstream === 'gone'
            ? []
            : [
                {
                  id: UPSTREAM_ID,
                  name: provider.module,
                  config: { tag: upstream },
                  ...(upstream === 'off' && { disabled: true }),
                },
              ]),
          { id: EXPIRING_ID, name: LISTENER, config: listener },
        ];
        writeFileSync(shipped, JSON.stringify(rows), { mode: 0o600 });
        return loadPluginConfig(
          { shipped, overlays: [], warn: () => undefined },
          { tree: root.tree },
        );
      },
    };
  }

  const heard = (label: string): string[] => [`heard@${label}`, `body@${label}`];

  it.each([
    ['換設定', 'p2'],
    ['停用', 'off'],
    ['拿掉', 'gone'],
  ])('上游%s：開著的對話工具照常，過期的監聽撤掉、只記一行', async (_how, upstream) => {
    const one = await start();
    const old = await one.open(await one.list('p1', { label: 'v1' }));
    expect(await old.say()).toEqual({ trail: heard('v1'), result: RAN });

    await one.list(upstream, { label: 'v1' });
    expect(one.expired()).toEqual([]);
    expect(await old.say()).toEqual({ trail: ['body@v1'], result: RAN });
    expect(one.expired()).toEqual([
      expect.stringMatching(/expiring-listener.*tools\/execute.*expiringUpstream/u),
    ]);
    expect(one.attached()).toBe(0);
    expect(await old.say()).toEqual({ trail: ['body@v1'], result: RAN });
    expect(one.expired()).toHaveLength(1);
    await old.close();
  });

  it('只改監聽那一列：舊監聽叫得到服務；之後再改上游才撤，另一條對話那一筆各自撤', async () => {
    const one = await start();
    const loaded = await one.list('p1', { label: 'v1' });
    const [first, second] = [await one.open(loaded), await one.open(loaded)];
    await one.list('p1', { label: 'v2' });
    expect(await first.turn()).toEqual(heard('v1'));

    await one.list('p2', { label: 'v2' });
    expect(await first.say()).toEqual({ trail: ['body@v1'], result: RAN });
    expect(one.attached()).toBe(1);
    expect(await second.say()).toEqual({ trail: ['body@v1'], result: RAN });
    expect(one.expired()).toHaveLength(2);
    for (const thread of [first, second]) await thread.close();
  });

  it('組裝到一半上游收掉：那條對話的工具照常', async () => {
    const one = await start();
    const resume = await openHalfway(one.open, await one.list('p1', { label: 'v1' }));
    await one.list('gone', { label: 'v1' });
    const late = await resume();
    expect(await late.say()).toEqual({ trail: ['body@v1'], result: RAN });
    expect(one.expired()).toHaveLength(1);
    await late.close();
  });

  it('`next()` 之後才過期：用那一次的結果，工具只跑一次', async () => {
    const one = await start();
    const old = await one.open(await one.list('p1', { label: 'v1', uses: 'after' }));
    await one.list('p2', { label: 'v1', uses: 'after' });
    expect(await old.say()).toEqual({ trail: ['body@v1'], result: RAN });
    expect(one.expired()).toHaveLength(1);
    await old.close();
  });

  it('舊工具自己拿到過期的 handle：錯照樣回給模型，監聽留著', async () => {
    const one = await start();
    const old = await one.open(await one.list('p1', { label: 'v1', uses: 'body' }));
    await one.list('p2', { label: 'v1', uses: 'body' });
    const said = await old.say();
    expect(said.trail).toEqual(heard('v1'));
    expect(said.result).toContain('服務 expiringUpstream 回 Expired');
    expect(one.expired()).toEqual([]);
    expect(one.attached()).toBe(1);
    await old.close();
  });

  it('上游的模組這一次載不進來：開著的對話工具照常', async () => {
    const one = await start();
    const old = await one.open(await one.list('p1', { label: 'v1' }));
    one.provider.breakIt();
    const { dropped } = await one.list('p1', { label: 'v1' });
    expect(dropped.map(({ id, stage }) => [id, stage])).toEqual([
      [UPSTREAM_ID, 'module'],
      [EXPIRING_ID, 'requires'],
    ]);
    expect(await old.say()).toEqual({ trail: ['body@v1'], result: RAN });
    expect(one.expired()).toHaveLength(1);
    await old.close();
  });

  it('只改監聽那一列，服務的方法回函式：沒有列可以收那個函式，照過期處理', async () => {
    const one = await start();
    const old = await one.open(await one.list('p1', { label: 'v1', uses: 'hold' }));
    expect(await old.turn()).toEqual(heard('v1'));
    await one.list('p1', { label: 'v2', uses: 'hold' });
    expect(await old.say()).toEqual({ trail: ['body@v1'], result: RAN });
    expect(one.expired()).toEqual([expect.stringContaining(UPSTREAM_SERVICE)]);
    await old.close();
  });
}
