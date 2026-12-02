/**
 * 遷出的插件 gate 的測試（[#1420](https://github.com/DemianLi/nexus-agent/issues/1420) 驗收 C、D、E）。
 *
 * 照 `package-invariants.test.ts` 的兩半：
 *
 * 1. **對著真的 repo 跑**：掃得到的套件數與遷出的集合**寫死成實數**。掃描根寫壞、入口讀錯、判別式換了——這幾種
 *    缺陷會讓 gate 掃到空集合然後回報零違規，也就是永遠綠。一個永遠綠的 gate 比沒有 gate 更糟。
 * 2. **對著臨時目錄裡的假套件跑**：每一項檢查配一個真的會紅的樣本。檢查沒接上去的話，樣本會綠。
 *
 * 假套件的 `eslint.config.js` 用 SDK lint 的**絕對檔案 URL** import：臨時目錄解析不到 `@nexus/sdk`。
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  callsCheckConformance,
  callsCheckKernelConformance,
  collectMigratedPluginViolations,
  formatMigratedPluginViolation,
  loadPluginNamespaces,
  migratedPackages,
  pluginPackages,
  v2Packages,
} from './migrated-plugin-gate.js';
import type { LoadedNamespace, PluginPackage } from './migrated-plugin-gate.js';
import { repositoryRoot } from './package-invariants.js';

const ROOT = repositoryRoot();

/** 這個 repo 現在有的插件套件數。**寫死**：拿掃描的結果自己比自己驗不出東西。舊插件 18 顆，加上 echo、token-meter、trajectory 與 time-context。批 1（#3409）之後，echo、ask-user、agent-instructions、time-context 與 memory 是新契約（`contract: 'v2'`），不算「遷出」（不再跑舊套件），另列 {@link EXPECTED_V2}。agent-instructions、skills、feedback、ask-user、todo、submit-record、present、system-prompt、goal 與 permission-presets 本來就是一個套件，遷出不改總數；`@nexus/skills`、`@nexus/commands`、`@nexus/feedback`、`@nexus/goal`、`@nexus/agent-loop`、`@nexus/system-prompt`、`@nexus/permission-presets`、`@nexus/approval-channel`、`@nexus/tool-result`、`@nexus/session` 與 `@nexus/fs` 一樣是定義套件、不在 `nexus-plugin-*` 底下。`@nexus/session` 不是插件（目錄是 `harness/packages/nexus-session`，不在 `nexus-plugin-*` 底下），掃描器的定義就是目錄前綴，所以總數不因它而動。 */
const EXPECTED_PLUGIN_PACKAGES = 22;
/** 新契約（`contract: 'v2'`）的套件：不跑舊的 `checkConformance`，改由 `checkKernelConformance` 量。 */
const EXPECTED_V2 = [
  '@nexus/plugin-agent-instructions',
  '@nexus/plugin-ask-user',
  '@nexus/plugin-echo',
  '@nexus/plugin-memory',
  '@nexus/plugin-time-context',
];
const EXPECTED_MIGRATED = [
  '@nexus/plugin-feedback',
  '@nexus/plugin-goal',
  '@nexus/plugin-mcp',
  '@nexus/plugin-permission-presets',
  '@nexus/plugin-plan-mode',
  '@nexus/plugin-present',
  '@nexus/plugin-quickjs',
  '@nexus/plugin-sandbox-policy',
  '@nexus/plugin-skills',
  '@nexus/plugin-submit-record',
  '@nexus/plugin-system-prompt',
  '@nexus/plugin-todo',
  '@nexus/plugin-token-meter',
  '@nexus/plugin-trajectory',
];

describe('對著真的 repo：掃得到、判得對、零違規', () => {
  let packages: PluginPackage[];
  let loaded: Map<string, LoadedNamespace>;

  beforeAll(async () => {
    packages = pluginPackages(ROOT);
    loaded = await loadPluginNamespaces(packages);
  }, 120_000);

  it('掃到的插件套件數是實數；每一顆的入口都載得進來', () => {
    expect(packages).toHaveLength(EXPECTED_PLUGIN_PACKAGES);
    const failed = [...loaded.entries()].filter(([, result]) => result.kind === 'failed');
    expect(failed.map(([dir]) => dir)).toEqual([]);
  });

  it('遷出的集合正好是 feedback、goal、mcp、permission-presets、plan-mode、present、quickjs、sandbox-policy、skills、submit-record、system-prompt、todo、token-meter 與 trajectory；新契約的是 agent-instructions、ask-user、echo、memory 與 time-context，兩邊都不含舊插件', () => {
    expect(migratedPackages(packages, loaded).map((pkg) => pkg.name)).toEqual(EXPECTED_MIGRATED);
    expect(v2Packages(packages, loaded).map((pkg) => pkg.name)).toEqual(EXPECTED_V2);
    const older = packages
      .map((pkg) => pkg.name)
      .filter((name) => !EXPECTED_MIGRATED.includes(name) && !EXPECTED_V2.includes(name));
    expect(older).toHaveLength(
      EXPECTED_PLUGIN_PACKAGES - EXPECTED_MIGRATED.length - EXPECTED_V2.length,
    );
    expect(older).not.toContain('@nexus/plugin-memory');
    expect(older).not.toContain('@nexus/plugin-present');
  });

  it('現在零違規（驗收 C：遷出的十四顆有 `checkConformance` 的測試，新契約的五顆有 `checkKernelConformance` 的測試，兩邊都套用 SDK lint 設定）', async () => {
    const violations = await collectMigratedPluginViolations(ROOT, packages, loaded);
    expect(violations.map(formatMigratedPluginViolation)).toEqual([]);
  });
});

/**
 * plan-mode 還留在相容層的 import（#2551）：照 #2363 的範圍（`@nexus/core`、`@langchain/*`、`langchain`、`deepagents`），只算
 * `import`、`export … from` 與 `import()`，不算 `*.test.*`／`*.spec.*`（SDK lint 的 `PLUGIN_LINT_IGNORES`）。`declare module` 不是 import。
 *
 * 兩份都是封閉清單：掃到的檔多一個或少一個都紅。
 */
const PLAN_MODE_SRC = 'harness/packages/nexus-plugin-plan-mode/src';
/** 封閉的例外：留在相容層的那一格，檔 → 撤除它的卡。今天是空的，多出任何一格就紅。 */
const PLAN_MODE_COMPAT_EXCEPTIONS: Readonly<Record<string, string>> = {};
/** 相容層的配套入口（`plan-mode-invariant` 那一列）。 */
const PLAN_MODE_COMPANIONS: readonly string[] = ['invariant.ts'];

const COMPAT_SPECIFIER =
  /^(?:@nexus\/core(?:\/.*)?|@langchain\/.+|langchain(?:\/.*)?|deepagents(?:\/.*)?)$/u;

/** 一份原始碼裡指到相容層的 import specifier，照出現順序。 */
function compatImportsOf(fileName: string, text: string): string[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      specifier = node.moduleSpecifier;
    else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0
    ) {
      specifier = node.arguments[0];
    }
    if (
      specifier !== undefined &&
      ts.isStringLiteralLike(specifier) &&
      COMPAT_SPECIFIER.test(specifier.text)
    ) {
      found.push(specifier.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** 一個目錄底下（含子目錄，不算測試檔）用到相容層的檔：相對路徑 → specifier。 */
function compatImportersIn(dir: string): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(path);
        continue;
      }
      if (!/\.(?:ts|tsx|mts|cts)$/u.test(entry.name) || /\.(?:test|spec)\./u.test(entry.name))
        continue;
      const imports = compatImportsOf(path, readFileSync(path, 'utf8'));
      if (imports.length > 0) result[relative(dir, path)] = imports;
    }
  };
  walk(dir);
  return result;
}

describe('plan-mode 還留在相容層的 import 是封閉清單（#2551）', () => {
  it('掃到的檔正好是配套入口，多一個或少一個都紅', () => {
    const importers = compatImportersIn(join(ROOT, PLAN_MODE_SRC));
    expect(Object.keys(importers).sort()).toEqual(
      [...Object.keys(PLAN_MODE_COMPAT_EXCEPTIONS), ...PLAN_MODE_COMPANIONS].sort(),
    );
  });

  it('沒有例外；產品入口 index.ts 不在裡面', () => {
    expect(PLAN_MODE_COMPAT_EXCEPTIONS).toEqual({});
    expect(PLAN_MODE_COMPANIONS).toEqual(['invariant.ts']);
    expect(compatImportersIn(join(ROOT, PLAN_MODE_SRC))['index.ts']).toBeUndefined();
  });

  it('掃描器認得四種 import 寫法，不算 `declare module` 與字串', () => {
    const text = [
      "import type { A } from '@nexus/core';",
      "export { B } from '@langchain/core/messages';",
      "const c = await import('langchain');",
      "import { d } from 'deepagents';",
      "declare module '@nexus/core' { interface X { y: 1 } }",
      "const e = '@nexus/core';",
      "import { f } from '@nexus/sdk';",
    ].join('\n');
    expect(compatImportsOf('probe.ts', text)).toEqual([
      '@nexus/core',
      '@langchain/core/messages',
      'langchain',
      'deepagents',
    ]);
  });
});

/** 一顆假套件的各個零件；省略的用合格的預設值。 */
interface FakeOptions {
  readonly entry?: string;
  readonly scripts?: Record<string, string>;
  readonly eslintConfig?: string;
  readonly testSource?: string | null;
}

const SDK_LINT_URL = pathToFileURL(join(ROOT, 'harness/packages/nexus-sdk/src/lint.ts')).href;

const CONFIG_WITH_SDK_LINT = `import { pluginLintConfig } from '${SDK_LINT_URL}';
export default [{ files: ['**/*.ts'] }, ...pluginLintConfig];
`;

const CONFORMANCE_TEST = `import { checkConformance } from '@nexus/sdk';
import { expect, it } from 'vitest';
it('一致性套件', async () => {
  expect(await checkConformance({} as never)).toEqual([]);
});
`;

const temporaryRoots: string[] = [];

afterAll(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** 在一個臨時 repo 根底下造一顆插件套件，回根目錄與那一顆。 */
function fakeRepo(options: FakeOptions = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'nexus-plugin-gate-'));
  temporaryRoots.push(root);
  const dir = join(root, 'harness', 'packages', 'nexus-plugin-fake');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name: '@nexus/plugin-fake',
      type: 'module',
      exports: { '.': './src/index.js' },
      scripts: options.scripts ?? { lint: 'eslint .', test: 'vitest run' },
    }),
  );
  writeFileSync(join(dir, 'src', 'index.js'), options.entry ?? 'export const manifest = {};\n');
  writeFileSync(join(dir, 'eslint.config.js'), options.eslintConfig ?? CONFIG_WITH_SDK_LINT);
  if (options.testSource !== null) {
    writeFileSync(join(dir, 'src', 'index.test.ts'), options.testSource ?? CONFORMANCE_TEST);
  }
  return root;
}

async function gate(root: string) {
  const packages = pluginPackages(root);
  const loaded = await loadPluginNamespaces(packages);
  const violations = await collectMigratedPluginViolations(root, packages, loaded);
  return { packages, loaded, violations };
}

describe('驗收 D：gate 的四種情況', () => {
  it('兩件都有：綠', async () => {
    const { packages, loaded, violations } = await gate(fakeRepo());
    expect(migratedPackages(packages, loaded)).toHaveLength(1);
    expect(violations).toEqual([]);
  });

  it('有 manifest 匯出、缺一致性測試：紅，指名套件與那一項', async () => {
    const { violations } = await gate(
      fakeRepo({ testSource: "import { it } from 'vitest'; it('別的', () => {});\n" }),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ name: '@nexus/plugin-fake', check: 'conformance' });
    expect(formatMigratedPluginViolation(violations[0]!)).toContain('@nexus/plugin-fake');
  });

  it('有 manifest 匯出、沒套 SDK lint 設定：紅，指名套件', async () => {
    const { violations } = await gate(
      fakeRepo({ eslintConfig: "export default [{ files: ['**/*.ts'], rules: {} }];\n" }),
    );
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.every((v) => v.name === '@nexus/plugin-fake' && v.check === 'lint')).toBe(
      true,
    );
    // 四個內建規則逐條報，不是只報一條。
    expect(violations).toHaveLength(4);
  });

  it('沒有 manifest 匯出的舊插件：gate 不管（沒 lint 設定、沒測試也一樣）', async () => {
    const root = fakeRepo({
      entry: "export default { name: 'old', apply() {} };\n",
      eslintConfig: 'export default [];\n',
      testSource: null,
    });
    const { packages, loaded, violations } = await gate(root);
    expect(packages).toHaveLength(1);
    expect(migratedPackages(packages, loaded)).toEqual([]);
    expect(violations).toEqual([]);
  });
});

describe('驗收 G：gate 的每一項檢查各有一個會紅的樣本', () => {
  it('lint：後面又寫一份 `no-restricted-syntax` 把整份蓋掉', async () => {
    const config = `import { pluginLintConfig } from '${SDK_LINT_URL}';
export default [{ files: ['**/*.ts'] }, ...pluginLintConfig, { files: ['**/*.ts'], rules: { 'no-restricted-syntax': 'off' } }];
`;
    const { violations } = await gate(fakeRepo({ eslintConfig: config }));
    expect(violations.map((v) => v.check)).toEqual(['lint']);
    expect(violations[0]!.message).toContain('no-restricted-syntax');
  });

  it('lint：`files` 範圍寫錯，管不到 src', async () => {
    const config = `import { pluginLintConfig } from '${SDK_LINT_URL}';
export default [{ files: ['**/*.ts'] }, ...pluginLintConfig.map((c) => ({ ...c, files: ['lib/**/*.ts'] }))];
`;
    const { violations } = await gate(fakeRepo({ eslintConfig: config }));
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.every((v) => v.check === 'lint')).toBe(true);
  });

  it('lint：找不到設定也算沒生效（臨時目錄往上沒有任何 eslint.config.js，ESLint 拋錯、被接成違規）', async () => {
    const root = fakeRepo();
    rmSync(join(root, 'harness', 'packages', 'nexus-plugin-fake', 'eslint.config.js'));
    const { violations } = await gate(root);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.every((v) => v.check === 'lint')).toBe(true);
  });

  it('scripts：缺 `lint` 或缺 `test` 各紅一條，指名是哪一個', async () => {
    const noLint = await gate(fakeRepo({ scripts: { test: 'vitest run' } }));
    expect(noLint.violations.map((v) => v.check)).toEqual(['scripts']);
    expect(noLint.violations[0]!.message).toContain('scripts.lint');
    const noTest = await gate(fakeRepo({ scripts: { lint: 'eslint .' } }));
    expect(noTest.violations.map((v) => v.check)).toEqual(['scripts']);
    expect(noTest.violations[0]!.message).toContain('scripts.test');
  });

  it('conformance：只在註解或字串裡提到、或 import 了沒呼叫、或呼叫的是別處的同名函式：都紅', async () => {
    const samples = [
      "// checkConformance(...)\nimport { it } from 'vitest'; it('x', () => {});\n",
      "import { it } from 'vitest'; it('checkConformance', () => { void 'checkConformance(x)'; });\n",
      "import { checkConformance } from '@nexus/sdk';\nvoid checkConformance;\n",
      "import { checkConformance } from './mine.js';\nawait checkConformance({});\n",
      "import type { checkConformance } from '@nexus/sdk';\nvoid 0;\n",
    ];
    for (const testSource of samples) {
      const { violations } = await gate(fakeRepo({ testSource }));
      expect(
        violations.map((v) => v.check),
        testSource,
      ).toEqual(['conformance']);
    }
  });

  it('entry：入口載不進來是違規，指名套件，不是跳過', async () => {
    const { violations } = await gate(fakeRepo({ entry: "throw new Error('壞掉的入口');\n" }));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ name: '@nexus/plugin-fake', check: 'entry' });
    expect(violations[0]!.message).toContain('壞掉的入口');
  });

  it('沒有入口宣告就拋，不回退成「不管它」', () => {
    const root = fakeRepo();
    writeFileSync(
      join(root, 'harness', 'packages', 'nexus-plugin-fake', 'package.json'),
      JSON.stringify({ name: '@nexus/plugin-fake' }),
    );
    expect(() => pluginPackages(root)).toThrow(/沒有入口/);
  });
});

describe('新契約的插件：量的是 checkKernelConformance，不是舊套件', () => {
  it('callsCheckKernelConformance：從 kernel-conformance 來的識別字的呼叫才算；註解、字串、沒呼叫的 import、別處的同名函式都不算', () => {
    expect(
      callsCheckKernelConformance(
        "import { checkKernelConformance } from './kernel-conformance.js';\nawait checkKernelConformance({} as never);\n",
      ),
    ).toBe(true);
    expect(
      callsCheckKernelConformance(
        "import { checkKernelConformance as run } from './kernel-conformance.js';\nawait run({} as never);\n",
      ),
    ).toBe(true);
    for (const text of [
      '// checkKernelConformance(x)\nvoid 0;\n',
      "void 'checkKernelConformance(x)';\n",
      "import { checkKernelConformance } from './kernel-conformance.js';\nvoid checkKernelConformance;\n",
      "import { checkKernelConformance } from './mine.js';\nawait checkKernelConformance({});\n",
      "import type { checkKernelConformance } from './kernel-conformance.js';\nvoid 0;\n",
      "import { checkConformance } from '@nexus/sdk';\nawait checkConformance({} as never);\n",
    ]) {
      expect(callsCheckKernelConformance(text), text).toBe(false);
    }
  });

  it('v2 的套件只跑舊套件、沒有 checkKernelConformance 的測試：紅', async () => {
    const root = fakeRepo({
      entry: "export const manifest = { contract: 'v2' };\nexport const apply = () => {};\n",
      testSource: CONFORMANCE_TEST,
    });
    const { packages, loaded, violations } = await gate(root);
    expect(migratedPackages(packages, loaded)).toHaveLength(0);
    expect(v2Packages(packages, loaded)).toHaveLength(1);
    expect(violations.map((v) => [v.name, v.check])).toEqual([
      ['@nexus/plugin-fake', 'conformance'],
    ]);
    expect(violations[0]!.message).toContain('checkKernelConformance');
  });
});

describe('callsCheckConformance：看的是 import 進來的識別字的呼叫', () => {
  it('具名、別名、命名空間三種拿法都算', () => {
    expect(
      callsCheckConformance("import { checkConformance } from '@nexus/sdk'; checkConformance({});"),
    ).toBe(true);
    expect(
      callsCheckConformance("import { checkConformance as run } from '@nexus/sdk'; run({});"),
    ).toBe(true);
    expect(
      callsCheckConformance("import * as sdk from '@nexus/sdk'; sdk.checkConformance({});"),
    ).toBe(true);
    expect(
      callsCheckConformance(
        "import { checkConformance } from '@nexus/sdk/src/conformance.ts'; checkConformance({});",
      ),
    ).toBe(true);
  });

  it('沒有 import、別的套件的同名函式、只有型別 import：不算', () => {
    expect(callsCheckConformance('checkConformance({});')).toBe(false);
    expect(
      callsCheckConformance("import { checkConformance } from 'other'; checkConformance({});"),
    ).toBe(false);
    expect(
      callsCheckConformance("import * as other from 'other'; other.checkConformance({});"),
    ).toBe(false);
  });
});

/** harness/apps/harness/src 底下的非測試原始碼（遞迴）。 */
function harnessSources(): string[] {
  const base = join(ROOT, 'harness/apps/harness/src');
  const found: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(path);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        found.push(path);
      }
    }
  };
  walk(base);
  return found.sort();
}

describe('驗收 E：「遷出的」判別只有一個出處', () => {
  const DEFINITION = 'harness/apps/harness/src/plugin-tree.ts';
  const CALLERS = [
    'harness/apps/harness/src/plugin-config.ts', // `resolveEntryModule`：Include 的 allow-list 從它算
    'harness/apps/harness/src/tool-catalog.ts',
    'harness/apps/harness/src/migrated-plugin-gate.ts', // 這一道 gate
  ];

  /** 一個檔裡：有沒有從 `./plugin-tree.js` import `isFunctionPluginModule`、有沒有呼叫它。 */
  function importsAndCalls(path: string): { imported: boolean; called: boolean } {
    const text = readFileSync(join(ROOT, path), 'utf8');
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    let imported = false;
    let called = false;
    const visit = (node: ts.Node): void => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === './plugin-tree.js'
      ) {
        const bindings = node.importClause?.namedBindings;
        if (
          bindings !== undefined &&
          ts.isNamedImports(bindings) &&
          bindings.elements.some(
            (element) => (element.propertyName ?? element.name).text === 'isFunctionPluginModule',
          )
        ) {
          imported = true;
        }
      }
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'isFunctionPluginModule'
      ) {
        called = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return { imported, called };
  }

  it('定義只有一份，在 plugin-tree.ts', () => {
    const definitions = harnessSources().filter((path) =>
      /export function isFunctionPluginModule\b/.test(readFileSync(path, 'utf8')),
    );
    expect(definitions.map((path) => relative(ROOT, path))).toEqual([DEFINITION]);
  });

  it('gate、Include 的 allow-list（plugin-config）與 tool-catalog 三處都 import 並呼叫同一支', () => {
    for (const path of CALLERS) {
      expect(importsAndCalls(path), path).toEqual({ imported: true, called: true });
    }
  });

  it('harness/apps/harness/src 沒有第二份手寫的「有沒有 manifest」判別', () => {
    const pattern =
      /\bmanifest\b\s*\)?\s*(?:!==|===|!=|==)\s*undefined|['"]manifest['"]\s+in\b|\.\s*hasOwn\w*\([^)]*['"]manifest['"]/;
    const hits = harnessSources()
      .filter((path) => pattern.test(readFileSync(path, 'utf8')))
      .map((path) => relative(ROOT, path));
    expect(hits).toEqual([DEFINITION]);
  });
});
