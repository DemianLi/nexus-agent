/**
 * 發版腳本（`harness/scripts/release/`，含授權檔與 SBOM）的單元紅燈。
 *
 * 規則在真的 repo 上全綠，不代表它擋得住壞掉的那一刻，所以每一條都用手造的最小產物樹跑「好的不報、壞的報」。
 * 真的 `pnpm deploy` 出來的樹由 CI 的 `packed-install` job 驗（`verify-packed-install.ts`）。
 */

import {
  chmodSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  compareVersions,
  bumpManifests,
  nextVersion,
  replaceManifestVersion,
} from '../../../scripts/release/bump.js';
import { releaseMembers, sharedVersion } from '../../../scripts/release/members.js';
import {
  fileSha256,
  productName,
  sha256Line,
  spawnerOptionProblem,
} from '../../../scripts/release/pack.js';
import {
  BUNDLED_LICENSE_TEXTS,
  SBOM_FILE,
  collectClosureViolations,
  collectPayloadViolations,
  pruneThirdPartyMaps,
  pruneUnlinkedStoreEntries,
  removeSelfLink,
  removeWorkspaceManifest,
  shippedNames,
  walkInstalledGraph,
} from '../../../scripts/release/payload.js';
import {
  buildSbom,
  cycloneDxLicense,
  integrityToHashes,
  licenseProblems,
  listInstalledPackages,
  lockfileIntegrities,
  lockfileVersionProblems,
  npmPurl,
  renderSbom,
  repoLicense,
  sbomProblems,
  walkClosure,
} from '../../../scripts/release/sbom.js';
import {
  NATIVE_LICENSES_SOURCE,
  RUST_STD_COPYRIGHT,
  NATIVE_BINARIES,
  NATIVE_PACKAGES,
  REVIEWED_CRATE_LICENSES,
  SPAWNER_CRATES,
  SPAWNER_LICENSES_DIR,
  SPAWNER_LOCK,
  SPAWNER_NATIVE_LIBS,
  SPAWNER_PATH,
  elfProblems,
  lockedCrates,
  nativeLicenseDirs,
  runtimeLicenseDirs,
  spawnerCrateProblems,
  spawnerLockedCrates,
} from '../../../scripts/release/spawner.js';
import { assertInputMatches } from '../../../scripts/release/version.js';
import { parseLockfile } from '../../../scripts/workspace-packages.js';
import {
  attachedSbomProblems,
  checksumProblems,
  cleanEnv,
  secondServeProblems,
  smokeInstalledServe,
  strayProcesses,
} from '../../../scripts/release/verify-packed-install.js';
import { isPermissive } from '../../../scripts/gen-third-party-notices.js';
import { COMPOSITION_BINARY_NAME, HOST_BINARY_NAME, SUPERVISOR_PATH } from './process-launcher.js';
import { ROOT } from '../../../scripts/workspace-packages.js';

describe('版號', () => {
  it.each([
    ['0.0.0', 'patch', '0.0.1'],
    ['0.3.9', 'minor', '0.4.0'],
    ['1.2.3', 'major', '2.0.0'],
    ['0.1.0', '0.2.0', '0.2.0'],
    ['0.1.0', '0.1.1-rc.1', '0.1.1-rc.1'],
    ['0.1.1-rc.1', '0.1.1', '0.1.1'],
  ])('%s + %s → %s', (current, spec, expected) => {
    expect(nextVersion(current, spec)).toBe(expected);
  });

  it.each([
    ['0.2.0', '0.1.9'],
    ['0.2.0', '0.2.0'],
    ['0.2.0', 'v0.3.0'],
    ['0.2.0', 'big'],
    // prerelease 降版：同一個 x.y.z 加 prerelease 比正式版小；rc.2 → rc.1 也是降版
    ['0.0.0', '0.0.0-rc.1'],
    ['0.1.0-rc.2', '0.1.0-rc.1'],
    ['0.1.0-rc.1', '0.1.0-rc.1'],
    ['0.1.0', '0.1.0-rc.9'],
  ])('%s → %s 拒收', (current, spec) => {
    expect(() => nextVersion(current, spec)).toThrow();
  });

  it('compareVersions 照 semver 優先序', () => {
    const ascending = [
      '0.1.0-alpha',
      '0.1.0-alpha.1',
      '0.1.0-rc.2',
      '0.1.0-rc.10',
      '0.1.0',
      '0.1.1',
    ];
    for (let index = 1; index < ascending.length; index += 1) {
      expect(compareVersions(ascending[index - 1]!, ascending[index]!)).toBeLessThan(0);
      expect(compareVersions(ascending[index]!, ascending[index - 1]!)).toBeGreaterThan(0);
    }
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
  });

  it('只換 version，其餘位元組原樣；真的每份 manifest 換完 JSON 只差 version', () => {
    for (const member of releaseMembers()) {
      const text = readFileSync(join(ROOT, member.manifestPath), 'utf8');
      const next = replaceManifestVersion(text, '9.9.9');
      expect(JSON.parse(next)).toEqual({ ...JSON.parse(text), version: '9.9.9' });
      expect(next.length - text.length).toBe('9.9.9'.length - member.version.length);
    }
  });

  it('發版成員共用同一個版本（根、web、harness 的 apps 與 packages）；vendor 不在內', () => {
    const members = releaseMembers();
    expect(members.map((member) => member.manifestPath)).toContain('package.json');
    expect(members.map((member) => member.manifestPath)).toContain('web/package.json');
    expect(members.map((member) => member.manifestPath)).toContain(
      'harness/apps/harness/package.json',
    );
    expect(members.some((member) => member.manifestPath.startsWith('harness/vendor/'))).toBe(false);
    expect(() => sharedVersion(members)).not.toThrow();
  });

  it('發版成員等於 workspace 套件扣掉 vendor，加上根：另一條路（fs.globSync）展開同一份 pnpm-workspace.yaml', () => {
    const yaml = readFileSync(join(ROOT, 'pnpm-workspace.yaml'), 'utf8');
    const groups = [...yaml.matchAll(/^ {2}- '([^']+)'$/gm)].map((match) => match[1]!);
    expect(groups).toContain('web');
    const workspace = groups
      .flatMap((group) => globSync(`${group}/package.json`, { cwd: ROOT }))
      .map((path) => path.split(sep).join('/'));
    const expected = [
      'package.json',
      ...new Set(workspace.filter((path) => !path.startsWith('harness/vendor/'))),
    ].sort();
    expect(releaseMembers().map((member) => member.manifestPath)).toEqual(expected);
    expect(workspace.some((path) => path.startsWith('harness/vendor/'))).toBe(true);
  });

  it('有一份版本不同就拒收，訊息列出每一份', () => {
    expect(() =>
      sharedVersion([
        { name: 'a', manifestPath: 'a/package.json', version: '0.1.0' },
        { name: 'b', manifestPath: 'b/package.json', version: '0.2.0' },
      ]),
    ).toThrow(/a\/package.json: 0.1.0[\s\S]*b\/package.json: 0.2.0/u);
  });

  it('Release 輸入只拿來核對：vX.Y.Z 要等於 manifest', () => {
    expect(() => assertInputMatches('v0.1.0', '0.1.0')).not.toThrow();
    expect(() => assertInputMatches('v0.1.1', '0.1.0')).toThrow(/release:bump/u);
    expect(() => assertInputMatches('0.1.0', '0.1.0')).toThrow(/格式/u);
  });
});

describe('release:bump 的會話日誌格式版本檢查（#2736）', () => {
  // 版本與清單都是手造的：真的清單與格式版本會變，這裡不讀。
  const released = [9000, 9001];
  let root: string;
  const manifests = ['package.json', 'harness/apps/harness/package.json'];
  const text = '{\n  "name": "x",\n  "version": "1.2.3"\n}\n';
  const contents = (): string[] => manifests.map((path) => readFileSync(join(root, path), 'utf8'));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'release-bump-'));
    mkdirSync(join(root, 'harness/apps/harness'), { recursive: true });
    writeFileSync(join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'harness/apps/*'\n");
    for (const path of manifests) writeFileSync(join(root, path), text);
  });
  afterEach(() => void rmSync(root, { recursive: true, force: true }));

  it('目前的版本在清單裡：寫進每一份 manifest', () => {
    const format = { current: 9001, released };
    expect(bumpManifests('patch', { dryRun: false, root, format })).toEqual({
      from: '1.2.3',
      to: '1.2.4',
      count: 2,
    });
    expect(contents()).toEqual(manifests.map(() => text.replace('1.2.3', '1.2.4')));
  });

  it('目前的版本在清單裡、dry-run：不報也不寫', () => {
    const format = { current: 9001, released };
    expect(bumpManifests('patch', { dryRun: true, root, format }).to).toBe('1.2.4');
    expect(contents()).toEqual(manifests.map(() => text));
  });

  it.each([false, true])('目前的版本不在清單裡（dryRun=%s）：報錯，manifest 沒動', (dryRun) => {
    const format = { current: 9002, released };
    const run = (): unknown => bumpManifests('patch', { dryRun, root, format });
    // 訊息是給發版的人看的契約：哪一版、哪份清單、下一步。
    expect(run).toThrow(/9002.*RELEASED_SESSION_FORMAT_VERSIONS.*補清單與夾具.*第 4 點/u);
    expect(contents()).toEqual(manifests.map(() => text));
  });
});

describe('出貨清單的 name', () => {
  it('真的 cordis.yml／cordis.serve.yml：每個 - id: 都取得到一個 name', () => {
    for (const file of ['cordis.yml', 'cordis.serve.yml']) {
      const text = readFileSync(join(ROOT, 'harness/apps/harness', file), 'utf8');
      const rows = (text.match(/^- id:/gmu) ?? []).length;
      const disabled = (text.match(/^ {2}disabled: true$/gmu) ?? []).length;
      expect(shippedNames(text)).toHaveLength(rows - disabled);
    }
  });

  it('套件名、子路徑、#settings 都取；註解與 config 裡更深的 name 不取', () => {
    const text = [
      '# name: ignored',
      '- id: a',
      "  name: '@nexus/plugin-a'",
      '- id: b',
      '  name: "@nexus/core/sub"  # trailing',
      '- id: c',
      "  name: '#settings/x'",
      '  config:',
      '    name: nested',
    ].join('\n');
    expect(shippedNames(text)).toEqual(['@nexus/plugin-a', '@nexus/core/sub', '#settings/x']);
  });

  it('停用的列不取；disabled: false 照取', () => {
    const text = [
      '- id: a',
      "  name: '@nexus/plugin-a'",
      '  disabled: true',
      '- id: b',
      "  name: '@nexus/plugin-b'",
      '  disabled: false',
    ].join('\n');
    expect(shippedNames(text)).toEqual(['@nexus/plugin-b']);
  });

  it.each([
    ['根不是陣列', 'id: a\nname: x'],
    ['列不是物件', '- just-a-string'],
    ['group 形狀（group: true）', "- id: g\n  name: '@nexus/g'\n  group: true\n  config: []"],
    [
      'config 是陣列',
      "- id: g\n  name: '@nexus/g'\n  config:\n    - id: c\n      name: '@nexus/c'",
    ],
    ['沒有 name', '- id: a'],
    [
      'disabled 不是布林（__jsExpr 不接）',
      "- id: a\n  name: '@nexus/a'\n  disabled:\n    __jsExpr: x",
    ],
  ])('認不得的結構報錯、不跳過：%s', (_label, text) => {
    expect(() => shippedNames(text)).toThrow(/認不得|group|name|disabled/u);
  });
});

describe('sha256', () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'release-sha-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('一行是「雜湊、兩個空白、檔名」，sha256sum -c 讀得懂', () => {
    expect(sha256Line('ab', 'x.tar.gz')).toBe('ab  x.tar.gz\n');
    expect(productName('0.1.0', 'linux-x64')).toBe('nexus-agent-0.1.0-linux-x64');
  });

  it('對得上不報；改一個位元組、缺檔、檔名不符都報', () => {
    const tarball = join(dir, 'p.tar.gz');
    writeFileSync(tarball, 'payload');
    expect(checksumProblems(tarball)).toEqual(['缺 p.tar.gz.sha256']);
    writeFileSync(`${tarball}.sha256`, sha256Line(fileSha256(tarball), 'p.tar.gz'));
    expect(checksumProblems(tarball)).toEqual([]);
    writeFileSync(tarball, 'payloae');
    expect(checksumProblems(tarball).join()).toMatch(/對不上/u);
    writeFileSync(`${tarball}.sha256`, sha256Line(fileSha256(tarball), 'other.tar.gz'));
    expect(checksumProblems(tarball).join()).toMatch(/檔名/u);
  });
});

/**
 * 網頁打包的三顆字型的 OFL 全文。刻意寫死、不引 `payload.ts` 的常數：那邊少列一份，這裡的「少一份就紅」要跟著紅。
 */
const FONT_LICENSES = ['Geist-OFL.txt', 'GeistMono-OFL.txt', 'NotoSansTC-OFL.txt'];

/**
 * 最小的 64 位元小端 ELF：檔頭加上一個 program header。
 *
 * @param machine - `e_machine`（x64 是 62、arm64 是 183）。
 * @param options - `interp` 帶一個 PT_INTERP（動態連結），`tail` 接在後面的位元組（放 glibc 符號版本字串），
 *   `type` 是 `e_type`（預設 3，static-pie 與 PIE 都是這個）。
 */
function elf(
  machine: number,
  options: { interp?: boolean; tail?: string; type?: number } = {},
): Buffer {
  const header = Buffer.alloc(64 + 56);
  header.writeUInt32BE(0x7f454c46, 0);
  header[4] = 2;
  header[5] = 1;
  header.writeUInt16LE(options.type ?? 3, 16);
  header.writeUInt16LE(machine, 18);
  header.writeBigUInt64LE(64n, 32);
  header.writeUInt16LE(56, 54);
  header.writeUInt16LE(1, 56);
  header.writeUInt32LE(options.interp === true ? 3 : 1, 64);
  return Buffer.concat([header, Buffer.from(options.tail ?? '', 'latin1')]);
}

/** 一棵最小的、合格的產物樹。 */
function goodTree(root: string): void {
  const put = (path: string, text = '{}'): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put('package.json', '{"name":"@nexus/harness","version":"0.0.0","license":"MIT"}');
  put('build-stamp.json', '{"commit":"abc","dirty":false}');
  put('LICENSE', 'MIT License');
  put('THIRD_PARTY_NOTICES.md', '# 第三方授權');
  for (const file of BUNDLED_LICENSE_TEXTS) put(file, 'GNU');
  put(SBOM_FILE, '{}');
  put('cordis.yml', '');
  put('cordis.serve.yml', '');
  for (const entry of [
    'serve',
    'cli',
    'plugin-cli',
    'account-cli',
    'label-backfill-cli',
    'docker-check',
    'front-process',
    'conversation-process',
    'turn-stats/turn-stats-worker',
  ])
    put(`lib/${entry}.js`, '');
  put('node_modules/@nexus/web/dist/index.html', '<div id="root"></div>');
  for (const file of FONT_LICENSES) put(`node_modules/@nexus/web/dist/assets/fonts/${file}`, 'OFL');
  put('node_modules/.pnpm/@nexus+core@file+x/node_modules/@nexus/core/lib/index.js', '');
  put('node_modules/.pnpm/@nexus+cordis@file+v/node_modules/@nexus/cordis/lib/index.js', '');
  put('node_modules/.pnpm/@nexus+cordis@file+v/node_modules/@nexus/cordis/src/index.ts', '');
  put('node_modules/.pnpm/zod@4/node_modules/zod/index.js', '');
  // 內附 ripgrep：本體加目標平台的平台套件，rg 要有執行權限。
  put('node_modules/.pnpm/@vscode+ripgrep@1.18.0/node_modules/@vscode/ripgrep/lib/index.js', '');
  put(RG_BINARY, '');
  chmodSync(join(root, RG_BINARY), 0o755);
  mkdirSync(dirname(join(root, SPAWNER_PATH)), { recursive: true });
  for (const { path } of NATIVE_BINARIES) {
    writeFileSync(join(root, path), elf(62));
    chmodSync(join(root, path), 0o755);
  }
  put(RUST_STD_COPYRIGHT, '<html></html>');
  for (const dir of runtimeLicenseDirs(readFileSync(join(ROOT, SPAWNER_LOCK), 'utf8'))) {
    put(`${SPAWNER_LICENSES_DIR}/${dir}/LICENSE-MIT`, 'MIT');
  }
  for (const dir of nativeLicenseDirs()) put(`${SPAWNER_LICENSES_DIR}/${dir}/LICENSE`, 'text');
}

const RG_BINARY =
  'node_modules/.pnpm/@vscode+ripgrep-linux-x64@1.18.0/node_modules/@vscode/ripgrep-linux-x64/bin/rg';

const options = { nativeSuffix: 'linux-x64', vendorNames: ['@nexus/cordis'] };

describe('產物樹的內容檢查', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'release-payload-'));
    goodTree(root);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const messages = (): string =>
    collectPayloadViolations(root, options)
      .map((v) => `${v.path} ${v.message}`)
      .join('\n');

  it('合格的樹不報（vendor 帶 src/ 放行）', () => {
    expect(collectPayloadViolations(root, options)).toEqual([]);
  });

  it('pack 拿掉 deploy 寫進產物根的 pnpm-workspace.yaml 之後就合格；沒有時不動（#3983）', () => {
    writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []');
    expect(removeWorkspaceManifest(root)).toBe(true);
    expect(collectPayloadViolations(root, options)).toEqual([]);
    expect(removeWorkspaceManifest(root)).toBe(false);
  });

  it('產物 manifest 就是 harness/apps/harness/package.json，它宣告 MIT', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { license?: unknown };
    expect(manifest.license).toBe('MIT');
  });

  it.each<[string, () => void, RegExp]>([
    ['缺戳記', () => rmSync(join(root, 'build-stamp.json')), /build-stamp\.json/u],
    [
      '帶著只給測試的入口',
      () => writeFileSync(join(root, 'lib/serve-in-process.js'), ''),
      /lib\/serve-in-process\.js 只給測試的入口/u,
    ],
    ['缺 LICENSE', () => rmSync(join(root, 'LICENSE')), /^LICENSE 產物缺這個檔/mu],
    [
      '缺第三方授權清單',
      () => rmSync(join(root, 'THIRD_PARTY_NOTICES.md')),
      /THIRD_PARTY_NOTICES\.md 產物缺這個檔/u,
    ],
    ['缺 SBOM', () => rmSync(join(root, SBOM_FILE)), /sbom\.cdx\.json 產物缺這個檔/u],
    [
      '缺統計表的 worker 入口',
      () => rmSync(join(root, 'lib/turn-stats/turn-stats-worker.js')),
      /turn-stats-worker\.js 產物缺這個檔/u,
    ],
    ...BUNDLED_LICENSE_TEXTS.map(
      (file) =>
        [
          `缺產物要附的授權全文 ${file}`,
          () => rmSync(join(root, file)),
          new RegExp(`^${file.replace('.', '\\.')} 產物缺這個檔`, 'mu'),
        ] as [string, () => void, RegExp],
    ),
    // 期望值寫死 MIT、不引產品常數。
    [
      'manifest 沒有 license',
      () => writeFileSync(join(root, 'package.json'), '{"name":"@nexus/harness"}'),
      /^package\.json 產物 manifest 的 license 是 undefined，應為 MIT$/mu,
    ],
    [
      'manifest 的 license 不是 MIT',
      () => writeFileSync(join(root, 'package.json'), '{"license":"Apache-2.0"}'),
      /^package\.json 產物 manifest 的 license 是 "Apache-2\.0"，應為 MIT$/mu,
    ],
    ...FONT_LICENSES.map(
      (file) =>
        [
          `缺字型的 OFL 全文 ${file}`,
          () => rmSync(join(root, `node_modules/@nexus/web/dist/assets/fonts/${file}`)),
          new RegExp(`fonts/${file.replace('.', '\\.')} 網頁打包的字型缺 OFL`, 'u'),
        ] satisfies [string, () => void, RegExp],
    ),
    ['缺入口', () => rmSync(join(root, 'lib/serve.js')), /lib\/serve\.js/u],
    ['缺出貨清單', () => rmSync(join(root, 'cordis.yml')), /cordis\.yml/u],
    ['產物根有 src/', () => mkdirSync(join(root, 'src')), /不收 src/u],
    [
      '產物根有 deploy 寫的 pnpm-workspace.yaml',
      () => writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []'),
      /^pnpm-workspace\.yaml 產物根不收 workspace 設定檔/mu,
    ],
    [
      'workspace 套件帶 src/',
      () =>
        mkdirSync(join(root, 'node_modules/.pnpm/@nexus+core@file+x/node_modules/@nexus/core/src')),
      /@nexus\/core 帶了 src/u,
    ],
    [
      '缺網頁 dist',
      () => rmSync(join(root, 'node_modules/@nexus/web'), { recursive: true }),
      /dist/u,
    ],
    [
      '我們自己的 .map',
      () =>
        writeFileSync(
          join(
            root,
            'node_modules/.pnpm/@nexus+core@file+x/node_modules/@nexus/core/lib/index.js.map',
          ),
          '{}',
        ),
      /不收 \.map/u,
    ],
    [
      '開發工具進閉包',
      () =>
        mkdirSync(join(root, 'node_modules/.pnpm/vitest@4/node_modules/vitest'), {
          recursive: true,
        }),
      /開發工具/u,
    ],
    [
      '缺內附 ripgrep 本體',
      () =>
        rmSync(join(root, 'node_modules/.pnpm/@vscode+ripgrep@1.18.0'), {
          recursive: true,
        }),
      /缺 @vscode\/ripgrep（/u,
    ],
    [
      '缺目標平台的內附 ripgrep',
      () =>
        rmSync(join(root, 'node_modules/.pnpm/@vscode+ripgrep-linux-x64@1.18.0'), {
          recursive: true,
        }),
      /缺目標平台的 @vscode\/ripgrep-linux-x64/u,
    ],
    [
      '內附的只有別的平台（darwin 的不算 linux 的）',
      () => {
        rmSync(join(root, 'node_modules/.pnpm/@vscode+ripgrep-linux-x64@1.18.0'), {
          recursive: true,
        });
        mkdirSync(
          join(
            root,
            'node_modules/.pnpm/@vscode+ripgrep-darwin-arm64@1.18.0/node_modules/@vscode/ripgrep-darwin-arm64/bin',
          ),
          { recursive: true },
        );
      },
      /缺目標平台的 @vscode\/ripgrep-linux-x64（找到：@vscode\+ripgrep-darwin-arm64@1\.18\.0）/u,
    ],
    ['內附的 rg 執行檔不在', () => rmSync(join(root, RG_BINARY)), /內附的 rg 執行檔不在/u],
    [
      '內附的 rg 沒有執行權限',
      () => chmodSync(join(root, RG_BINARY), 0o644),
      /內附的 rg 沒有執行權限/u,
    ],
    ...NATIVE_BINARIES.map(
      ({ path, label }) =>
        [
          `缺${label}`,
          () => rmSync(join(root, path)),
          new RegExp(`^${path} ${label} 的執行檔不在$`, 'mu'),
        ] satisfies [string, () => void, RegExp],
    ),
    [
      '沙箱 spawner 沒有執行權限',
      () => chmodSync(join(root, SPAWNER_PATH), 0o644),
      /沙箱 spawner 沒有執行權限/u,
    ],
    [
      '沙箱 spawner 是別的架構',
      () => writeFileSync(join(root, SPAWNER_PATH), elf(183)),
      /沙箱 spawner ELF 的架構是 183，x64 應為 62/u,
    ],
    [
      '監督行程是別的架構',
      () => writeFileSync(join(root, 'native/nexus-supervisor'), elf(183)),
      /監督行程 ELF 的架構是 183，x64 應為 62/u,
    ],
    [
      '缺只有宿主用到的 crate 的授權全文',
      () => rmSync(join(root, SPAWNER_LICENSES_DIR, 'ring-0.17.14'), { recursive: true }),
      /ring-0\.17\.14 連進執行檔的 crate 缺授權全文/u,
    ],
    [
      '缺 musl 的授權原文',
      () => rmSync(join(root, SPAWNER_LICENSES_DIR, 'musl-1.2.5'), { recursive: true }),
      /licenses\/sandbox-spawner\/musl-1\.2\.5 連進執行檔的 C 函式庫缺授權全文/u,
    ],
    [
      '缺標準函式庫的版權說明',
      () => rmSync(join(root, RUST_STD_COPYRIGHT)),
      /缺 Rust 標準函式庫的版權說明/u,
    ],
    [
      '連進執行檔的 crate 缺授權全文',
      () => rmSync(join(root, SPAWNER_LICENSES_DIR, 'libc-0.2.191'), { recursive: true }),
      /libc-0\.2\.191 連進執行檔的 crate 缺授權全文/u,
    ],
    [
      '多一個表上沒標成連進執行檔的 crate',
      () => mkdirSync(join(root, SPAWNER_LICENSES_DIR, 'syn-2.0.119')),
      /syn-2\.0\.119 SPAWNER_CRATES 沒把它標成連進執行檔/u,
    ],
    ['絕對符號連結', () => symlinkSync('/etc/hosts', join(root, 'abs')), /絕對路徑/u],
    ['斷掉的符號連結', () => symlinkSync('./nowhere', join(root, 'dangling')), /解不開/u],
    [
      '跑出產物外的相對連結',
      () => symlinkSync('../../', join(root, 'node_modules/escape')),
      /產物外面/u,
    ],
  ])('壞的要報：%s', (_label, damage, pattern) => {
    damage();
    expect(messages()).toMatch(pattern);
  });

  it('pruneThirdPartyMaps 只刪第三方的 .map，我們自己的留著讓檢查抓', () => {
    const third = join(root, 'node_modules/.pnpm/zod@4/node_modules/zod/index.js.map');
    const ours = join(
      root,
      'node_modules/.pnpm/@nexus+core@file+x/node_modules/@nexus/core/lib/a.js.map',
    );
    writeFileSync(third, '{}');
    writeFileSync(ours, '{}');
    writeFileSync(join(root, 'node_modules/.pnpm/lock.yaml'), '');
    expect(pruneThirdPartyMaps(root)).toBe(1);
    expect(readdirSync(dirname(third))).not.toContain('index.js.map');
    expect(readdirSync(dirname(ours))).toContain('a.js.map');
  });

  it('pruneUnlinkedStoreEntries 只拿掉沒有連結指進去的項目，連帶只被它指著的也拿掉', () => {
    const tree = mkdtempSync(join(tmpdir(), 'release-prune-'));
    const store = join(tree, 'node_modules/.pnpm');
    const entry = (name: string, pkg: string): string => {
      const directory = join(store, name, 'node_modules', pkg);
      mkdirSync(directory, { recursive: true });
      writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: pkg }));
      return directory;
    };
    const link = (from: string, to: string): void => {
      mkdirSync(dirname(from), { recursive: true });
      symlinkSync(relative(dirname(from), to), from);
    };
    const sharp = entry('sharp@1', 'sharp');
    link(join(tree, 'node_modules/sharp'), sharp);
    // 只被 hoist 目錄指著的也算有人連（Node 從 `.pnpm/node_modules` 解析得到）。
    link(join(store, 'node_modules/undici-types'), entry('undici-types@7', 'undici-types'));
    // tslib 沒有任何連結；emnapi 沒有連結、只連到 wasm，wasm 只被 emnapi 指著：三個都要拿掉。
    entry('tslib@2', 'tslib');
    const wasm = entry('wasm@1', 'wasm');
    link(join(entry('emnapi@1', 'emnapi'), '..', 'wasm'), wasm);

    try {
      expect(pruneUnlinkedStoreEntries(tree)).toEqual(['emnapi@1', 'tslib@2', 'wasm@1']);
      expect(readdirSync(store).sort()).toEqual(['node_modules', 'sharp@1', 'undici-types@7']);
      expect(pruneUnlinkedStoreEntries(tree)).toEqual([]);
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });

  it('removeSelfLink 拿掉指回原始碼樹的 harness 連結，其他東西不動', () => {
    const link = join(root, 'node_modules/.pnpm/node_modules/@nexus/harness');
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync('/somewhere/else/apps/harness', link);
    expect(removeSelfLink(root)).toBe(true);
    expect(removeSelfLink(root)).toBe(false);
  });
});

describe('沙箱 spawner 的執行檔', () => {
  it('Linux 的產物一定要給 --spawner，其他平台給了就停', () => {
    expect(spawnerOptionProblem('linux', '/b')).toBeUndefined();
    expect(spawnerOptionProblem('darwin', undefined)).toBeUndefined();
    expect(spawnerOptionProblem('linux', undefined)).toMatch(/Linux 的產物要帶沙箱 spawner/u);
    expect(spawnerOptionProblem('darwin', '/b')).toMatch(/darwin 的產物不收 --spawner/u);
  });

  it('x64 要是 static-pie；arm64 只要求靜態連結，傳統的可執行型別也收', () => {
    expect(elfProblems(elf(62), 'x64')).toEqual([]);
    expect(elfProblems(elf(62, { type: 2 }), 'x64')).toEqual([
      'ELF 型別是 2，x64 要是 static-pie（3）',
    ]);
    expect(elfProblems(elf(183), 'arm64')).toEqual([]);
    expect(elfProblems(elf(183, { type: 2 }), 'arm64')).toEqual([]);
  });

  it('擋下編成 gnu 版的：動態連結、或檔內帶 glibc 的符號版本', () => {
    expect(elfProblems(elf(62, { interp: true }), 'x64')).toEqual([
      '是動態連結（有 PT_INTERP），要靜態連結 musl',
    ]);
    expect(elfProblems(elf(183, { tail: 'GLIBC_2.17\0GLIBC_2.2.5\0' }), 'arm64')).toEqual([
      '帶 glibc 的符號版本 GLIBC_2.17、GLIBC_2.2.5，不是 musl 版',
    ]);
  });

  it.each<[string, Buffer, string, RegExp]>([
    ['不是 ELF', Buffer.from('#!/bin/sh\n'.padEnd(80)), 'x64', /^不是 ELF$/u],
    [
      '32 位元',
      Buffer.concat([elf(62).subarray(0, 4), Buffer.from([1, 1]), elf(62).subarray(6)]),
      'x64',
      /不是 64 位元小端/u,
    ],
    ['可重定位檔（ET_REL）', elf(62, { type: 1 }), 'x64', /ELF 型別是 1/u],
    ['不認得的目標架構', elf(62), 'riscv64', /不認得目標架構 riscv64/u],
  ])('壞的要報：%s', (_label, bytes, arch, pattern) => {
    expect(elfProblems(bytes, arch).join('\n')).toMatch(pattern);
  });
});

describe('沙箱 spawner 的 crate 清單', () => {
  const lock = readFileSync(join(ROOT, SPAWNER_LOCK), 'utf8');
  const block = (name: string, version: string, deps: string[] = []): string =>
    `[[package]]\nname = "${name}"\nversion = "${version}"\n${
      deps.length === 0 ? '' : `dependencies = [\n${deps.map((dep) => ` "${dep}",\n`).join('')}]\n`
    }`;
  const names = (text: string): string[] =>
    spawnerLockedCrates(text).map((entry) => `${entry.name} ${entry.version}`);
  /** 把 `dep` 加進 lock 裡 `owner` 那個 `[[package]]` 的 `dependencies`。 */
  const depend = (text: string, owner: string, dep: string): string =>
    text.replace(
      new RegExp(`(\\nname = "${owner}"\\n[^[]*dependencies = \\[\\n)`, 'u'),
      `$1 "${dep}",\n`,
    );

  it('跟 repo 的 Cargo.lock 對得上', () => {
    expect(spawnerCrateProblems(lock)).toEqual([]);
  });

  it('同名多版本各一列，連進執行檔的目錄名帶版本', () => {
    const text = `version = 4\n\n${block('nexus-sandbox-spawner', '0.0.0', ['libc'])}\n${block('syn', '2.0.1')}\n${block('syn', '3.0.1')}\n${block('libc', '0.2.1')}\n${block('nexus-host', '0.0.0')}`;
    expect(lockedCrates(text)).toEqual([
      { name: 'nexus-sandbox-spawner', version: '0.0.0' },
      { name: 'syn', version: '2.0.1' },
      { name: 'syn', version: '3.0.1' },
      { name: 'libc', version: '0.2.1' },
      { name: 'nexus-host', version: '0.0.0' },
    ]);
    expect(runtimeLicenseDirs(text)).toEqual(['libc-0.2.1']);
  });

  it('Cargo.lock 多一個、或表上多一個，兩個方向都報', () => {
    const added = depend(`${lock}\n${block('rand', '0.9.0')}`, 'nexus-sandbox-spawner', 'rand');
    expect(spawnerCrateProblems(added).join('\n')).toMatch(/有 rand，SPAWNER_CRATES 沒有/u);
    const without = lock
      .replace(/\[\[package\]\]\nname = "quote"\n[^[]*/u, '')
      .replace(/^ "quote",\n/gmu, '');
    expect(spawnerCrateProblems(without).join('\n')).toMatch(
      /SPAWNER_CRATES 有 quote，[^ ]+ 沒有/u,
    );
  });

  it('兩個 package 走得到的都算，它們自己不算', () => {
    const listed = names(lock).map((entry) => entry.split(' ')[0]);
    for (const own of NATIVE_PACKAGES) {
      expect(lockedCrates(lock).map((entry) => entry.name)).toContain(own);
      expect(listed).not.toContain(own);
    }
    expect(listed).toContain('serde_json');
    expect(new Set(listed)).toEqual(new Set(SPAWNER_CRATES.map((entry) => entry.name)));
  });

  it('突變：宿主多用一個 crate，名單核對要報', () => {
    const mutated = depend(`${lock}\n${block('rand', '0.9.0')}`, 'nexus-host', 'rand');
    expect(spawnerCrateProblems(mutated).join('\n')).toMatch(/有 rand，SPAWNER_CRATES 沒有/u);
  });

  it('dependencies 帶版本的照版本走：沒人用的另一版不算進來', () => {
    const text = [
      block('nexus-host', '0.0.0', ['nexus-sandbox-spawner']),
      block('nexus-sandbox-spawner', '0.0.0', ['syn 2.0.1']),
      block('syn', '2.0.1', ['unicode-ident']),
      block('syn', '3.0.1'),
      block('unicode-ident', '1.0.0'),
    ].join('\n');
    expect(names(text)).toEqual(['syn 2.0.1', 'unicode-ident 1.0.0']);
  });

  it('dependencies 指到不存在的 crate、或 lock 裡缺了任一個 package，就停', () => {
    const both = `${block('nexus-sandbox-spawner', '0.0.0', ['ghost'])}\n${block('nexus-host', '0.0.0')}`;
    expect(() => spawnerLockedCrates(both)).toThrow(/dependencies 有 ghost，找不到/u);
    expect(() => spawnerLockedCrates(block('nexus-sandbox-spawner', '0.0.0'))).toThrow(
      /沒有 nexus-host/u,
    );
    expect(() => spawnerLockedCrates(block('libc', '0.2.1'))).toThrow(
      /沒有 nexus-sandbox-spawner/u,
    );
  });

  it('讀不出 name 或 version 就停，不靜靜少一列', () => {
    expect(() => lockedCrates('[[package]]\nname = "x"\n')).toThrow(/讀不出 name 或 version/u);
  });

  it('C 函式庫的清單跟 repo 裡的授權原文目錄兩個方向都對上，每個目錄都有檔', () => {
    const dir = join(ROOT, NATIVE_LICENSES_SOURCE);
    expect(readdirSync(dir).sort()).toEqual(nativeLicenseDirs());
    for (const name of nativeLicenseDirs()) expect(readdirSync(join(dir, name))).not.toEqual([]);
    expect(SPAWNER_NATIVE_LIBS.map((lib) => [lib.name, lib.license])).toEqual([
      ['llvm-libunwind', 'Apache-2.0 WITH LLVM-exception'],
      ['musl', 'MIT'],
    ]);
  });

  it('連進執行檔的都是寬鬆授權，或是逐顆審過的那幾個', () => {
    const rejected = SPAWNER_CRATES.filter(
      (entry) => entry.runtime && !isPermissive(entry.license),
    );
    expect(new Map(rejected.map((entry) => [entry.name, entry.license]))).toEqual(
      REVIEWED_CRATE_LICENSES,
    );
  });

  it('執行檔的位置跟啟動器找的位置一致（#3956）', () => {
    expect(NATIVE_BINARIES.map((binary) => binary.path)).toEqual([
      SPAWNER_PATH,
      SUPERVISOR_PATH,
      join(dirname(SUPERVISOR_PATH), HOST_BINARY_NAME),
      join(dirname(SUPERVISOR_PATH), COMPOSITION_BINARY_NAME),
    ]);
  });
});

describe('相依圖', () => {
  let root: string;
  beforeEach(() => void (root = mkdtempSync(join(tmpdir(), 'release-graph-'))));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const pkg = (dir: string, manifest: object): void => {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, 'package.json'), JSON.stringify(manifest));
  };

  it('完整的圖走得完；optional 的缺席不算，必要的缺席要報並帶鏈', () => {
    pkg('', { name: 'root', dependencies: { a: '1' }, optionalDependencies: { native: '1' } });
    pkg('node_modules/a', { name: 'a', dependencies: { b: '1' } });
    pkg('node_modules/b', { name: 'b' });
    expect(walkInstalledGraph(root)).toEqual({ missing: [], visited: 3 });

    rmSync(join(root, 'node_modules/b'), { recursive: true });
    expect(walkInstalledGraph(root).missing).toEqual(['root -> a -> b']);
  });
  it('NODE_PATH 上的套件不算進產物（#2366）', () => {
    pkg('', {
      name: 'root',
      peerDependencies: { vue: '^3' },
      peerDependenciesMeta: { vue: { optional: true } },
    });
    const outside = mkdtempSync(join(tmpdir(), 'release-node-path-'));
    try {
      mkdirSync(join(outside, 'vue'));
      writeFileSync(
        join(outside, 'vue', 'package.json'),
        JSON.stringify({ name: 'vue', version: '3.5.44' }),
      );
      // `Module.globalPaths` 在行程起來時由 `NODE_PATH` 算好，所以另起一個帶著它的行程。
      const sbom = pathToFileURL(join(ROOT, 'harness/scripts/release/sbom.ts')).href;
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `import { walkClosure } from ${JSON.stringify(sbom)};
console.log(JSON.stringify(walkClosure(${JSON.stringify(root)}).map((entry) => entry.name)));`,
        ],
        {
          cwd: ROOT,
          env: { ...process.env, NODE_PATH: outside, NODE_OPTIONS: '' },
          encoding: 'utf8',
        },
      );
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual(['root']);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('出貨清單每一列要解析得到', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'release-closure-'));
    const put = (path: string, text: string): void => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    put(
      'package.json',
      '{"name":"h","type":"module","imports":{"#settings/*":"./lib/settings/*.js"}}',
    );
    put('lib/settings/x.js', 'export {};');
    put(
      'node_modules/@nexus/a/package.json',
      '{"name":"@nexus/a","type":"module","exports":{".":"./lib/index.js","./sub":"./lib/sub.js"}}',
    );
    put('node_modules/@nexus/a/lib/index.js', 'export {};');
    put('node_modules/@nexus/a/lib/sub.js', 'export {};');
    put(
      'cordis.yml',
      "- id: a\n  name: '@nexus/a'\n- id: s\n  name: '@nexus/a/sub'\n- id: x\n  name: '#settings/x'\n",
    );
    put('cordis.serve.yml', '');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('套件、子路徑、#settings 都在：不報', () => {
    expect(collectClosureViolations(root)).toEqual([]);
  });

  it.each([
    [
      '套件不在',
      () => rmSync(join(root, 'node_modules/@nexus/a'), { recursive: true }),
      '@nexus/a',
    ],
    [
      '子路徑沒 export',
      () => rmSync(join(root, 'node_modules/@nexus/a/lib/sub.js')),
      '@nexus/a/sub',
    ],
    ['#settings 檔不在', () => rmSync(join(root, 'lib/settings/x.js')), '#settings/x'],
  ])('壞的要報：%s', (_label, damage, name) => {
    damage();
    expect(
      collectClosureViolations(root)
        .map((v) => v.message)
        .join(),
    ).toContain(name);
  });

  it('讀不到任何一列：報（解析規則壞了不能靜靜通過）', () => {
    writeFileSync(join(root, 'cordis.yml'), '');
    expect(collectClosureViolations(root)).toHaveLength(1);
  });
});

describe('verify-packed-install 的環境與收尾（#1657 審查第 4、5 項）', () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'release-verify-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const withoutPs = async <T>(body: () => T | Promise<T>): Promise<T> => {
    const saved = process.env.PATH;
    process.env.PATH = join(dir, 'no-such-bin');
    try {
      return await body();
    } finally {
      if (saved === undefined) delete process.env.PATH;
      else process.env.PATH = saved;
    }
  };

  it('cleanEnv 清掉遙測與宿主的 node 掛鉤，HOME 指進暫存目錄', () => {
    const saved = { ...process.env };
    process.env.NEXUS_OTLP_LOGS_URL = 'http://example.invalid/logs';
    process.env.NODE_OPTIONS = '--import tsx';
    process.env.NVIDIA_API_KEY = 'real';
    try {
      const env = cleanEnv(dir);
      expect(env.NEXUS_OTLP_LOGS_URL).toBeUndefined();
      expect(env.NODE_OPTIONS).toBeUndefined();
      expect(env.NVIDIA_API_KEY).toBe('verify-fake-key');
      expect(env.HOME).toBe(dir);
    } finally {
      for (const key of ['NEXUS_OTLP_LOGS_URL', 'NODE_OPTIONS', 'NVIDIA_API_KEY']) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it('ps 不存在：strayProcesses 回 problem，不拋錯', async () => {
    const result = await withoutPs(() => strayProcesses(dir));
    expect(result.lines).toEqual([]);
    expect(result.problem).toMatch(/ps 沒跑成/u);
  });

  it('ps 不存在時 smokeInstalledServe 仍記成 problem，且 serve 子行程被收掉（不留孤兒）', async () => {
    const root = join(dir, 'root');
    mkdirSync(join(root, 'lib'), { recursive: true });
    const pidFile = join(dir, 'serve.pid');
    writeFileSync(
      join(root, 'lib/serve.js'),
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
        "console.log('nexus-agent 在 http://127.0.0.1:1/');",
        "console.log('plugin：fake');",
        "process.on('SIGTERM', () => process.exit(0));",
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const problems = await withoutPs(() => smokeInstalledServe(root, dir, { ...process.env }, dir));
    expect(problems.join('\n')).toMatch(/ps 沒跑成/u);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u);
  }, 30_000);
});

describe('verify-packed-install 的第二台 serve（#2253）', () => {
  const run = (
    status: number | null,
    stderr: string,
  ): Parameters<typeof secondServeProblems>[0] => ({
    status,
    stdout: '',
    stderr,
  });

  it('被 home 鎖拒絕：沒有問題', () => {
    expect(secondServeProblems(run(6, '這個 home（/h）已經有另一個 serve 在用：鎖檔'))).toEqual([]);
  });

  it.each([
    ['起來了（逾時被殺）', run(null, '')],
    ['別的原因結束', run(6, 'EACCES')],
    ['不是監督行程停機的結束碼', run(1, '已經有另一個 serve 在用')],
    ['以 0 結束', run(0, '已經有另一個 serve 在用')],
  ])('%s：報', (_label, outcome) => {
    expect(secondServeProblems(outcome)).toHaveLength(1);
  });
});

/** `docs/operations/verify-install.md` 第 n 步的 `node -e` 程式原文。 */
function verifyInstallStep(n: number): string {
  const doc = readFileSync(join(ROOT, 'docs/operations/verify-install.md'), 'utf8');
  const step = new RegExp(`^${String(n)}\\. [\\s\\S]*?(?=^\\S|$(?![\\s\\S]))`, 'mu').exec(doc)?.[0];
  const script = / node -e '([^']*)'/u.exec(step ?? '')?.[1];
  if (script === undefined) throw new Error(`文件裡找不到第 ${String(n)} 步的 node -e`);
  return script;
}

describe('SBOM（#1545 步驟 4、驗收 6）', () => {
  let root: string;
  beforeEach(() => void (root = mkdtempSync(join(tmpdir(), 'release-sbom-'))));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const sri = (text: string): string =>
    `sha512-${createHash('sha512').update(text).digest('base64')}`;
  const hex = (text: string): string => createHash('sha512').update(text).digest('hex');

  /** 照 `pnpm deploy` 的 isolated 佈局：套件裝在 `.pnpm/<項目>/node_modules/<名字>`，其餘都是相對連結。 */
  const install = (entry: string, manifest: { name: string } & Record<string, unknown>): string => {
    const directory = join(root, 'node_modules/.pnpm', entry, 'node_modules', manifest.name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest));
    return directory;
  };
  const link = (from: string, to: string): void => {
    mkdirSync(dirname(from), { recursive: true });
    symlinkSync(relative(dirname(from), to), from);
  };

  // 根 → a（第三方）→ native-linux（只掛在 a 的 optionalDependencies，像平台二進位套件）；根 → @nexus/core（自己的、沒宣告 license）。
  const lockfile = [
    'lockfileVersion: "9.0"',
    'packages:',
    '  a@1.0.0:',
    `    resolution: {integrity: ${sri('a')}}`,
    '  native-linux@2.0.0:',
    `    resolution: {integrity: ${sri('native')}}`,
    '',
  ].join('\n');

  beforeEach(() => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: '@nexus/harness',
        version: '1.0.0',
        dependencies: { a: '1.0.0', '@nexus/core': 'workspace:*' },
      }),
    );
    const a = install('a@1.0.0', {
      name: 'a',
      version: '1.0.0',
      license: 'MIT',
      optionalDependencies: { 'native-linux': '2.0.0' },
    });
    const native = install('native-linux@2.0.0', {
      name: 'native-linux',
      version: '2.0.0',
      license: '(MIT OR Apache-2.0)',
    });
    const core = install('@nexus+core@file+packages+core', {
      name: '@nexus/core',
      version: '0.0.0',
    });
    link(join(root, 'node_modules/a'), a);
    link(join(root, 'node_modules/@nexus/core'), core);
    link(join(root, 'node_modules/.pnpm/a@1.0.0/node_modules/native-linux'), native);
    writeFileSync(join(root, 'node_modules/.pnpm/lock.yaml'), lockfile);
  });

  it('從閉包產生：只掛在 optionalDependencies 的套件也收；第三方帶 hex 雜湊，自己的不帶、授權取 repo 的', () => {
    const bom = buildSbom(root, { firstPartyLicense: 'MIT' });
    expect(bom.metadata.component).toMatchObject({
      type: 'application',
      group: '@nexus',
      name: 'harness',
      purl: 'pkg:npm/%40nexus/harness@1.0.0',
    });
    expect(bom.components.map((entry) => entry.purl)).toEqual([
      'pkg:npm/%40nexus/core@0.0.0',
      'pkg:npm/a@1.0.0',
      'pkg:npm/native-linux@2.0.0',
    ]);
    const [core, a, native] = bom.components;
    expect(core).toMatchObject({ licenses: [{ license: { id: 'MIT' } }] });
    expect(core).not.toHaveProperty('hashes');
    expect(a).toMatchObject({ hashes: [{ alg: 'SHA-512', content: hex('a') }] });
    expect(native).toMatchObject({
      licenses: [{ expression: '(MIT OR Apache-2.0)' }],
      hashes: [{ alg: 'SHA-512', content: hex('native') }],
    });
    // 位元組穩定：同一個閉包產兩次相同。
    expect(renderSbom(buildSbom(root, { firstPartyLicense: 'MIT' }))).toBe(renderSbom(bom));
  });

  it('同一個 name@version 有兩個 peer 變體目錄：只收一份，bom-ref 唯一', () => {
    // 根 → b → a 的另一個 peer 變體（另一個目錄、同一個 a@1.0.0），像 lockfile 裡 deepagents@1.13.1 的兩份。
    const twin = install('a@1.0.0_peer@1.0.0', { name: 'a', version: '1.0.0', license: 'MIT' });
    const b = install('b@1.0.0', {
      name: 'b',
      version: '1.0.0',
      license: 'MIT',
      dependencies: { a: '1.0.0' },
    });
    link(join(root, 'node_modules/.pnpm/b@1.0.0/node_modules/a'), twin);
    link(join(root, 'node_modules/b'), b);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: '@nexus/harness',
        version: '1.0.0',
        dependencies: { a: '1.0.0', b: '1.0.0', '@nexus/core': 'workspace:*' },
      }),
    );
    // 前提：依目錄走，a@1.0.0 真的走到兩次。
    expect(walkClosure(root, lockfile).filter((pkg) => pkg.name === 'a')).toHaveLength(2);

    const bom = buildSbom(root, {
      firstPartyLicense: 'MIT',
      lockfile: `${lockfile}  b@1.0.0:\n    resolution: {integrity: ${sri('b')}}\n`,
    });
    const refs = bom.components.map((entry) => entry['bom-ref']);
    expect(refs).toEqual([
      'pkg:npm/%40nexus/core@0.0.0',
      'pkg:npm/a@1.0.0',
      'pkg:npm/b@1.0.0',
      'pkg:npm/native-linux@2.0.0',
    ]);
  });

  it('只寫在 peerDependenciesMeta 的選用 peer 裝在閉包裡也收（sharp 的 @types/node），SBOM 跟閉包相同', () => {
    // 根 → sharp；sharp 的 manifest 只有 `peerDependenciesMeta`（沒有 `peerDependencies`），pnpm 照樣把 @types/node 連到它底下。
    const types = install('@types+node@24.0.0', {
      name: '@types/node',
      version: '24.0.0',
      license: 'MIT',
    });
    const sharp = install('sharp@0.35.5_@types+node@24.0.0', {
      name: 'sharp',
      version: '0.35.5',
      license: 'Apache-2.0',
      peerDependenciesMeta: { '@types/node': { optional: true } },
    });
    link(
      join(root, 'node_modules/.pnpm/sharp@0.35.5_@types+node@24.0.0/node_modules/@types/node'),
      types,
    );
    link(join(root, 'node_modules/sharp'), sharp);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: '@nexus/harness',
        version: '1.0.0',
        dependencies: { a: '1.0.0', sharp: '0.35.5', '@nexus/core': 'workspace:*' },
      }),
    );
    const bom = buildSbom(root, {
      firstPartyLicense: 'MIT',
      lockfile: `${lockfile}  sharp@0.35.5:\n    resolution: {integrity: ${sri('sharp')}}\n  '@types/node@24.0.0':\n    resolution: {integrity: ${sri('types')}}\n`,
    });
    expect(bom.components.map((entry) => entry.purl)).toContain('pkg:npm/%40types/node@24.0.0');
    writeFileSync(join(root, SBOM_FILE), renderSbom(bom));
    expect(sbomProblems(root)).toEqual([]);
  });

  // 根 → debug；`supports-color` 是 pnpm 補的選用 peer：debug 的 manifest 沒寫，只記在閉包 lockfile 的 `packages:`，
  // `supports-color` 連在 debug 旁邊。
  const installPnpmAddedPeer = (): string => {
    const debug = install('debug@2.6.9_supports-color@7.2.0', {
      name: 'debug',
      version: '2.6.9',
      license: 'MIT',
    });
    const color = install('supports-color@7.2.0', {
      name: 'supports-color',
      version: '7.2.0',
      license: 'MIT',
    });
    link(
      join(root, 'node_modules/.pnpm/debug@2.6.9_supports-color@7.2.0/node_modules/supports-color'),
      color,
    );
    link(join(root, 'node_modules/debug'), debug);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: '@nexus/harness',
        version: '1.0.0',
        dependencies: { a: '1.0.0', debug: '2.6.9', '@nexus/core': 'workspace:*' },
      }),
    );
    const peerLockfile = [
      lockfile.trimEnd(),
      '  debug@2.6.9:',
      `    resolution: {integrity: ${sri('debug')}}`,
      '    peerDependencies:',
      "      supports-color: '*'",
      "      not-installed: '*'",
      '  supports-color@7.2.0:',
      `    resolution: {integrity: ${sri('color')}}`,
      '',
    ].join('\n');
    writeFileSync(join(root, 'node_modules/.pnpm/lock.yaml'), peerLockfile);
    return peerLockfile;
  };

  it('pnpm 補的選用 peer（只記在閉包 lockfile、manifest 沒寫）也收，沒裝的那個略過', () => {
    installPnpmAddedPeer();
    const bom = buildSbom(root, { firstPartyLicense: 'MIT' });
    expect(bom.components.map((entry) => entry.purl)).toEqual([
      'pkg:npm/%40nexus/core@0.0.0',
      'pkg:npm/a@1.0.0',
      'pkg:npm/debug@2.6.9',
      'pkg:npm/native-linux@2.0.0',
      'pkg:npm/supports-color@7.2.0',
    ]);
    writeFileSync(join(root, SBOM_FILE), renderSbom(bom));
    expect(sbomProblems(root)).toEqual([]);
  });

  it('裝進閉包、manifest 與 lockfile 都走不到的套件：產生器不收，sbomProblems 照樣報', () => {
    installPnpmAddedPeer();
    const stray = install('stray@1.0.0', { name: 'stray', version: '1.0.0', license: 'MIT' });
    link(join(root, 'node_modules/.pnpm/a@1.0.0/node_modules/stray'), stray);
    writeFileSync(join(root, SBOM_FILE), renderSbom(buildSbom(root, { firstPartyLicense: 'MIT' })));
    expect(sbomProblems(root)).toEqual(['SBOM 漏了閉包裡的 stray@1.0.0']);
  });

  it('閉包的授權：寬鬆的、OFL 字型、sharp 的 libvips（LGPL）不報；其他非寬鬆的要報', () => {
    const entry = (name: string, license: string) => {
      const slash = name.startsWith('@') ? name.indexOf('/') : -1;
      return {
        ...(slash > 0 ? { group: name.slice(0, slash), name: name.slice(slash + 1) } : { name }),
        version: '1.0.0',
        licenses: [{ expression: license }],
      };
    };
    expect(
      licenseProblems({
        components: [
          entry('a', 'MIT'),
          entry('@fontsource-variable/geist', 'OFL-1.1'),
          entry('@img/sharp-libvips-linux-x64', 'LGPL-3.0-or-later'),
        ],
      }),
    ).toEqual([]);
    expect(
      licenseProblems({
        components: [
          entry('copyleft', 'LGPL-3.0-or-later'),
          entry('@img/sharp-libvips-linux-x64', 'GPL-3.0-only'),
          entry('font', 'OFL-1.1'),
        ],
      }),
    ).toEqual([
      expect.stringContaining('copyleft@1.0.0'),
      expect.stringContaining('@img/sharp-libvips-linux-x64@1.0.0'),
      expect.stringContaining('font@1.0.0'),
    ]);
  });

  it('docs/operations/verify-install.md 第 3、4 步原樣在夾具上跑：一致印顆數、0 結束；漏一顆就列出來、1 結束', () => {
    const run = (script: string) =>
      spawnSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8' });

    const bom = buildSbom(root, { firstPartyLicense: 'MIT' });
    writeFileSync(join(root, SBOM_FILE), renderSbom(bom));
    expect(run(verifyInstallStep(3)).stdout.split('\n')).toContain('a@1.0.0\tMIT');
    const same = run(verifyInstallStep(4));
    expect([same.status, same.stdout.trim()]).toEqual([0, '一致：4 顆']);

    writeFileSync(
      join(root, SBOM_FILE),
      renderSbom({
        ...bom,
        components: bom.components.filter((entry) => entry.name !== 'native-linux'),
      }),
    );
    const missing = run(verifyInstallStep(4));
    expect([missing.status, missing.stdout.trim()]).toEqual([
      1,
      'SBOM 漏了：native-linux@2.0.0\nSBOM 多了：',
    ]);
  });

  it('核對用的列法不走相依圖：列 .pnpm 裡實際裝了的，加上根', () => {
    expect([...listInstalledPackages(root)].sort()).toEqual([
      '@nexus/core@0.0.0',
      '@nexus/harness@1.0.0',
      'a@1.0.0',
      'native-linux@2.0.0',
    ]);
  });

  it('SBOM 與閉包相同不報；漏一顆、多一顆都報', () => {
    const bom = buildSbom(root, { firstPartyLicense: 'MIT' });
    writeFileSync(join(root, SBOM_FILE), renderSbom(bom));
    expect(sbomProblems(root)).toEqual([]);

    // 產生器漏了 optional 那一支的樣子：平台套件不在 SBOM 裡。
    writeFileSync(
      join(root, SBOM_FILE),
      renderSbom({
        ...bom,
        components: bom.components.filter((entry) => entry.name !== 'native-linux'),
      }),
    );
    expect(sbomProblems(root)).toEqual(['SBOM 漏了閉包裡的 native-linux@2.0.0']);

    const [, a] = bom.components;
    if (a === undefined) throw new Error('夾具少了 a');
    writeFileSync(
      join(root, SBOM_FILE),
      renderSbom({ ...bom, components: [...bom.components, { ...a, version: '9.9.9' }] }),
    );
    expect(sbomProblems(root)).toEqual(['SBOM 列了閉包裡沒有的 a@9.9.9']);

    rmSync(join(root, SBOM_FILE));
    expect(sbomProblems(root)).toEqual([`缺 ${SBOM_FILE}`]);
  });

  describe('沙箱 spawner 的元件（#1946）', () => {
    const libcSum = 'a'.repeat(64);
    const cargoLock = [
      'version = 4',
      '',
      '[[package]]',
      'name = "libc"',
      'version = "0.2.191"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      `checksum = "${libcSum}"`,
      '',
      '[[package]]',
      'name = "nexus-sandbox-spawner"',
      'version = "0.0.0"',
      'dependencies = [',
      ' "libc",',
      ' "syn",',
      ']',
      '',
      '[[package]]',
      'name = "nexus-host"',
      'version = "0.0.0"',
      'dependencies = [',
      ' "nexus-sandbox-spawner",',
      ']',
      '',
      '[[package]]',
      'name = "syn"',
      'version = "2.0.1"',
      `checksum = "${'b'.repeat(64)}"`,
      '',
    ].join('\n');
    const options = { firstPartyLicense: 'MIT', spawnerLock: cargoLock, rustChannel: '1.98.1' };
    const binary = (): string => join(root, SPAWNER_PATH);
    const sha256 = (path: string): string =>
      createHash('sha256').update(readFileSync(path)).digest('hex');

    beforeEach(() => {
      mkdirSync(dirname(binary()), { recursive: true });
      for (const { path } of NATIVE_BINARIES) writeFileSync(join(root, path), elf(62));
      mkdirSync(join(root, SPAWNER_LICENSES_DIR, 'libc-0.2.191'), { recursive: true });
      writeFileSync(join(root, SPAWNER_LICENSES_DIR, 'libc-0.2.191/LICENSE-MIT'), 'MIT');
      mkdirSync(dirname(join(root, RUST_STD_COPYRIGHT)), { recursive: true });
      writeFileSync(join(root, RUST_STD_COPYRIGHT), '<html></html>');
      for (const dir of nativeLicenseDirs()) {
        mkdirSync(join(root, SPAWNER_LICENSES_DIR, dir), { recursive: true });
        writeFileSync(join(root, SPAWNER_LICENSES_DIR, dir, 'LICENSE'), 'text');
      }
    });

    const write = (bom: ReturnType<typeof buildSbom>): void =>
      writeFileSync(join(root, SBOM_FILE), renderSbom(bom));
    const without = (bom: ReturnType<typeof buildSbom>, purl: string) => ({
      ...bom,
      components: bom.components.filter((entry) => entry.purl !== purl),
    });

    it('列執行檔（雜湊是執行檔的 SHA-256）、標準函式庫、C 函式庫、連進去的 crate（雜湊是 Cargo.lock 的 checksum）；只在編譯期用的不列', () => {
      const bom = buildSbom(root, options);
      const byPurl = new Map(bom.components.map((entry) => [entry.purl, entry]));
      expect(byPurl.get('pkg:generic/nexus-sandbox-spawner@0.0.0')).toMatchObject({
        type: 'application',
        licenses: [{ license: { id: 'MIT' } }],
        hashes: [{ alg: 'SHA-256', content: sha256(binary()) }],
      });
      expect(byPurl.get('pkg:generic/rust-std@1.98.1')).toMatchObject({
        licenses: [{ expression: 'MIT OR Apache-2.0' }],
      });
      expect(byPurl.get('pkg:cargo/libc@0.2.191')).toMatchObject({
        type: 'library',
        name: 'libc',
        licenses: [{ expression: 'MIT OR Apache-2.0' }],
        hashes: [{ alg: 'SHA-256', content: libcSum }],
      });
      expect(byPurl.get('pkg:generic/llvm-libunwind@22.1.8')).toMatchObject({
        licenses: [{ expression: 'Apache-2.0 WITH LLVM-exception' }],
      });
      expect(byPurl.get('pkg:generic/musl@1.2.5')).toMatchObject({
        licenses: [{ license: { id: 'MIT' } }],
      });
      for (const name of ['nexus-supervisor', 'nexus-host', 'nexus-composition']) {
        expect(byPurl.get(`pkg:generic/${name}@0.0.0`)).toMatchObject({
          type: 'application',
          hashes: [{ alg: 'SHA-256', content: sha256(join(root, 'native', name)) }],
        });
      }
      expect([...byPurl.keys()].filter((purl) => !purl.startsWith('pkg:npm/'))).toEqual([
        'pkg:cargo/libc@0.2.191',
        'pkg:generic/llvm-libunwind@22.1.8',
        'pkg:generic/musl@1.2.5',
        'pkg:generic/nexus-composition@0.0.0',
        'pkg:generic/nexus-host@0.0.0',
        'pkg:generic/nexus-sandbox-spawner@0.0.0',
        'pkg:generic/nexus-supervisor@0.0.0',
        'pkg:generic/rust-std@1.98.1',
      ]);
    });

    it('沒有執行檔的產物不列 spawner 那一側', () => {
      rmSync(binary());
      expect(buildSbom(root, options).components.map((entry) => entry.purl)).toEqual([
        'pkg:npm/%40nexus/core@0.0.0',
        'pkg:npm/a@1.0.0',
        'pkg:npm/native-linux@2.0.0',
      ]);
    });

    it('連進去的 crate 在 Cargo.lock 沒有 checksum：拋錯', () => {
      expect(() =>
        buildSbom(root, { ...options, spawnerLock: cargoLock.replace(/^checksum = .*$/mu, '') }),
      ).toThrow(/pkg:cargo\/libc@0\.2\.191 在 .* 裡沒有 checksum/u);
    });

    it('產物帶宿主、Cargo.lock 卻沒有 nexus-host：拋錯', () => {
      expect(() =>
        buildSbom(root, {
          ...options,
          spawnerLock: cargoLock.replace('name = "nexus-host"', 'name = "other-host"'),
        }),
      ).toThrow(/沒有 nexus-host/u);
    });

    it('SBOM 與產物相同不報；npm 那一側不把 cargo 元件當成閉包外的', () => {
      write(buildSbom(root, options));
      expect(sbomProblems(root)).toEqual([]);
    });

    it.each<
      [
        string,
        (bom: ReturnType<typeof buildSbom>) => ReturnType<typeof buildSbom>,
        () => void,
        string[],
      ]
    >([
      [
        'SBOM 漏了 crate',
        (bom) => without(bom, 'pkg:cargo/libc@0.2.191'),
        () => {},
        ['SBOM 漏了產物裡的 pkg:cargo/libc@0.2.191'],
      ],
      [
        '產物多附了一個 crate 的授權（cargo tree 收到、表上沒標）',
        (bom) => bom,
        () => mkdirSync(join(root, SPAWNER_LICENSES_DIR, 'syn-2.0.1')),
        ['SBOM 漏了產物裡的 pkg:cargo/syn@2.0.1'],
      ],
      [
        'SBOM 漏了標準函式庫',
        (bom) => without(bom, 'pkg:generic/rust-std@1.98.1'),
        () => {},
        ['SBOM 漏了產物裡的 pkg:generic/rust-std'],
      ],
      [
        'SBOM 漏了 musl',
        (bom) => without(bom, 'pkg:generic/musl@1.2.5'),
        () => {},
        ['SBOM 漏了產物裡的 pkg:generic/musl@1.2.5'],
      ],
      [
        '產物沒附 LLVM libunwind 的授權，SBOM 卻列了',
        (bom) => bom,
        () =>
          rmSync(join(root, SPAWNER_LICENSES_DIR, 'llvm-libunwind-22.1.8'), { recursive: true }),
        ['SBOM 列了產物裡沒有的 pkg:generic/llvm-libunwind@22.1.8'],
      ],
      [
        'SBOM 漏了執行檔',
        (bom) => without(bom, 'pkg:generic/nexus-sandbox-spawner@0.0.0'),
        () => {},
        ['SBOM 漏了產物裡的 pkg:generic/nexus-sandbox-spawner'],
      ],
      [
        '產物裡沒有執行檔，SBOM 卻列了',
        (bom) => bom,
        () => rmSync(binary()),
        ['SBOM 列了產物裡沒有的 pkg:generic/nexus-sandbox-spawner'],
      ],
      [
        '執行檔被換過',
        (bom) => bom,
        () => writeFileSync(binary(), elf(62, { tail: 'x' })),
        [`SBOM 記的 ${SPAWNER_PATH} 的 SHA-256 跟產物裡的執行檔對不上`],
      ],
      ...['nexus-supervisor', 'nexus-host', 'nexus-composition'].map(
        (
          name,
        ): [
          string,
          (bom: ReturnType<typeof buildSbom>) => ReturnType<typeof buildSbom>,
          () => void,
          string[],
        ] => [
          `SBOM 漏了 ${name}`,
          (bom) => without(bom, `pkg:generic/${name}@0.0.0`),
          () => {},
          [`SBOM 漏了產物裡的 pkg:generic/${name}`],
        ],
      ),
      [
        '宿主被換過',
        (bom) => bom,
        () => writeFileSync(join(root, 'native/nexus-host'), elf(62, { tail: 'x' })),
        ['SBOM 記的 native/nexus-host 的 SHA-256 跟產物裡的執行檔對不上'],
      ],
      [
        '認不得的 purl',
        (bom) => ({
          ...bom,
          components: [...bom.components, { ...bom.components[0]!, purl: 'pkg:pypi/x@1' }],
        }),
        () => {},
        ['SBOM 有認不得的 purl：pkg:pypi/x@1'],
      ],
    ])('壞的要報：%s', (_label, edit, damage, expected) => {
      write(edit(buildSbom(root, options)));
      damage();
      expect(sbomProblems(root)).toEqual(expected);
    });

    it('docs/operations/verify-install.md 第 4 步認得 spawner 那一側：一致；漏一個 crate 就列出來', () => {
      const script = verifyInstallStep(4);
      const run = () =>
        spawnSync(process.execPath, ['-e', script], { cwd: root, encoding: 'utf8' });
      const bom = buildSbom(root, options);
      write(bom);
      expect([run().status, run().stdout.trim()]).toEqual([0, '一致：12 顆']);
      write(without(bom, 'pkg:cargo/libc@0.2.191'));
      expect([run().status, run().stdout.trim()]).toEqual([
        1,
        'SBOM 漏了：cargo:libc@0.2.191\nSBOM 多了：',
      ]);
      write(without(bom, 'pkg:generic/musl@1.2.5'));
      expect([run().status, run().stdout.trim()]).toEqual([
        1,
        'SBOM 漏了：musl@1.2.5\nSBOM 多了：',
      ]);
    });

    it('審過的例外只對 npm 元件放行；cargo 元件不是寬鬆授權就報，用 purl 指名', () => {
      const entry = (purl: string | undefined) => ({
        group: '@img',
        name: 'sharp-libvips-linux-x64',
        version: '1.0.0',
        ...(purl === undefined ? {} : { purl }),
        licenses: [{ expression: 'LGPL-3.0-or-later' }],
      });
      expect(
        licenseProblems({ components: [entry('pkg:npm/%40img/sharp-libvips-linux-x64@1.0.0')] }),
      ).toEqual([]);
      expect(licenseProblems({ components: [entry(undefined)] })).toEqual([]);
      expect(
        licenseProblems({ components: [entry('pkg:cargo/sharp-libvips-linux-x64@1.0.0')] }),
      ).toEqual([
        '產物裡的 pkg:cargo/sharp-libvips-linux-x64@1.0.0 授權是 LGPL-3.0-or-later，不是寬鬆授權也不在審過的例外裡',
      ]);
      expect(licenseProblems(buildSbom(root, options))).toEqual([]);
    });

    it('LLVM 的例外只放行 llvm-libunwind 的 Apache-2.0 WITH LLVM-exception：換授權、換元件都照樣報', () => {
      const lib = (purl: string, license: string) => ({
        name: 'x',
        version: '1',
        purl,
        licenses: [{ expression: license }],
      });
      expect(
        licenseProblems({
          components: [lib('pkg:generic/llvm-libunwind@22.1.8', 'Apache-2.0 WITH LLVM-exception')],
        }),
      ).toEqual([]);
      expect(
        licenseProblems({
          components: [
            lib('pkg:generic/llvm-libunwind@22.1.8', 'GPL-2.0-only WITH Classpath-exception-2.0'),
            lib('pkg:generic/compiler-rt@22.1.8', 'Apache-2.0 WITH LLVM-exception'),
            lib('pkg:cargo/llvm-libunwind@22.1.8', 'Apache-2.0 WITH LLVM-exception'),
          ],
        }),
      ).toEqual([
        '產物裡的 pkg:generic/llvm-libunwind@22.1.8 授權是 GPL-2.0-only WITH Classpath-exception-2.0，不是寬鬆授權也不在審過的例外裡',
        '產物裡的 pkg:generic/compiler-rt@22.1.8 授權是 Apache-2.0 WITH LLVM-exception，不是寬鬆授權也不在審過的例外裡',
        '產物裡的 pkg:cargo/llvm-libunwind@22.1.8 授權是 Apache-2.0 WITH LLVM-exception，不是寬鬆授權也不在審過的例外裡',
      ]);
    });
  });

  it('第三方在閉包 lockfile 裡查不到 integrity：拋錯，不靜靜省略', () => {
    expect(() =>
      buildSbom(root, {
        firstPartyLicense: 'MIT',
        lockfile: lockfile.split('  native-linux')[0] ?? '',
      }),
    ).toThrow(/native-linux@2\.0\.0 在閉包的 lockfile 裡查不到 integrity/u);
  });

  it('第三方沒有 license 或不是合法的 SPDX：拋錯', () => {
    expect(() => cycloneDxLicense(undefined, 'x@1')).toThrow(/沒有字串 license/u);
    expect(() => cycloneDxLicense('SEE LICENSE IN LICENSE.md', 'x@1')).toThrow(/不是合法的 SPDX/u);
    expect(cycloneDxLicense('Apache-2.0', 'x@1')).toEqual({ license: { id: 'Apache-2.0' } });
    // CycloneDX 的 id 只收 SPDX 清單上的值：LicenseRef 放 name。
    expect(cycloneDxLicense('LicenseRef-Proprietary', 'x@1')).toEqual({
      license: { name: 'LicenseRef-Proprietary' },
    });
    expect(cycloneDxLicense('GPL-2.0-or-later WITH Classpath-exception-2.0', 'x@1')).toEqual({
      expression: 'GPL-2.0-or-later WITH Classpath-exception-2.0',
    });
  });

  it('integrity 轉 hex；認不得的演算法拋錯', () => {
    expect(integrityToHashes(sri('a'))).toEqual([{ alg: 'SHA-512', content: hex('a') }]);
    expect(() => integrityToHashes('md5-AAAA')).toThrow(/認不得的 integrity/u);
    expect(npmPurl('@scope/x', '1.0.0')).toBe('pkg:npm/%40scope/x@1.0.0');
  });

  it('Cordis 與 rutis 的 MIT 聲明在要附的授權全文清單上，repo 裡有檔、rutis 兩行版權都在（#3393）', () => {
    expect(BUNDLED_LICENSE_TEXTS).toContain('licenses/cordis-MIT.txt');
    expect(BUNDLED_LICENSE_TEXTS).toContain('licenses/rutis-MIT.txt');
    const cordis = readFileSync(join(ROOT, 'licenses/cordis-MIT.txt'), 'utf8');
    const rutis = readFileSync(join(ROOT, 'licenses/rutis-MIT.txt'), 'utf8');
    expect(cordis).toContain('Copyright (c) 2021-present Shigma');
    expect(rutis).toContain('Copyright (c) 2021-present Shigma (Cordis)');
    expect(rutis).toContain('Copyright (c) 2026 eric8810 (rutis)');
  });

  it('repo 根 LICENSE 認得是 MIT；換了授權要先教它', () => {
    expect(repoLicense(readFileSync(join(ROOT, 'LICENSE'), 'utf8'))).toBe('MIT');
    expect(() => repoLicense('Apache License\n')).toThrow(/認不得/u);
  });

  it('Release 要附的那份：要在、對得上 .sha256、與產物裡的相同', () => {
    writeFileSync(join(root, SBOM_FILE), '{"a":1}\n');
    const tarball = join(root, 'nexus-agent-1.0.0-linux-x64.tar.gz');
    const attached = join(root, 'nexus-agent-1.0.0-linux-x64.cdx.json');
    expect(attachedSbomProblems(tarball, root)).toEqual([
      '缺 nexus-agent-1.0.0-linux-x64.cdx.json（Release 要附的 SBOM）',
    ]);
    writeFileSync(attached, '{"a":1}\n');
    writeFileSync(`${attached}.sha256`, sha256Line(fileSha256(attached), basename(attached)));
    expect(attachedSbomProblems(tarball, root)).toEqual([]);
    writeFileSync(join(root, SBOM_FILE), '{"a":2}\n');
    expect(attachedSbomProblems(tarball, root)).toEqual([
      `nexus-agent-1.0.0-linux-x64.cdx.json 與產物裡的 ${SBOM_FILE} 不同`,
    ]);
  });
});

describe('lockfile 的讀法與產物版本一致性（#3983）', () => {
  const body = `lockfileVersion: '9.0'

packages:

  '@langchain/core@1.2.9':
    resolution: {integrity: sha512-AAAA}

  a@1.0.0:
    resolution: {integrity: sha512-BBBB}
`;
  const withBoot = `---
lockfileVersion: '9.0'

importers:

  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.29.0
        version: 12.29.0

---
${body}`;

  it('只有一份文件時就是它；前面多一份 boot document 時取最後一份；空檔是 null', () => {
    expect(Object.keys((parseLockfile(body) as { packages: object }).packages)).toEqual([
      '@langchain/core@1.2.9',
      'a@1.0.0',
    ]);
    expect(parseLockfile(withBoot)).toEqual(parseLockfile(body));
    expect(parseLockfile('')).toBeNull();
  });

  it('閉包 lockfile 帶 boot document 照樣讀得到 integrity', () => {
    expect([...lockfileIntegrities(withBoot).keys()]).toEqual(['@langchain/core@1.2.9', 'a@1.0.0']);
  });

  it('閉包的版本都在 repo lockfile、點名的套件在閉包裡：不報', () => {
    const installed = new Set(['@nexus/harness@1.0.0', '@langchain/core@1.2.9', 'a@1.0.0']);
    expect(lockfileVersionProblems(installed, withBoot, ['@langchain/core'])).toEqual([]);
  });

  it('deploy 漂版：閉包裡的版本 repo lockfile 沒有就報', () => {
    const installed = new Set(['@nexus/harness@1.0.0', '@langchain/core@1.2.18', 'a@1.0.0']);
    expect(lockfileVersionProblems(installed, body, ['@langchain/core'])).toEqual([
      '閉包裡的 @langchain/core@1.2.18 不在 repo 的 pnpm-lock.yaml',
    ]);
  });

  it('點名的套件不在閉包裡就報，不靜靜放過', () => {
    const installed = new Set(['@nexus/harness@1.0.0', 'a@1.0.0']);
    expect(lockfileVersionProblems(installed, body, ['@langchain/core'])).toEqual([
      '閉包裡沒有 @langchain/core，版本一致性點名要驗它',
    ]);
  });
});
