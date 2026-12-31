import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createLeafRoot } from './leaf-root.js';
import type { LeafRoot } from './leaf-root.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import type { LeafReportBody } from './kernel-leaf.js';
import { createShoutTool, V2_FIXTURE_ID, V2_FIXTURE_TOOL } from './kernel-v2.fixture.js';
import { loadPluginConfig } from './plugin-config.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

const V2_MODULE = import.meta.resolve('./kernel-v2.fixture.ts');
const roots: LeafRoot[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await root.dispose().catch(() => undefined);
});

function fixture() {
  const dir = temps.tempDir('nexus-leaf-host-', { mode: 0o700 });
  const shipped = join(dir, 'cordis.yml');
  const root = createLeafRoot();
  roots.push(root);
  const reports: LeafReportBody[] = [];
  /** 扮內核：最近一次掛好的那一份算數。 */
  const listed: Record<string, { key: number; state: 'active' }> = {};
  const leaf = createKernelLeaf(
    root.tree,
    (body) => {
      reports.push(body);
      return Promise.resolve();
    },
    () => Promise.resolve({ rows: listed }),
    () => undefined,
  );
  const load = (yaml: string) => {
    writeFileSync(shipped, yaml, { mode: 0o600 });
    chmodSync(shipped, 0o600);
    return loadPluginConfig({ shipped, overlays: [], warn: () => undefined }, { tree: root.tree });
  };
  return {
    root,
    leaf,
    reports,
    load,
    async apply(plugin: string, row: number): Promise<LeafReportBody> {
      leaf.apply({ row, era: 0, seq: row, plugin, config: {}, handles: ['tools'] });
      while (reports.find((body) => body.row === row) === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const report = reports.find((body) => body.row === row)!;
      if (report.outcome === 'applied') listed[plugin] = { key: row, state: 'active' };
      return report;
    },
  };
}

const listing = `- id: ${V2_FIXTURE_ID}\n  name: '${V2_MODULE}'\n`;

describe('葉子的插件表照清單收', () => {
  it('清單上 v2 的列：取它模組的 v2 入口掛上，工具登進樹；插件表沒有寫死任何一顆', async () => {
    const { root, load, apply } = fixture();
    await load(listing);
    expect((await apply(V2_FIXTURE_ID, 0)).outcome).toBe('applied');
    await load(listing);
    expect(root.tree.kernelTools(V2_FIXTURE_ID)).toEqual([V2_FIXTURE_TOOL]);
  });

  it('不在清單上的插件不載入：連 echo 也一樣，那一列報 failed', async () => {
    const { root, load, apply } = fixture();
    await load(listing);
    const echo = await apply('echo', 1);
    expect(echo.outcome).toBe('failed');
    expect(echo.message).toContain('這個葉子沒有 echo 這個插件');
    expect(root.tree.kernelTools('echo')).toEqual([]);
  });

  it('從清單拿掉之後，同一個 id 再被指名也不載入', async () => {
    const { load, apply } = fixture();
    await load(listing);
    await load('[]\n');
    const gone = await apply(V2_FIXTURE_ID, 2);
    expect(gone.outcome).toBe('failed');
    expect(gone.message).toContain(`這個葉子沒有 ${V2_FIXTURE_ID} 這個插件`);
  });

  it('清單上一列的模組載不到：那一列掉在載入階段，其餘列照常交進內核', async () => {
    const { root, load, apply } = fixture();
    const result = await load(`- id: ghost\n  name: '/這個模組不存在.mjs'\n${listing}`);
    expect(result.dropped.map((one) => one.id)).toContain('ghost');
    expect((await apply(V2_FIXTURE_ID, 3)).outcome).toBe('applied');
    await load(listing);
    expect(root.tree.kernelTools(V2_FIXTURE_ID)).toEqual([V2_FIXTURE_TOOL]);
  });
});

describe('接手只照 tree 的回覆', () => {
  function hosted(replies: unknown[]) {
    const dir = temps.tempDir('nexus-leaf-host-', { mode: 0o700 });
    const root = createLeafRoot();
    roots.push(root);
    let late: (() => void) | undefined;
    const reports: LeafReportBody[] = [];
    const leaf = createKernelLeaf(
      root.tree,
      (body) => {
        reports.push(body);
        return Promise.resolve();
      },
      () => Promise.resolve(replies.shift()),
      () => undefined,
      {
        probe: {
          config: { parse: (raw: unknown) => raw },
          apply: ((
            handles: { tools: { register(tool: unknown): void } },
            config: { name: string },
          ) => {
            const register = (name: string): void =>
              handles.tools.register({ ...createShoutTool('！'), name });
            register(config.name);
            late = () => register('late');
          }) as never,
        },
      },
    );
    const shipped = join(dir, 'cordis.yml');
    writeFileSync(shipped, `- id: probe\n  name: '${V2_MODULE}'\n`, { mode: 0o600 });
    chmodSync(shipped, 0o600);
    return {
      root,
      late: () => late!(),
      load: () =>
        loadPluginConfig({ shipped, overlays: [], warn: () => undefined }, { tree: root.tree }),
      async apply(key: number, name: string): Promise<void> {
        leaf.apply({
          row: key,
          era: 0,
          seq: key,
          plugin: 'probe',
          config: { name },
          handles: ['tools'],
        });
        while (!reports.some((body) => body.row === key)) {
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      },
    };
  }

  const active = (key: number) => ({ rows: { probe: { key, state: 'active' } } });

  it('掛著兩份時，樹上只有回覆指名的那一份；名單上沒有了就放掉', async () => {
    const one = hosted([active(1), active(0), { rows: {} }]);
    await one.apply(0, 'old');
    await one.apply(1, 'new');
    expect(one.root.tree.kernelTools('probe')).toEqual([]);
    await one.load();
    expect(one.root.tree.kernelTools('probe')).toEqual(['new']);
    await one.load();
    expect(one.root.tree.kernelTools('probe')).toEqual(['old']);
    const gone = await one.load();
    expect(one.root.tree.kernelTools('probe')).toEqual([]);
    expect(gone.dropped.map((row) => row.id)).toEqual(['probe']);
  });

  it('掛好之後才登記的東西不上樹，不看它跟回覆誰快', async () => {
    const one = hosted([active(0)]);
    await one.apply(0, 'early');
    one.late();
    await one.load();
    expect(one.root.tree.kernelTools('probe')).toEqual(['early']);
  });

  it('回覆是 null（沒有名單）：講明白、不接手、不猜', async () => {
    const one = hosted([null]);
    await one.apply(0, 'early');
    const result = await one.load();
    expect(result.dropped[0]?.message).toContain('沒有列的名單');
    expect(one.root.tree.kernelTools('probe')).toEqual([]);
  });

  it.each([
    ['那一列不是物件', 'active'],
    ['state 不是字串', { key: 0, state: 1 }],
    ['key 不是數字', { key: '0', state: 'active' }],
    ['reason 不是字串', { state: 'failed', reason: 2 }],
  ])('回覆看不懂（%s）：講明白、不接手', async (_, probe) => {
    const one = hosted([{ rows: { probe } }]);
    await one.apply(0, 'early');
    const result = await one.load();
    expect(result.dropped[0]?.message).toContain('看不懂');
    expect(one.root.tree.kernelTools('probe')).toEqual([]);
  });

  it('回覆帶著沒接上的選配依賴：講出列、模組、服務與圈，同一條再來不重講，換了一條才再講', async () => {
    const cut = { row: 'probe', service: 'x', cycle: ['probe', 'other'] };
    const wider = { ...cut, cycle: ['probe', 'third', 'other'] };
    const one = hosted([
      { ...active(0), cuts: [cut] },
      { ...active(0), cuts: [cut] },
      { ...active(0), cuts: [wider] },
      { ...active(0), cuts: [wider, { ...wider, service: 'y' }] },
    ]);
    const told: unknown[] = [];
    one.root.tree.onKernelCut = (event) => told.push(event);
    await one.apply(0, 'early');
    expect((await one.load()).dropped).toEqual([]);
    const { row: id, service, cycle } = cut;
    const module = expect.stringContaining('kernel-v2.fixture') as unknown;
    expect(told).toEqual([{ id, module, service, cycle }]);
    await one.load();
    expect(told).toHaveLength(1);
    await one.load();
    expect(told[1]).toEqual({ id, module, service, cycle: wider.cycle });
    await one.load();
    expect(told.slice(2)).toEqual([{ id, module, service: 'y', cycle: wider.cycle }]);
  });

  it.each([
    ['不是陣列', {}],
    ['少了 row', [{ service: 'x', cycle: [] }]],
    ['少了 service', [{ row: 'probe', cycle: [] }]],
    ['cycle 不是陣列', [{ row: 'probe', service: 'x', cycle: 'probe' }]],
    ['cycle 裡不是字串', [{ row: 'probe', service: 'x', cycle: [1] }]],
  ])('回覆的 cuts 看不懂（%s）：講明白、不接手', async (_, cuts) => {
    const one = hosted([{ ...active(0), cuts }]);
    const told: unknown[] = [];
    one.root.tree.onKernelCut = (event) => told.push(event);
    await one.apply(0, 'early');
    const result = await one.load();
    expect(result.dropped[0]?.message).toContain('看不懂');
    expect(one.root.tree.kernelTools('probe')).toEqual([]);
    expect(told).toEqual([]);
  });

  it('回覆指名的那一份葉子沒有掛著：算掉了，不回正常', async () => {
    const one = hosted([active(7)]);
    await one.apply(0, 'early');
    const result = await one.load();
    expect(result.dropped.map((row) => row.id)).toEqual(['probe']);
    expect(one.root.tree.kernelTools('probe')).toEqual([]);
  });
});
