/**
 * **切換門檻的 gate**（[#3383](https://github.com/DemianLi/nexus-agent/issues/3383) 第 1 項；判斷表是設計
 * `docs/design/plugin-contract-and-kernel.md` 14.2）。取代舊的遷出插件 gate（#1420），不並存。
 *
 * 純函式加讀檔，由 `switch-gate.test.ts` 在 `pnpm -r run test` 裡跑。逐顆看 `harness/packages/nexus-plugin-*`，
 * 逐列看出貨清單（`cordis.yml`、`cordis.serve.yml`），回一串違規，每一條指名**哪一顆或哪一列**、**哪一格**。
 *
 * 違規在遷移期間本來就有。`switch-gate.test.ts` 把今天的那幾條寫成清單，多一條或少一條都紅；`process-model`
 * 一旦不是 `single`（切換的那個 PR），清單就必須是空的（{@link switchBlockers}）。
 *
 * ## 格
 *
 * | cell | 什麼時候紅 |
 * | --- | --- |
 * | `entry` | 插件或列的模組載不進來 |
 * | `scripts` | 受管的插件缺 `scripts.lint` 或 `scripts.test`：`pnpm -r run` 會靜靜跳過它 |
 * | `lint` | 受管的插件沒套到 SDK 的 lint 設定（量 ESLint 解析後的最後設定） |
 * | `contract` | 不是 `contract: 'v2'`（含沒有 manifest、沒有 `contract` 欄、`v1-cordis`） |
 * | `conformance` | `v2`：`apps/harness/src/kernel-conformance.integration*.test.ts` 沒有一條對它跑新套件並要求全綠（`conformance-coverage.ts`）。還沒遷的：套件裡沒有測試呼叫舊的 `checkConformance` |
 * | `row-rules` | 清單上的列不在 `ROW_RULES`，或 specifier 對不上 |
 * | `row-form` | 不是函式插件的列沒有定去處，或去處是「變成插件／拿掉」而還沒做（{@link NON_FUNCTION_ROWS}） |
 * | `compat-leaf` | 清單上有相容葉（K14：只走測試路徑） |
 * | `suite` | 設計 14.2 要的七項裡，新套件還量不了的（{@link SUITE_GAPS}） |
 *
 * 紅掉的一致性格由那些整合測試自己報（訊息帶列名與格名）；這裡只量「有沒有被量而且要求全綠」。
 *
 * @module
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

import { pluginLintRules } from '@nexus/sdk/lint';
import { ESLint } from 'eslint';
import ts from 'typescript';
import { parse as parseYaml } from 'yaml';

import { greenManifestSpecifiers } from './conformance-coverage.js';
import { isFunctionPluginModule } from './plugin-tree.js';
import { ROW_RULES } from './plugin-row-rules.js';
import type { RowRule } from './plugin-row-rules.js';
import { isV2Module } from './v2-adapter.js';

/** 插件套件的目錄前綴：`harness/packages/nexus-plugin-*`。 */
const PLUGIN_DIR_PREFIX = 'nexus-plugin-';

/** 一顆插件套件。路徑一律是 repo 相對的 POSIX 路徑。 */
export interface PluginPackage {
  /** repo 相對的套件目錄，例如 `harness/packages/nexus-plugin-echo`。 */
  readonly dir: string;
  /** `package.json` 的 `name`。 */
  readonly name: string;
  /** 入口檔的絕對路徑；`exports["."]` 優先，其次 `main`。 */
  readonly entry: string;
  /** `package.json` 的 `scripts`。 */
  readonly scripts: Readonly<Record<string, string>>;
}

/** 判斷表上的一格，見檔頭。 */
export type SwitchGateCell =
  | 'entry'
  | 'scripts'
  | 'lint'
  | 'contract'
  | 'conformance'
  | 'row-rules'
  | 'row-form'
  | 'compat-leaf'
  | 'suite';

/** 一條違規。 */
export interface SwitchGateViolation {
  /** 哪一顆（`plugin:<套件名>`）、哪一列（`row:<列 id>`）或套件的哪一項（`suite:<名字>`）。 */
  readonly subject: string;
  readonly cell: SwitchGateCell;
  readonly message: string;
}

/** 載入結果：命名空間，或載入失敗的原因。 */
export type LoadedNamespace =
  | { readonly kind: 'loaded'; readonly namespace: unknown }
  | { readonly kind: 'failed'; readonly reason: string };

interface RawPackageJson {
  name?: unknown;
  main?: unknown;
  exports?: unknown;
  scripts?: unknown;
}

function entryOf(manifest: RawPackageJson): string | undefined {
  const exported = manifest.exports;
  if (typeof exported === 'object' && exported !== null) {
    const root = (exported as Record<string, unknown>)['.'];
    if (typeof root === 'string') return root;
  }
  return typeof manifest.main === 'string' ? manifest.main : undefined;
}

/**
 * manifest 的入口指 `lib/<路徑>.js`（#1502，出貨的是編好的 JS），而這個 gate 掃的是原始碼樹、可能還沒建過：
 * `lib/<路徑>.js` 對回 `src/<路徑>.ts`（跟 `harness/scripts/workspace-packages.ts` 推入口是同一條對應），對不到才照 manifest 寫的。
 */
function sourceEntry(packageDir: string, entry: string): string {
  const match = /^\.?\/?lib\/(.+)\.js$/.exec(entry);
  if (match?.[1] !== undefined) {
    const source = resolve(packageDir, 'src', `${match[1]}.ts`);
    if (existsSync(source)) return source;
  }
  return resolve(packageDir, entry);
}

/**
 * 掃出 `harness/packages/nexus-plugin-*` 每一顆。
 *
 * **找不到入口就拋，不回退**：入口是判別「遷出與否」的唯一依據，沒有它就沒辦法說這顆管不管，靜靜跳過的 gate
 * 比沒有 gate 更糟。
 *
 * @param root - repo 根（絕對路徑）。
 * @returns 依目錄名排序的套件。
 * @throws 某個套件的 `package.json` 沒有 `name`，或沒有入口。
 */
export function pluginPackages(root: string): PluginPackage[] {
  const packagesRoot = resolve(root, 'harness', 'packages');
  return readdirSync(packagesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(PLUGIN_DIR_PREFIX))
    .map((entry) => entry.name)
    .sort()
    .flatMap((directory) => {
      const manifestPath = join(packagesRoot, directory, 'package.json');
      if (!existsSync(manifestPath)) return [];
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as RawPackageJson;
      const dir = `harness/packages/${directory}`;
      if (typeof manifest.name !== 'string') throw new Error(`${dir}/package.json 沒有 name`);
      const entry = entryOf(manifest);
      if (entry === undefined) {
        throw new Error(`${dir}/package.json 沒有入口（exports["."] 或 main），無法判別它遷出與否`);
      }
      const scripts =
        typeof manifest.scripts === 'object' && manifest.scripts !== null
          ? (manifest.scripts as Record<string, string>)
          : {};
      return [
        {
          dir,
          name: manifest.name,
          entry: sourceEntry(resolve(packagesRoot, directory), entry),
          scripts,
        },
      ];
    });
}

/**
 * 依檔案路徑載入每一顆的入口。載入失敗的記成 `failed`，不拋：一顆壞了不該讓其他顆的結果消失。
 *
 * @param packages - {@link pluginPackages} 的結果。
 * @returns 套件目錄到載入結果。
 */
export async function loadPluginNamespaces(
  packages: readonly PluginPackage[],
): Promise<Map<string, LoadedNamespace>> {
  const loaded = new Map<string, LoadedNamespace>();
  for (const pkg of packages) {
    try {
      const namespace: unknown = await import(pathToFileURL(pkg.entry).href);
      loaded.set(pkg.dir, { kind: 'loaded', namespace });
    } catch (error) {
      loaded.set(pkg.dir, {
        kind: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return loaded;
}

/**
 * 哪些是遷出的：載得進來、{@link isFunctionPluginModule} 為真，而且 {@link isV2Module} 為假。
 *
 * @param packages - {@link pluginPackages} 的結果。
 * @param loaded - {@link loadPluginNamespaces} 的結果。
 */
export function migratedPackages(
  packages: readonly PluginPackage[],
  loaded: ReadonlyMap<string, LoadedNamespace>,
): PluginPackage[] {
  return packages.filter((pkg) => {
    const result = loaded.get(pkg.dir);
    return (
      result?.kind === 'loaded' &&
      isFunctionPluginModule(result.namespace) &&
      !isV2Module(result.namespace)
    );
  });
}

/**
 * 哪些是新契約的（`contract: 'v2'`）：載得進來、而且 {@link isV2Module} 為真。它們不跑舊的 `checkConformance`，
 * 見 {@link v2ConformanceViolations}。
 *
 * @param packages - {@link pluginPackages} 的結果。
 * @param loaded - {@link loadPluginNamespaces} 的結果。
 */
export function v2Packages(
  packages: readonly PluginPackage[],
  loaded: ReadonlyMap<string, LoadedNamespace>,
): PluginPackage[] {
  return packages.filter((pkg) => {
    const result = loaded.get(pkg.dir);
    return result?.kind === 'loaded' && isV2Module(result.namespace);
  });
}

/** `ESLint` 解析後的嚴重度是數字，SDK 匯出的是字串；比對前先對齊。 */
const SEVERITY: Record<string, number> = { off: 0, warn: 1, error: 2 };

function expectedRule(value: readonly unknown[]): unknown[] {
  const [severity, ...options] = value;
  return [typeof severity === 'string' ? SEVERITY[severity] : severity, ...options];
}

/**
 * 這一顆的 lint 設定有沒有生效：回違規訊息，沒有就回空陣列。
 *
 * 量的是 ESLint 對 `<pkg>/src/index.ts` 解析出的最後設定。
 */
async function lintViolations(root: string, pkg: PluginPackage): Promise<string[]> {
  const packageDir = resolve(root, pkg.dir);
  const probe = join(packageDir, 'src', 'index.ts');
  let resolved: { rules?: Record<string, unknown> } | undefined;
  try {
    resolved = (await new ESLint({ cwd: packageDir }).calculateConfigForFile(probe)) as
      { rules?: Record<string, unknown> } | undefined;
  } catch (error) {
    return [
      `載入 ESLint 設定失敗（${error instanceof Error ? error.message : String(error)}）：` +
        '`eslint.config.js` 要套用 `@nexus/sdk/lint`',
    ];
  }
  if (resolved === undefined) {
    return [`ESLint 把 \`${pkg.dir}/src/index.ts\` 當成被忽略的檔：lint 設定管不到插件的 src`];
  }
  const problems: string[] = [];
  for (const [ruleId, value] of Object.entries(pluginLintRules)) {
    const actual = resolved.rules?.[ruleId];
    if (!isDeepStrictEqual(actual, expectedRule(value))) {
      problems.push(
        `\`${ruleId}\` 在 \`src/index.ts\` 上沒有生效成 \`@nexus/sdk/lint\` 給的值：` +
          '`eslint.config.js` 要展開 `pluginLintConfig`，而且後面不能再寫一份蓋掉它',
      );
    }
  }
  return problems;
}

/** 套件裡的測試檔：`*.test.ts(x)`，不進 `node_modules`。 */
function testFilesOf(directory: string): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      if (name === 'node_modules' || name === 'dist') continue;
      const path = join(current, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.test\.tsx?$/.test(name)) found.push(path);
    }
  };
  if (existsSync(directory)) walk(directory);
  return found.sort();
}

const SDK_SPECIFIER = /^@nexus\/sdk(\/|$)/;
const CONFORMANCE = 'checkConformance';

/**
 * 這個檔有沒有呼叫從 `@nexus/sdk` 來的 `checkConformance`。
 *
 * 認三種拿到它的方式：具名 import（含 `as` 別名）、命名空間 import 後 `ns.checkConformance(...)`。
 * 註解、字串、沒有呼叫的 import 都不算。
 */
export function callsCheckConformance(sourceText: string, fileName = 'file.test.ts'): boolean {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const direct = new Set<string>();
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (!SDK_SPECIFIER.test(statement.moduleSpecifier.text)) continue;
    if (statement.importClause?.isTypeOnly === true) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
      continue;
    }
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const imported = (element.propertyName ?? element.name).text;
      if (imported === CONFORMANCE) direct.add(element.name.text);
    }
  }
  if (direct.size === 0 && namespaces.size === 0) return false;
  let called = false;
  const visit = (node: ts.Node): void => {
    if (called) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee) && direct.has(callee.text)) called = true;
      else if (
        ts.isPropertyAccessExpression(callee) &&
        ts.isIdentifier(callee.expression) &&
        namespaces.has(callee.expression.text) &&
        callee.name.text === CONFORMANCE
      ) {
        called = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return called;
}

function conformanceViolations(root: string, pkg: PluginPackage): string[] {
  const packageDir = resolve(root, pkg.dir);
  const files = testFilesOf(packageDir);
  const has = files.some((file) => callsCheckConformance(readFileSync(file, 'utf8'), file));
  if (has) return [];
  return [
    files.length === 0
      ? '沒有任何測試檔：要有一條測試呼叫從 `@nexus/sdk` 來的 `checkConformance`'
      : `${files.length} 個測試檔裡沒有一條呼叫從 \`@nexus/sdk\` import 的 \`checkConformance\`` +
        `（${files.map((file) => relative(packageDir, file)).join('、')}）`,
  ];
}

function scriptViolations(pkg: PluginPackage): string[] {
  return ['lint', 'test']
    .filter((name) => typeof pkg.scripts[name] !== 'string' || pkg.scripts[name] === '')
    .map(
      (name) =>
        `\`scripts.${name}\` 不在：少了它，\`pnpm -r run ${name}\` 會靜靜跳過這個套件，這一道檢查在 CI 上就沒跑`,
    );
}

/** 清單上的一列。 */
export interface ShippedRow {
  readonly id: string;
  readonly specifier: string;
}

/** 出貨清單兩個檔。 */
const SHIPPED_LISTS = ['cordis.yml', 'cordis.serve.yml'] as const;

interface RawRow {
  id?: unknown;
  name?: unknown;
  config?: { mode?: unknown };
}

function rawRows(root: string): RawRow[] {
  return SHIPPED_LISTS.flatMap(
    (file) =>
      parseYaml(
        readFileSync(resolve(root, 'harness', 'apps', 'harness', file), 'utf8'),
      ) as RawRow[],
  );
}

/**
 * 出貨清單上的每一列，含停用的。
 *
 * @param root - repo 根（絕對路徑）。
 * @throws 某一列沒有字串的 `id` 或 `name`。
 */
export function shippedRows(root: string): ShippedRow[] {
  return rawRows(root).map((row) => {
    if (typeof row.id !== 'string' || typeof row.name !== 'string') {
      throw new Error(`出貨清單有一列沒有 id 或 name：${JSON.stringify(row)}`);
    }
    return { id: row.id, specifier: row.name };
  });
}

/** 出貨的行程模型；那一列不在就是 `single`。 */
export function shippedProcessModel(root: string): string {
  const row = rawRows(root).find((found) => found.id === 'process-model');
  return typeof row?.config?.mode === 'string' ? row.config.mode : 'single';
}

const PLUGIN_SPECIFIER = /^(@nexus\/plugin-[^/]+)(\/.+)?$/;

/**
 * 載入清單上函式插件那幾列指到的模組（含子路徑，例如 `@nexus/plugin-skills/invocation`）。
 *
 * @returns 列 id 到載入結果；不是 `@nexus/plugin-*` 的列不在裡面。
 */
export async function loadRowNamespaces(
  root: string,
  packages: readonly PluginPackage[],
  rows: readonly ShippedRow[],
): Promise<Map<string, LoadedNamespace>> {
  const loaded = new Map<string, LoadedNamespace>();
  for (const row of rows) {
    const match = PLUGIN_SPECIFIER.exec(row.specifier);
    if (match === null) continue;
    try {
      const pkg = packages.find((found) => found.name === match[1]);
      if (pkg === undefined) throw new Error(`找不到套件 ${String(match[1])}`);
      let entry = pkg.entry;
      if (match[2] !== undefined) {
        const directory = resolve(root, pkg.dir);
        const manifest = JSON.parse(
          readFileSync(join(directory, 'package.json'), 'utf8'),
        ) as RawPackageJson;
        const target = (manifest.exports as Record<string, unknown> | undefined)?.[`.${match[2]}`];
        if (typeof target !== 'string') throw new Error(`exports 沒有 .${match[2]}`);
        entry = sourceEntry(directory, target);
      }
      const namespace: unknown = await import(pathToFileURL(entry).href);
      loaded.set(row.id, { kind: 'loaded', namespace });
    } catch (error) {
      loaded.set(row.id, {
        kind: 'failed',
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return loaded;
}

/**
 * 不是函式插件的列各自的去處，照 `docs/design/base-scope-and-row-destinations.md` 6.2（#3382）。
 * `base-setting`：併進底座設定，過。`plugin`：要變成 `v2` 插件；`removed`：要拿掉。後兩種還以舊形式留在清單上就是不過。
 * 表上沒有的列是「沒定去處」。
 */
export type RowDestination = 'base-setting' | 'plugin' | 'removed';

const BASE_SETTINGS = [
  'session-checkpoint-policy',
  'approval-gate',
  'session-persistence',
  'thread-title',
  'thread-title-llm',
  'thread-search',
  'session-reference',
  'thread-capacity',
  'memory-gauge',
  'ops-endpoints',
  'embed-login',
  'browser-session',
  'deliverable-files',
  'tool-text',
  'projection-flush',
  'downlink',
  'tool-result-stash',
  'spill-policy',
  'tool-fs-search',
  'tool-fs',
  'background-subagents',
  'subagent-model-selection',
  'agent-default-model',
  'recursion-limit',
  'turn-timeout',
  'goal-round-cap',
  'thread-deletion-store',
  'agent-loop',
  'logger-console',
  'attachment-images',
  'host-tools',
  'process-model',
] as const;

const TO_PLUGINS = [
  'repeat-reminder',
  'tool-result-pruner',
  'summarization',
  'observation-policy',
  'model-usage',
  'live-model',
  'cli-script',
] as const;

export const NON_FUNCTION_ROWS: Readonly<Record<string, RowDestination>> = Object.fromEntries([
  ...BASE_SETTINGS.map((id) => [id, 'base-setting'] as const),
  ...TO_PLUGINS.map((id) => [id, 'plugin'] as const),
  ['history-source', 'removed'] as const,
]);

/** 設計 14.2 的七項裡新套件還沒有格的。做出那一格的 PR 刪掉這裡對應的一筆。 */
export const SUITE_GAPS: readonly SwitchGateViolation[] = [
  {
    subject: 'suite:events-schema',
    cell: 'suite',
    message:
      '14.2 第 4 項（事件與 hook 的輸入輸出符合 schema，第 12 節）沒有格：manifest 還沒有事件與 hook 的 schema 可對',
  },
  {
    subject: 'suite:config-form',
    cell: 'suite',
    message:
      '14.2 第 5 項（設定 schema 與表單一致，C6）只量了一半：`config` 格只看未知鍵被拒收，v2 的 manifest 還沒有產生表單的路可對',
  },
  {
    subject: 'suite:stale-pointers',
    cell: 'suite',
    message:
      '14.2 第 7 項只量了一半：`stale` 格看舊世代的回報被丟、新世代起得來，沒有看重起後沒有東西還指向舊世代（第 16 節 I1）',
  },
];

const COMPAT_LEAF = /compat/i;

/** 這些測試檔 CI 的整合步驟照檔名前綴挑（`.github/workflows/ci.yml`），換了名字就不會帶著內核跑。 */
const CONFORMANCE_TEST_FILE = /(^|\/)kernel-conformance\.integration[^/]*\.test\.ts$/;

/**
 * 被新套件量過且要求全綠的模組 specifier。
 *
 * @param root - repo 根（絕對路徑）。
 */
export function conformanceCoverage(root: string): Set<string> {
  const dir = resolve(root, 'harness', 'apps', 'harness', 'src');
  return new Set(
    testFilesOf(dir)
      .filter((file) => CONFORMANCE_TEST_FILE.test(file))
      .flatMap((file) => greenManifestSpecifiers(readFileSync(file, 'utf8'), file)),
  );
}

/** gate 看的全部輸入；測試直接改其中一份就能做突變。 */
export interface SwitchGateInput {
  readonly root: string;
  readonly packages: readonly PluginPackage[];
  readonly loaded: ReadonlyMap<string, LoadedNamespace>;
  readonly rows: readonly ShippedRow[];
  readonly rowModules: ReadonlyMap<string, LoadedNamespace>;
  readonly coverage: ReadonlySet<string>;
  readonly rules: readonly Pick<RowRule, 'id' | 'specifier'>[];
  readonly destinations: Readonly<Record<string, RowDestination>>;
  readonly suiteGaps: readonly SwitchGateViolation[];
}

/** 讀一個 repo 的全部輸入。 */
export async function switchGateInput(root: string): Promise<SwitchGateInput> {
  const packages = pluginPackages(root);
  const rows = shippedRows(root);
  return {
    root,
    packages,
    loaded: await loadPluginNamespaces(packages),
    rows,
    rowModules: await loadRowNamespaces(root, packages, rows),
    coverage: conformanceCoverage(root),
    rules: ROW_RULES,
    destinations: NON_FUNCTION_ROWS,
    suiteGaps: SUITE_GAPS,
  };
}

function contractMessage(namespace: unknown): string {
  const declared = (namespace as { manifest?: { contract?: unknown } } | null)?.manifest;
  if (declared === undefined) return '沒有 manifest';
  return `manifest 的 contract 是 ${String(declared.contract ?? '（沒寫）')}，要 'v2'`;
}

function missingCoverage(specifier: string): string {
  return (
    '`harness/apps/harness/src/kernel-conformance.integration*.test.ts` 沒有一條對它的 manifest 跑 `checkKernelConformance` ' +
    `並要求全綠（import \`manifest\` from \`${specifier}\`，斷言 failures 是 [] 且 ran 是 true）`
  );
}

async function packageViolations(input: SwitchGateInput): Promise<SwitchGateViolation[]> {
  const violations: SwitchGateViolation[] = [];
  for (const pkg of input.packages) {
    const push = (cell: SwitchGateCell, messages: readonly string[]) => {
      for (const message of messages) {
        violations.push({ subject: `plugin:${pkg.name}`, cell, message });
      }
    };
    const result = input.loaded.get(pkg.dir);
    if (result === undefined || result.kind === 'failed') {
      push('entry', [
        `入口載不進來（${result?.kind === 'failed' ? result.reason : '沒有載入結果'}）`,
      ]);
      continue;
    }
    const v2 = isV2Module(result.namespace);
    const migrated = !v2 && isFunctionPluginModule(result.namespace);
    if (!v2) push('contract', [contractMessage(result.namespace)]);
    if (!v2 && !migrated) continue;
    push('scripts', scriptViolations(pkg));
    push('lint', await lintViolations(input.root, pkg));
    if (migrated) push('conformance', conformanceViolations(input.root, pkg));
    else if (!input.coverage.has(pkg.name)) push('conformance', [missingCoverage(pkg.name)]);
  }
  return violations;
}

function rowViolations(input: SwitchGateInput): SwitchGateViolation[] {
  const violations: SwitchGateViolation[] = [];
  for (const row of input.rows) {
    const push = (cell: SwitchGateCell, message: string) =>
      violations.push({ subject: `row:${row.id}`, cell, message: `${row.specifier}：${message}` });
    if (COMPAT_LEAF.test(row.id) || COMPAT_LEAF.test(row.specifier)) {
      push('compat-leaf', '相容葉只走測試路徑，不進出貨清單（K14）');
      continue;
    }
    if (!input.rules.some((rule) => rule.id === row.id && rule.specifier === row.specifier)) {
      push('row-rules', '不受 `ROW_RULES`（plugin-row-rules.ts）管');
    }
    if (!PLUGIN_SPECIFIER.test(row.specifier)) {
      const destination = input.destinations[row.id];
      if (destination === undefined) push('row-form', '不是函式插件，也沒有定去處（#3382）');
      else if (destination === 'plugin') push('row-form', '要變成 `v2` 插件，還沒做');
      else if (destination === 'removed') push('row-form', '要從清單拿掉，還沒做');
      continue;
    }
    const result = input.rowModules.get(row.id);
    if (result === undefined || result.kind === 'failed') {
      push(
        'entry',
        `模組載不進來（${result?.kind === 'failed' ? result.reason : '沒有載入結果'}）`,
      );
    } else if (!isV2Module(result.namespace)) {
      push('contract', contractMessage(result.namespace));
    } else if (!input.coverage.has(row.specifier)) {
      push('conformance', missingCoverage(row.specifier));
    }
  }
  return violations;
}

/**
 * 跑整張判斷表。
 *
 * @returns 違規；空陣列代表可以切換。
 */
export async function collectSwitchGateViolations(
  input: SwitchGateInput,
): Promise<SwitchGateViolation[]> {
  return [...(await packageViolations(input)), ...rowViolations(input), ...input.suiteGaps];
}

/** 一條違規的鍵：哪一顆或哪一列、哪一格。同一格多條訊息是同一個鍵。 */
export function violationKey(violation: SwitchGateViolation): string {
  return `${violation.subject} [${violation.cell}]`;
}

/**
 * 擋合併的違規。還沒切換（`single`）時，清單上已知的那幾格放行、多出來的擋；切換了就一條都不放行。
 *
 * @param violations - {@link collectSwitchGateViolations} 的結果。
 * @param processModel - {@link shippedProcessModel}。
 * @param pending - 還沒切換時已知的違規鍵。
 */
export function switchBlockers(
  violations: readonly SwitchGateViolation[],
  processModel: string,
  pending: readonly string[],
): SwitchGateViolation[] {
  if (processModel !== 'single') return [...violations];
  return violations.filter((violation) => !pending.includes(violationKey(violation)));
}

/** 一行一條，指名是誰與哪一格。 */
export function formatSwitchGateViolation(violation: SwitchGateViolation): string {
  return `${violationKey(violation)}：${violation.message}`;
}
