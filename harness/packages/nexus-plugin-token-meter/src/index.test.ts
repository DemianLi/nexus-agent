import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import * as tokenMeter from './index.js';
import { tokenMeterUnit } from './index.js';

/**
 * 這個套件的驗收分三塊：登記（#1421、#3517）、相依關係（#1421 驗收 G）、形狀。一致性在 `harness/apps/harness` 的
 * `kernel-conformance.integration.batch3b.test.ts`（真的內核）。
 *
 * 組裝點那一側（出貨清單上的 token-meter 經樹進來、停用它下一條 thread 沒有它的投影、開著的照舊）在 `harness/apps/harness` 的
 * `token-meter-on-tree.test.ts`；折疊本身在 `fold.test.ts`。這裡不重跑。
 */
function mount(signal: AbortSignal = new AbortController().signal): unknown[] {
  const registered: unknown[] = [];
  tokenMeter.apply(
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
    expect(tokenMeter.manifest.contract).toBe('v2');
    expect(tokenMeter.manifest.consumes).toEqual([{ token: 'projections', range: '^1.0.0' }]);
    expect(tokenMeter.manifest.provides).toEqual([]);
  });

  it('掛上之後登記的是這一列的單元', () => {
    expect(mount()).toEqual([tokenMeterUnit]);
  });

  it('掛的時候 signal 已經 abort：什麼都不登記', () => {
    const controller = new AbortController();
    controller.abort();
    expect(mount(controller.signal)).toEqual([]);
  });
});

describe('形狀', () => {
  it('沒有設定：未知欄位拒收', () => {
    expect(tokenMeter.Config.parse({})).toEqual({});
    expect(() => tokenMeter.Config.parse({ extra: 1 })).toThrow(/extra/);
  });

  it('沒有 default 匯出（Loader 的 unwrapExports 有 default 就取 default）', () => {
    expect('default' in tokenMeter).toBe(false);
  });

  it('單元宣告 children: true、key 與 wire 的投影名一致', () => {
    expect(tokenMeterUnit.children).toBe(true);
    expect(tokenMeterUnit.key).toBe('token-meter');
  });
});

describe('相依關係（#1421 驗收 G、PM 決策 3）', () => {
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
    ]);
    expect(pkg.dependencies).not.toHaveProperty('@nexus/core');
    expect(pkg.peerDependencies).not.toHaveProperty('@nexus/core');
    // `@nexus/cordis` 只剩 peer：`src` 不 import 它，是定義套件的 `provider.ts` 要（#3415 拿掉）。
    for (const name of Object.keys(pkg.peerDependencies)) {
      if (name === '@nexus/cordis') continue;
      expect(pkg.devDependencies[name]).toBe('workspace:*');
    }
    expect(pkg.devDependencies).not.toHaveProperty('@nexus/cordis');
    for (const file of ['fold.ts', 'index.ts']) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      expect(source).not.toMatch(/from '@nexus\/core/u);
    }
  });
});
