/**
 * 假套件的 `eslint.config.js` 用 SDK lint 的**絕對檔案 URL** import：臨時目錄解析不到 `@nexus/sdk`。
 */

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { greenManifestSpecifiers } from './conformance-coverage.js';
import {
  NON_FUNCTION_ROWS,
  CONFIG_FORM_VIOLATIONS,
  callsCheckConformance,
  collectSwitchGateViolations,
  conformanceCoverage,
  formatSwitchGateViolation,
  loadPluginNamespaces,
  migratedPackages,
  pluginPackages,
  shippedProcessModel,
  switchBlockers,
  switchGateInput,
  v2Packages,
  violationKey,
} from './switch-gate.js';
import type { LoadedNamespace, SwitchGateInput, SwitchGateViolation } from './switch-gate.js';
import { repositoryRoot } from './repository-root.js';

const ROOT = repositoryRoot();

/** 這個 repo 現在有的插件套件數。**寫死**：拿掃描的結果自己比自己驗不出東西。 */
const EXPECTED_PLUGIN_PACKAGES = 28;
const EXPECTED_V2 = [
  '@nexus/plugin-agent-instructions',
  '@nexus/plugin-ask-user',
  '@nexus/plugin-diagram',
  '@nexus/plugin-echo',
  '@nexus/plugin-feedback',
  '@nexus/plugin-goal',
  '@nexus/plugin-mcp',
  '@nexus/plugin-memory',
  '@nexus/plugin-model-live',
  '@nexus/plugin-model-script',
  '@nexus/plugin-model-usage',
  '@nexus/plugin-observation-policy',
  '@nexus/plugin-permission-presets',
  '@nexus/plugin-plan-mode',
  '@nexus/plugin-present',
  '@nexus/plugin-repeat-reminder',
  '@nexus/plugin-sandbox-policy',
  '@nexus/plugin-skills',
  '@nexus/plugin-submit-record',
  '@nexus/plugin-summarization',
  '@nexus/plugin-system-prompt',
  '@nexus/plugin-telemetry-otel',
  '@nexus/plugin-time-context',
  '@nexus/plugin-todo',
  '@nexus/plugin-token-meter',
  '@nexus/plugin-tool-result-pruner',
  '@nexus/plugin-trajectory',
  '@nexus/plugin-workspace-changes',
];
const EXPECTED_MIGRATED: string[] = [];

const EXPECTED_ROWS = 60;

const PENDING: string[] = [];

let real: SwitchGateInput;
let realViolations: SwitchGateViolation[];

beforeAll(async () => {
  real = await switchGateInput(ROOT);
  realViolations = await collectSwitchGateViolations(real);
}, 180_000);

const keysOf = (violations: readonly SwitchGateViolation[]) =>
  [...new Set(violations.map(violationKey))].sort();

describe('對著真的 repo', () => {
  it('掃到的插件套件數與列數是實數；每一顆、每一列的模組都載得進來', () => {
    expect(real.packages).toHaveLength(EXPECTED_PLUGIN_PACKAGES);
    expect(real.rows).toHaveLength(EXPECTED_ROWS);
    expect(new Set(real.rows.map((row) => row.id)).size).toBe(EXPECTED_ROWS);
    const failed = [...real.loaded.values(), ...real.rowModules.values()].filter(
      (result) => result.kind === 'failed',
    );
    expect(failed).toEqual([]);
  });

  it('沒有遷出的；新契約的是 EXPECTED_V2 那幾顆', () => {
    const { packages, loaded } = real;
    expect(migratedPackages(packages, loaded).map((pkg) => pkg.name)).toEqual(EXPECTED_MIGRATED);
    expect(v2Packages(packages, loaded).map((pkg) => pkg.name)).toEqual(EXPECTED_V2);
  });

  it('不是函式插件的列，去處表跟清單一一對得上', () => {
    const nonFunction = real.rows
      .filter((row) => !row.specifier.startsWith('@nexus/plugin-'))
      .map((row) => row.id);
    expect(Object.keys(NON_FUNCTION_ROWS).sort()).toEqual(nonFunction.sort());
  });

  it('清單上每顆 v2 插件與函式插件的列都被新套件量過且要求全綠', () => {
    const wanted = [
      ...v2Packages(real.packages, real.loaded).map((pkg) => pkg.name),
      ...real.rows
        .filter((row) => row.specifier.startsWith('@nexus/plugin-'))
        .map((row) => row.specifier),
    ];
    const covered = conformanceCoverage(ROOT);
    expect(wanted.filter((specifier) => !covered.has(specifier))).toEqual([]);
  });

  it('違規正好是 PENDING：多一條或少一條都紅', () => {
    expect(keysOf(realViolations)).toEqual([...PENDING].sort());
  });

  it('擋合併的違規是空的；`process-model` 不是 single 時 PENDING 一條都不放行', () => {
    const blockers = switchBlockers(realViolations, shippedProcessModel(ROOT), PENDING);
    expect(blockers.map(formatSwitchGateViolation)).toEqual([]);
    expect(switchBlockers(realViolations, 'per-thread', PENDING)).toEqual(realViolations);
  });

  it.each(['per-thread', 'composition'])(
    '模型供應端兩列（live-model、cli-script 與它們的插件）在 process-model 是 %s 時沒有違規（#3833）',
    (processModel) => {
      const subjects = [
        'row:live-model',
        'row:cli-script',
        'plugin:@nexus/plugin-model-live',
        'plugin:@nexus/plugin-model-script',
      ];
      const blockers = switchBlockers(realViolations, processModel, PENDING);
      expect(blockers.filter((violation) => subjects.includes(violation.subject))).toEqual([]);
    },
  );
});

async function added(change: Partial<SwitchGateInput>): Promise<string[]> {
  const before = new Set(realViolations.map(violationKey));
  const after = await collectSwitchGateViolations({ ...real, ...change });
  return keysOf(after.filter((violation) => !before.has(violationKey(violation))));
}

function withContract(
  modules: ReadonlyMap<string, LoadedNamespace>,
  key: string,
  contract: string,
): Map<string, LoadedNamespace> {
  const found = modules.get(key);
  if (found?.kind !== 'loaded') throw new Error(`沒有載到 ${key}`);
  const namespace = found.namespace as Record<string, unknown> & { manifest: object };
  return new Map(modules).set(key, {
    kind: 'loaded',
    namespace: { ...namespace, manifest: { ...namespace.manifest, contract } },
  });
}

describe('卡的四個突變：各自轉紅並指名', () => {
  it('拿掉一顆插件的一致性測試', async () => {
    const coverage = new Set(real.coverage);
    expect(coverage.delete('@nexus/plugin-todo')).toBe(true);
    expect(await added({ coverage })).toEqual([
      'plugin:@nexus/plugin-todo [conformance]',
      'row:todo [conformance]',
    ]);
  });

  it('把一顆插件的 contract 改回 v1-cordis', async () => {
    const todo = 'harness/packages/nexus-plugin-todo';
    const loaded = withContract(real.loaded, todo, 'v1-cordis');
    const rowModules = withContract(real.rowModules, 'todo', 'v1-cordis');
    const keys = await added({ loaded, rowModules });
    expect(keys).toContain('plugin:@nexus/plugin-todo [contract]');
    expect(keys).toContain('row:todo [contract]');
  });

  it('把一列改成不受 ROW_RULES 管', async () => {
    const rules = real.rules.filter((rule) => rule.id !== 'todo');
    expect(await added({ rules })).toEqual(['row:todo [row-rules]']);
  });

  it('把相容葉放進出貨清單', async () => {
    const rows = [...real.rows, { id: 'compat-leaf', specifier: '@nexus/compat-leaf' }];
    expect(await added({ rows })).toEqual(['row:compat-leaf [compat-leaf]']);
  });

  it('把一個設定列從去處表拿掉（#3415 的突變）', async () => {
    const { 'tool-fs': removed, ...destinations } = real.destinations;
    expect(removed).toBe('base-setting');
    expect(await added({ destinations })).toEqual(['row:tool-fs [row-form]']);
  });

  it('套件放行的表單缺口要算違規（缺口表現在是空的，塞一筆進去看）', async () => {
    expect(CONFIG_FORM_VIOLATIONS).toEqual([]);
    expect(real.knownGaps).toEqual([]);
    vi.resetModules();
    vi.doMock('./kernel-conformance-config-form.js', () => ({
      CONFIG_FORM_GAPS: [
        {
          manifestId: 'todo',
          packageName: '@nexus/plugin-todo',
          kind: 'refine',
          path: ['x'],
          reason: '測試用',
          closingIssue: 1,
        },
      ],
    }));
    try {
      const gate = await import('./switch-gate.js');
      expect(keysOf(gate.CONFIG_FORM_VIOLATIONS)).toEqual([
        'plugin:@nexus/plugin-todo [config-form]',
      ]);
      expect(await added({ knownGaps: gate.CONFIG_FORM_VIOLATIONS })).toEqual([
        'plugin:@nexus/plugin-todo [config-form]',
      ]);
    } finally {
      vi.doUnmock('./kernel-conformance-config-form.js');
      vi.resetModules();
    }
  });
});

describe('哪些模組算「量過且要求全綠」', () => {
  const head =
    "import { manifest as m } from '@nexus/plugin-x';\nimport { checkKernelConformance } from './kernel-conformance.js';\n";
  const green = 'expect(result.failures).toEqual([]);\n  expect(result.ran).toBe(true);';
  const one = (body: string, wrap = "describe.skipIf(BIN === undefined)('s', () => {") =>
    `${head}${wrap}\n  it('x', async () => {\n  ${body}\n  });\n});\n`;

  it('字面值、本檔常數、函式回傳、for…of 陣列、包一層函式：都算', () => {
    const samples = [
      one(`const result = await checkKernelConformance({ row: 'x', manifest: m });\n  ${green}`),
      one(
        `const result = await checkKernelConformance({ manifest: m });\n  expect(result).toEqual({ ran: true, failures: [] });`,
      ),
      `${head}const target = () => ({ manifest: m });\nit('x', async () => {\n  const result = await checkKernelConformance(target());\n  ${green}\n});\n`,
      `${head}const all = [{ manifest: m }] as never;\nfor (const t of all) {\n  it('x', async () => {\n  const result = await checkKernelConformance({ manifest: t.manifest });\n  ${green}\n  });\n}\n`,
      `${head}const check = (b) => checkKernelConformance({ manifest: m, bindings: b });\nit('x', async () => {\n  const result = await check(1);\n  ${green}\n});\n`,
    ];
    for (const text of samples) {
      expect(greenManifestSpecifiers(text), text).toEqual(['@nexus/plugin-x']);
    }
  });

  it('沒有斷言全綠、改過的 manifest、被 skip、別處的同名函式：都不算', () => {
    const call = 'const result = await checkKernelConformance({ manifest: m });';
    const samples = [
      one(call),
      one(`${call}\n  expect(result.failures).toEqual([]);`),
      one(`${call}\n  expect(result.ran).toBe(true);`),
      one(
        `const result = await checkKernelConformance({ manifest: { ...m, consumes: [] } });\n  ${green}`,
      ),
      one(`const result = await checkKernelConformance({ manifest: m, ...other });\n  ${green}`),
      one(`${call}\n  ${green}`, "describe.skip('s', () => {"),
      one(`${call}\n  ${green}`, "describe.skipIf(true)('s', () => {"),
      one(`${call}\n  ${green}`).replace("it('x'", "it.skip('x'"),
      one(`${call}\n  ${green}`).replace("'./kernel-conformance.js'", "'./mine.js'"),
    ];
    for (const text of samples) expect(greenManifestSpecifiers(text), text).toEqual([]);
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
  it('掃到的檔正好是列出的例外，多一個或少一個都紅', () => {
    const importers = compatImportersIn(join(ROOT, PLAN_MODE_SRC));
    expect(Object.keys(importers).sort()).toEqual(Object.keys(PLAN_MODE_COMPAT_EXCEPTIONS).sort());
  });

  it('沒有例外；產品入口 index.ts 不在裡面', () => {
    expect(PLAN_MODE_COMPAT_EXCEPTIONS).toEqual({});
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

const CONFORMANCE_TEST = `import { checkConformance } from '@nexus/sdk/conformance';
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
  const violations = await collectSwitchGateViolations({
    root,
    packages,
    loaded,
    rows: [],
    rowModules: new Map(),
    coverage: new Set(),
    rules: [],
    destinations: {},
    knownGaps: [],
  });
  const rest = violations.filter((violation) => violation.cell !== 'contract');
  return {
    packages,
    loaded,
    violations: rest,
    contract: violations.filter((v) => v.cell === 'contract'),
  };
}

describe('驗收 D：gate 的四種情況', () => {
  it('lint 與舊套件測試都有：只剩 contract 那一格', async () => {
    const { packages, loaded, violations } = await gate(fakeRepo());
    expect(migratedPackages(packages, loaded)).toHaveLength(1);
    expect(violations).toEqual([]);
  });

  it('有 manifest 匯出、缺一致性測試：紅，指名套件與那一項', async () => {
    const { violations } = await gate(
      fakeRepo({ testSource: "import { it } from 'vitest'; it('別的', () => {});\n" }),
    );
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      subject: 'plugin:@nexus/plugin-fake',
      cell: 'conformance',
    });
    expect(formatSwitchGateViolation(violations[0]!)).toContain('@nexus/plugin-fake');
  });

  it('有 manifest 匯出、沒套 SDK lint 設定：紅，指名套件', async () => {
    const { violations } = await gate(
      fakeRepo({ eslintConfig: "export default [{ files: ['**/*.ts'], rules: {} }];\n" }),
    );
    expect(violations.length).toBeGreaterThan(0);
    expect(
      violations.every((v) => v.subject === 'plugin:@nexus/plugin-fake' && v.cell === 'lint'),
    ).toBe(true);
    // 四個內建規則逐條報，不是只報一條。
    expect(violations).toHaveLength(4);
  });

  it('沒有 manifest 匯出的舊插件：只紅 contract 一格（沒 lint 設定、沒測試不另外紅）', async () => {
    const root = fakeRepo({
      entry: "export default { name: 'old', apply() {} };\n",
      eslintConfig: 'export default [];\n',
      testSource: null,
    });
    const { packages, loaded, violations, contract } = await gate(root);
    expect(packages).toHaveLength(1);
    expect(migratedPackages(packages, loaded)).toEqual([]);
    expect(violations).toEqual([]);
    expect(contract.map(violationKey)).toEqual(['plugin:@nexus/plugin-fake [contract]']);
  });
});

describe('驗收 G：gate 的每一項檢查各有一個會紅的樣本', () => {
  it('lint：後面又寫一份 `no-restricted-syntax` 把整份蓋掉', async () => {
    const config = `import { pluginLintConfig } from '${SDK_LINT_URL}';
export default [{ files: ['**/*.ts'] }, ...pluginLintConfig, { files: ['**/*.ts'], rules: { 'no-restricted-syntax': 'off' } }];
`;
    const { violations } = await gate(fakeRepo({ eslintConfig: config }));
    expect(violations.map((v) => v.cell)).toEqual(['lint']);
    expect(violations[0]!.message).toContain('no-restricted-syntax');
  });

  it('lint：`files` 範圍寫錯，管不到 src', async () => {
    const config = `import { pluginLintConfig } from '${SDK_LINT_URL}';
export default [{ files: ['**/*.ts'] }, ...pluginLintConfig.map((c) => ({ ...c, files: ['lib/**/*.ts'] }))];
`;
    const { violations } = await gate(fakeRepo({ eslintConfig: config }));
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.every((v) => v.cell === 'lint')).toBe(true);
  });

  it('lint：找不到設定也算沒生效（臨時目錄往上沒有任何 eslint.config.js，ESLint 拋錯、被接成違規）', async () => {
    const root = fakeRepo();
    rmSync(join(root, 'harness', 'packages', 'nexus-plugin-fake', 'eslint.config.js'));
    const { violations } = await gate(root);
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.every((v) => v.cell === 'lint')).toBe(true);
  });

  it('scripts：缺 `lint` 或缺 `test` 各紅一條，指名是哪一個', async () => {
    const noLint = await gate(fakeRepo({ scripts: { test: 'vitest run' } }));
    expect(noLint.violations.map((v) => v.cell)).toEqual(['scripts']);
    expect(noLint.violations[0]!.message).toContain('scripts.lint');
    const noTest = await gate(fakeRepo({ scripts: { lint: 'eslint .' } }));
    expect(noTest.violations.map((v) => v.cell)).toEqual(['scripts']);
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
        violations.map((v) => v.cell),
        testSource,
      ).toEqual(['conformance']);
    }
  });

  it('entry：入口載不進來是違規，指名套件，不是跳過', async () => {
    const { violations } = await gate(fakeRepo({ entry: "throw new Error('壞掉的入口');\n" }));
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ subject: 'plugin:@nexus/plugin-fake', cell: 'entry' });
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

describe('新契約的插件：量的是新套件的涵蓋，不是舊套件', () => {
  it('v2 的套件只跑舊套件、沒有新套件的全綠測試：紅', async () => {
    const root = fakeRepo({
      entry: "export const manifest = { contract: 'v2' };\nexport const apply = () => {};\n",
      testSource: CONFORMANCE_TEST,
    });
    const { packages, loaded, violations, contract } = await gate(root);
    expect(migratedPackages(packages, loaded)).toHaveLength(0);
    expect(v2Packages(packages, loaded)).toHaveLength(1);
    expect(contract).toEqual([]);
    expect(violations.map(violationKey)).toEqual(['plugin:@nexus/plugin-fake [conformance]']);
    expect(violations[0]!.message).toContain('checkKernelConformance');
  });

  it('gate 認的整合測試檔名，CI 帶內核跑的那一步挑得到', () => {
    const workflow = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    expect(workflow).toMatch(/vitest run [^\n]*\ssrc\/kernel-conformance\.integration\s/);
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
  const DEFINITION = 'harness/apps/harness/src/plugin-host.ts';
  const CALLERS = [
    'harness/apps/harness/src/plugin-config.ts', // `resolveEntryModule`：Include 的 allow-list 從它算
    'harness/apps/harness/src/tool-catalog.ts',
    'harness/apps/harness/src/switch-gate.ts',
  ];

  function importsAndCalls(path: string): { imported: boolean; called: boolean } {
    const text = readFileSync(join(ROOT, path), 'utf8');
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    let imported = false;
    let called = false;
    const visit = (node: ts.Node): void => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.moduleSpecifier.text === './plugin-host.js'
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

  it('定義只有一份，在 plugin-host.ts', () => {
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
