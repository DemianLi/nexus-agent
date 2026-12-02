import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { createKernelLeaf } from './kernel-leaf-host.js';
import type { LeafReportBody } from './kernel-leaf.js';
import { V2_FIXTURE_ID, V2_FIXTURE_TOOL } from './kernel-v2.fixture.js';
import { loadPluginConfig } from './plugin-config.js';

const V2_MODULE = import.meta.resolve('./kernel-v2.fixture.ts');
const temporary: string[] = [];
const roots: CordisRoot[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await root.dispose().catch(() => undefined);
  for (const dir of temporary.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-leaf-host-'));
  temporary.push(dir);
  chmodSync(dir, 0o700);
  const shipped = join(dir, 'cordis.yml');
  const root = createCordisRoot();
  roots.push(root);
  root.tree.hostKernel();
  const reports: LeafReportBody[] = [];
  const leaf = createKernelLeaf(
    root.tree,
    (body) => {
      reports.push(body);
      return Promise.resolve();
    },
    () => Promise.resolve(),
    () => undefined,
  );
  return {
    root,
    leaf,
    reports,
    load: (yaml: string) => {
      writeFileSync(shipped, yaml, { mode: 0o600 });
      chmodSync(shipped, 0o600);
      return loadPluginConfig(
        { shipped, overlays: [], warn: () => undefined },
        { tree: root.tree },
      );
    },
    async apply(plugin: string, row: number): Promise<LeafReportBody> {
      leaf.apply({ row, era: 0, seq: row, plugin, config: {}, handles: ['tools'] });
      while (reports.find((body) => body.row === row) === undefined) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return reports.find((body) => body.row === row)!;
    },
  };
}

const listing = `- id: ${V2_FIXTURE_ID}\n  name: '${V2_MODULE}'\n`;

describe('葉子的插件表照清單收', () => {
  it('清單上 v2 的列：取它模組的 v2 入口掛上，工具登進樹；插件表沒有寫死任何一顆', async () => {
    const { root, load, apply } = fixture();
    await load(listing);
    expect((await apply(V2_FIXTURE_ID, 0)).outcome).toBe('applied');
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
    expect(root.tree.kernelTools(V2_FIXTURE_ID)).toEqual([V2_FIXTURE_TOOL]);
  });
});
