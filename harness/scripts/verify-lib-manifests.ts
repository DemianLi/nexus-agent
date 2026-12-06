/**
 * 每個 workspace 套件的 manifest 是不是「出貨的是 `lib/`」的形狀（[#1502](https://github.com/DemianLi/nexus-agent/issues/1502)，
 * 照 dsh `tool-fs-search/package.json:14-29` 與 `publication-payload.ts` 拒收 `src/`）：
 *
 * - `main`、`bin`、`imports` 與 `exports` 的每個入口都指 `./lib/…js`；唯二的例外是 `./package.json` 與 `./src/*`
 *   （後者只給 workspace 內的深路徑與型別用，裝出去的樹因為 `files` 沒有 `src/` 而不存在）；
 * - `files` 收 `lib`，不收 `src` 與 `.map`（`vendor/*` 照 dsh 豁免 `src`：dsh 的 vendor `files` 帶 `src`，`.map` 仍不收）；
 * - 每個 `lib/<路徑>.js` 都有對應的 `src/<路徑>.ts` 可編；
 * - 相依的形狀（`collectDependencyViolations`）：宿主給的 `@nexus/core`、`@nexus/sdk`、`@nexus/cordis` 不進 `dependencies`
 *   （安裝結果不能出現第二份），`@nexus/*` 的 peer 在 `devDependencies` 留 workspace 版本，定義套件沒有執行期相依。
 *
 * 跟 `gen-tsconfig-paths.ts --check` 一起接在 gate：新增套件忘了改成 `lib/`，或手滑把 `src/` 放進 `files`，合併前就紅。
 *
 * @module
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { ROOT, workspacePackages } from './workspace-packages.js';
import type { WorkspacePackage } from './workspace-packages.js';

export interface ManifestViolation {
  readonly dir: string;
  readonly message: string;
}

/** `exports` 裡不必指 `lib/` 的 key。 */
const EXEMPT_EXPORT_KEYS = new Set(['./package.json', './src/*']);

const LIB_FILE = /^\.?\/?lib\/(.+)\.js$/;

function targetsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (typeof value === 'object' && value !== null) {
    return (
      Object.entries(value as Record<string, unknown>)
        // `types` 條件指 `.d.ts`（vendor 由各自的 prepare 產），不是執行期入口。
        .filter(([condition]) => condition !== 'types')
        .flatMap(([, nested]) => targetsOf(nested))
    );
  }
  return [];
}

function checkTarget(
  pkg: WorkspacePackage,
  where: string,
  target: string,
  violations: ManifestViolation[],
): void {
  const match = LIB_FILE.exec(target);
  if (match?.[1] === undefined) {
    violations.push({
      dir: pkg.dir,
      message: `${where} 是 ${JSON.stringify(target)}，要指 ./lib/…js（出貨的是編好的 JS）`,
    });
    return;
  }
  // `imports` 的 `*`、`exports` 的 `*` 對到一群檔，逐檔存在與否由 tsdown 入口推導去管。
  if (match[1].includes('*')) return;
  if (!existsSync(join(ROOT, pkg.dir, 'src', `${match[1]}.ts`))) {
    violations.push({
      dir: pkg.dir,
      message: `${where} 指 ${target}，但 src/${match[1]}.ts 不存在，編不出來`,
    });
  }
}

/**
 * @param packages - 要檢的套件，省略即 repo 裡全部。
 * @returns 違規清單；空代表全部合格。
 */
export function collectManifestViolations(
  packages: readonly WorkspacePackage[] = workspacePackages(),
): ManifestViolation[] {
  const violations: ManifestViolation[] = [];
  for (const pkg of packages) {
    const { manifest } = pkg;
    if (manifest.main !== undefined) checkTarget(pkg, 'main', manifest.main, violations);
    const bin = typeof manifest.bin === 'string' ? { [manifest.name]: manifest.bin } : manifest.bin;
    for (const [name, target] of Object.entries(bin ?? {})) {
      checkTarget(pkg, `bin.${name}`, target, violations);
    }
    for (const [key, target] of Object.entries(manifest.imports ?? {})) {
      checkTarget(pkg, `imports[${JSON.stringify(key)}]`, target, violations);
    }
    for (const [key, value] of Object.entries(manifest.exports ?? {})) {
      if (EXEMPT_EXPORT_KEYS.has(key)) continue;
      for (const target of targetsOf(value)) {
        checkTarget(pkg, `exports[${JSON.stringify(key)}]`, target, violations);
      }
    }
    const files = manifest.files ?? [];
    if (!files.some((entry) => entry === 'lib' || entry.startsWith('lib/'))) {
      violations.push({ dir: pkg.dir, message: 'files 沒有收 lib，裝出去的樹會是空的' });
    }
    for (const entry of files) {
      // vendor 照 dsh `scripts/check-workspace-constraints.ts:481-483`：vendored 套件提早 return，不套「產物不帶 src」；
      // dsh 的 vendor `files` 帶 `src`（`vendor/cordis/package.json:26-32`）。`.map` 仍不收（vendor 的 tsconfig 沒開 declarationMap）。
      const isSource = entry === 'src' || entry.startsWith('src/');
      if ((isSource && !pkg.vendor) || entry.endsWith('.map')) {
        violations.push({
          dir: pkg.dir,
          message: `files 收了 ${JSON.stringify(entry)}：產物不帶 src/ 與 .map`,
        });
      }
    }
  }
  return violations;
}

/** 宿主給的套件：進 `dependencies` 會讓安裝結果出現第二份（`instanceof`、token 比對都會斷）。`@nexus/sdk` 自己依賴 cordis，不在此限。 */
const HOST_PROVIDED = ['@nexus/core', '@nexus/sdk', '@nexus/cordis'] as const;

/** 定義套件：只有型別、常數與契約，`dependencies` 必須是空的。 */
const NO_RUNTIME_DEPENDENCIES = new Set(
  ['approval-channel', 'commands', 'feedback', 'fs', 'goal', 'permission-presets']
    .concat(['projections', 'session', 'skills', 'subprocess', 'system-prompt', 'tool-result'])
    .map((name) => `@nexus/${name}`),
);

/** 套件 → 三區（dependencies、peerDependencies、devDependencies）任何一區都不能出現的相依。 */
const FORBIDDEN_ANYWHERE: Readonly<Record<string, readonly string[]>> = {
  '@nexus/plugin-echo': ['@nexus/core', '@nexus/harness', '@nexus/cordis'],
  '@nexus/plugin-quickjs': ['@nexus/core', '@nexus/harness', '@langchain/core'],
  '@nexus/tools': ['@nexus/core'],
};

/** 這些套件的執行期（dependencies、peerDependencies）不碰 core；開發時 `devDependencies` 可以放。 */
const NO_CORE_AT_RUNTIME = new Set(['@nexus/plugin-token-meter', '@nexus/plugin-trajectory']);

/**
 * @param packages - 要檢的套件，省略即 repo 裡全部。
 * @returns 違規清單；空代表全部合格。
 */
export function collectDependencyViolations(
  packages: readonly WorkspacePackage[] = workspacePackages(),
): ManifestViolation[] {
  const violations: ManifestViolation[] = [];
  for (const { dir, name, manifest } of packages) {
    if (!dir.startsWith('harness/packages/')) continue;
    const section = (key: string): Record<string, string> =>
      (manifest[key] ?? {}) as Record<string, string>;
    const [dependencies, peers, dev] = [
      section('dependencies'),
      section('peerDependencies'),
      section('devDependencies'),
    ];
    const fail = (message: string): number => violations.push({ dir, message });
    for (const host of HOST_PROVIDED) {
      const own = host === name || (host === '@nexus/cordis' && name === '@nexus/sdk');
      if (host in dependencies && !own)
        fail(`${host} 在 dependencies：宿主給的套件放 peerDependencies`);
    }
    for (const peer of Object.keys(peers).filter(
      (key) => key.startsWith('@nexus/') && key !== '@nexus/cordis',
    )) {
      if (dev[peer] !== 'workspace:*') fail(`peer ${peer} 在 devDependencies 要留 workspace:*`);
    }
    for (const banned of FORBIDDEN_ANYWHERE[name] ?? []) {
      if ([dependencies, peers, dev].some((deps) => banned in deps)) fail(`不能相依 ${banned}`);
    }
    if (NO_CORE_AT_RUNTIME.has(name) && ('@nexus/core' in dependencies || '@nexus/core' in peers)) {
      fail('@nexus/core 只能在 devDependencies');
    }
    if (NO_RUNTIME_DEPENDENCIES.has(name) && Object.keys(dependencies).length > 0) {
      fail('定義套件不帶執行期相依，dependencies 要空');
    }
  }
  return violations;
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
  const violations = [...collectManifestViolations(), ...collectDependencyViolations()];
  for (const violation of violations) {
    console.error(`verify-lib-manifests：${violation.dir}/package.json ${violation.message}`);
  }
  if (violations.length > 0) process.exitCode = 1;
  else console.log('verify-lib-manifests：所有套件的 manifest 都指 lib/。');
}
