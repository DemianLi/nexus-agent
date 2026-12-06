import { describe, expect, it } from 'vitest';

import {
  collectDependencyViolations,
  collectManifestViolations,
} from '../../../scripts/verify-lib-manifests.js';
import type { Manifest, WorkspacePackage } from '../../../scripts/workspace-packages.js';

/**
 * 每個套件的 manifest 都指 `lib/`（#1502 刀 1）。這份規則掛在 gate（`verify-lib-manifests`）；這裡對著真的 repo 量一次，
 * 再用手造的 manifest 證明每一條會紅——規則在真 repo 上全綠，不代表它擋得住退回 `src/` 的那一刻。
 */

/** 借 `harness/packages/nexus-deque` 的目錄：它有 `src/index.ts`，沒有 `src/missing.ts`。 */
function sample(manifest: Partial<Manifest>): WorkspacePackage {
  const full: Manifest = {
    name: '@nexus/deque',
    main: 'lib/index.js',
    exports: { '.': './lib/index.js', './src/*': './src/*', './package.json': './package.json' },
    files: ['lib'],
    ...manifest,
  };
  return {
    name: full.name,
    dir: 'harness/packages/nexus-deque',
    vendor: false,
    manifest: full,
    entries: {},
    aliases: [],
  };
}

const messages = (manifest: Partial<Manifest>): string[] =>
  collectManifestViolations([sample(manifest)]).map((violation) => violation.message);

describe('對著真的 repo', () => {
  it('每個套件的 manifest 都指 lib/，沒有收 src/', () => {
    expect(collectManifestViolations()).toEqual([]);
  });

  it('每個套件的相依形狀都合格（取代各套件逐檔的 package.json 測試）', () => {
    expect(collectDependencyViolations()).toEqual([]);
  });
});

describe('每一條規則都擋得住', () => {
  it('合格的樣子不報', () => {
    expect(messages({})).toEqual([]);
  });

  it('main 指 src', () => {
    expect(messages({ main: 'src/index.ts' }).join('\n')).toMatch(/main 是 "src\/index\.ts"/);
  });

  it('exports 的入口指 src（字串）', () => {
    expect(messages({ exports: { '.': './src/index.ts' } }).join('\n')).toMatch(/exports\["\."\]/);
  });

  it('exports 的入口指 src（條件物件的 default）；types 條件不算執行期入口', () => {
    expect(
      messages({
        exports: { '.': { types: './lib/types/index.d.ts', default: './src/index.ts' } },
      }),
    ).toHaveLength(1);
    expect(
      messages({
        exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } },
      }),
    ).toEqual([]);
  });

  it('bin 與 imports 指 src', () => {
    expect(messages({ bin: { x: 'src/index.ts' } }).join('\n')).toMatch(/bin\.x/);
    expect(messages({ imports: { '#a': './src/index.ts' } }).join('\n')).toMatch(/imports\["#a"\]/);
  });

  it('指到 lib 但 src 沒有對應的檔：編不出來', () => {
    expect(messages({ exports: { '.': './lib/missing.js' } }).join('\n')).toMatch(
      /src\/missing\.ts 不存在/,
    );
  });

  it('files 沒收 lib、或收了 src／.map', () => {
    expect(messages({ files: [] }).join('\n')).toMatch(/沒有收 lib/);
    expect(messages({ files: ['lib', 'src'] }).join('\n')).toMatch(/收了 "src"/);
    expect(messages({ files: ['lib', 'lib/index.js.map'] }).join('\n')).toMatch(/\.map/);
  });

  it('vendor 可以帶 src，但仍不收 .map', () => {
    const vendor = (files: string[]): string[] =>
      collectManifestViolations([{ ...sample({ files }), vendor: true }]).map(
        (violation) => violation.message,
      );
    expect(vendor(['lib', 'src'])).toEqual([]);
    expect(vendor(['lib', 'lib/types/index.d.ts.map']).join('\n')).toMatch(/\.map/);
    // 非 vendor 收 src 仍然紅（上面那條），這裡確認豁免沒有擴到別處。
    expect(messages({ files: ['lib', 'src'] }).join('\n')).toMatch(/收了 "src"/);
  });
});

describe('相依形狀的規則擋得住', () => {
  const problems = (name: string, manifest: Partial<Manifest>): string =>
    collectDependencyViolations([{ ...sample({ name, ...manifest }), name }])
      .map((violation) => violation.message)
      .join('\n');

  it('宿主給的套件進 dependencies、peer 沒有 dev 版本、定義套件帶執行期相依', () => {
    expect(problems('@nexus/plugin-x', { dependencies: { '@nexus/core': 'workspace:*' } })).toMatch(
      /@nexus\/core 在 dependencies/,
    );
    expect(
      problems('@nexus/plugin-x', { peerDependencies: { '@nexus/sdk': 'workspace:*' } }),
    ).toMatch(/peer @nexus\/sdk/);
    expect(problems('@nexus/goal', { dependencies: { zod: '^4' } })).toMatch(/dependencies 要空/);
  });

  it('指名禁用的相依：任何一區都擋，runtime 不碰 core 的套件只准放 dev', () => {
    for (const banned of ['dependencies', 'peerDependencies', 'devDependencies']) {
      expect(problems('@nexus/plugin-quickjs', { [banned]: { '@langchain/core': '1' } })).toMatch(
        /不能相依 @langchain\/core/,
      );
      expect(problems('@nexus/plugin-echo', { [banned]: { '@nexus/harness': '1' } })).toMatch(
        /不能相依 @nexus\/harness/,
      );
    }
    const core = { '@nexus/core': 'workspace:*' };
    expect(problems('@nexus/tools', { devDependencies: core })).toMatch(/不能相依 @nexus\/core/);
    expect(problems('@nexus/plugin-trajectory', { peerDependencies: core })).toMatch(
      /只能在 devDependencies/,
    );
    expect(problems('@nexus/plugin-trajectory', { devDependencies: core })).toBe('');
  });

  it('合格的形狀與 sdk 自己依賴 cordis 不報', () => {
    const ok = {
      peerDependencies: { '@nexus/core': 'workspace:*', '@nexus/cordis': '*' },
      devDependencies: { '@nexus/core': 'workspace:*' },
    };
    expect(problems('@nexus/plugin-x', ok)).toBe('');
    expect(problems('@nexus/sdk', { dependencies: { '@nexus/cordis': 'workspace:*' } })).toBe('');
  });
});
