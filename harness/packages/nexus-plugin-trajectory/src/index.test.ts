import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import * as trajectory from './index.js';
import { requestSnapshotsUnit, trajectoryUnit } from './index.js';

/**
 * 這個套件的驗收分三塊：登記（#1435、#3517）、相依關係（#1435 驗收 A）、形狀。一致性在 `harness/apps/harness` 的
 * `kernel-conformance.integration.batch3b.test.ts`（真的內核）。
 *
 * 組裝點那一側（出貨清單上的 trajectory 經樹進來、停用它下一條 thread 沒有它的投影、開著的照舊）在 `harness/apps/harness` 的
 * `trajectory-on-tree.test.ts`；折疊本身在 `trajectory.test.ts`、`snapshots.test.ts`。這裡不重跑。
 */
function mount(signal: AbortSignal = new AbortController().signal): unknown[] {
  const registered: unknown[] = [];
  trajectory.apply(
    {
      projections: {
        register: (unit) => {
          registered.push(unit);
          return () => undefined;
        },
      },
      log: { info: () => undefined },
    },
    {},
    signal,
  );
  return registered;
}

describe('樹上這一列', () => {
  it('manifest 標 v2，只宣告 projections（^1.0.0）', () => {
    expect(trajectory.manifest.contract).toBe('v2');
    expect(trajectory.manifest.consumes).toEqual([{ token: 'projections', range: '^1.0.0' }]);
    expect(trajectory.manifest.provides).toEqual([]);
  });

  it('掛上之後登記的是這一列的單元', () => {
    expect(mount()).toEqual([trajectoryUnit, requestSnapshotsUnit]);
  });

  it('掛的時候 signal 已經 abort：什麼都不登記', () => {
    const controller = new AbortController();
    controller.abort();
    expect(mount(controller.signal)).toEqual([]);
  });
});

describe('形狀', () => {
  it('沒有設定：未知欄位拒收', () => {
    expect(trajectory.Config.parse({})).toEqual({});
    expect(() => trajectory.Config.parse({ extra: 1 })).toThrow(/extra/);
  });

  it('沒有 default 匯出（Loader 的 unwrapExports 有 default 就取 default）', () => {
    expect('default' in trajectory).toBe(false);
  });

  it('兩個單元都宣告 children: true，key 與 wire 的投影名一致', () => {
    expect(trajectoryUnit.children).toBe(true);
    expect(requestSnapshotsUnit.children).toBe(true);
    expect(trajectoryUnit.key).toBe('trajectory');
    expect(requestSnapshotsUnit.key).toBe('request-snapshots');
  });
});

describe('相依關係（#1435 驗收 A）', () => {
  it('src 不 import @nexus/core；peer 只放定義套件、SDK 與 cordis；core 只在 devDependencies', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies).sort()).toEqual(['@nexus/wire', 'zod']);
    expect(Object.keys(pkg.peerDependencies).sort()).toEqual([
      '@nexus/cordis',
      '@nexus/projections',
      '@nexus/sdk',
      '@nexus/session',
    ]);
    expect(pkg.dependencies).not.toHaveProperty('@nexus/core');
    expect(pkg.peerDependencies).not.toHaveProperty('@nexus/core');
    // `@nexus/cordis` 只剩 peer：`src` 不 import 它，是定義套件的 `provider.ts` 要（#3415 拿掉）。
    for (const name of Object.keys(pkg.peerDependencies)) {
      if (name === '@nexus/cordis') continue;
      expect(pkg.devDependencies[name]).toBe('workspace:*');
    }
    expect(pkg.devDependencies).not.toHaveProperty('@nexus/cordis');
    // 掃 src 底下所有非測試檔（不只 index.ts）：靜態、動態、type import 都不准指到 @nexus/core。
    const sources = readdirSync(new URL('./', import.meta.url)).filter(
      (file) => file.endsWith('.ts') && !file.endsWith('.test.ts'),
    );
    expect(sources).toEqual(expect.arrayContaining(['index.ts', 'snapshots.ts', 'trajectory.ts']));
    for (const file of sources) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/(?:from|import\()\s*['"]@nexus\/core/u);
    }
  });
});
