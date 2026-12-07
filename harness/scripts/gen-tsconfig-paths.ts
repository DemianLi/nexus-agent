/**
 * 把「每個 workspace 套件的每個說法對到哪個來源檔」寫進 `tsconfig.base.json` 的標記區塊，並整份產生 `tsconfig.runtime.json`
 * （[#1502](https://github.com/DemianLi/nexus-agent/issues/1502)，照 dsh `scripts/gen-tsconfig-paths.ts`）。
 *
 * **兩份，差在 vendor——偏離 dsh，理由 1（基座表達不出來）。** dsh 只有一份 `tsconfig.base.json`（`:100-108` 把 vendor 也映到 `src`），
 * 嚴格度靠 project references 隔開，而且 base 本身就是 `verbatimModuleSyntax: false`（`:18`）。nexus 的 base 是嚴格的單檔，
 * 沒有 project references，所以分兩份、由這支產生器一起寫、`--check` 一起查。實測兩個理由：
 * `tsconfig.base.json`（tsc 的型別檢查）不含 `harness/vendor/*`：上游原始碼用較寬鬆的 tsconfig 檢查，放進嚴格設定會噴出一批與本專案無關的錯（實測 186 個），
 * 型別維持今天的來源（各 vendor 套件 `prepare` 產的 `lib/types/*.d.ts`）。`tsconfig.runtime.json`（tsx、vitest 用）含全部、
 * 並關掉 `verbatimModuleSyntax`（vendor 原始碼有未標 `type` 的型別 import，esbuild 在該旗標下會留著而載入失敗，例如 cosmokit 的 `Dict`），
 * 載進來的是 `src/`——不然 vendor 要先建置才跑得了開發環境，改了原始碼卻跑到舊的 `lib/`。
 * **撤除條件**：nexus 改用 project references 隔開 vendor 的嚴格度。登記在 `docs/plugin-contract.md` 的偏離表。
 *
 * 套件的 `main`／`exports` 直接指 `lib/`（裝進 `node_modules` 之後 Node 要載的是編好的 JS），所以在原始碼樹裡 tsc、tsx 與 vitest
 * 都要靠這份 `paths` 才解得到 `src/`。`--check` 只報漂移不寫檔，接在 gate：新增套件或 subpath 忘了重新產生，CI 當場紅。
 *
 * `web/tsconfig.json` 也寫一份（標記區塊在它的 `paths` 裡，相對 `web` 的路徑），但只收 {@link WEB_SPECIFIERS}：TS 的 `paths` 不跟 `extends` 的 base 合併，
 * web 自己設了 `paths`（`@/*`、`cn`）就會整個蓋掉 base 那份，tsc／編輯器要靠這一份。web 的 vite 與 vitest 外掛則讀根 `tsconfig.base.json`
 * （#1633：外掛只對 tsconfig `include` 內的檔套 `paths`，讀 web 自己的會讓各套件 `src` 的傳遞 import 解到不存在的 `lib/`）。
 *
 * 產生器本身被動不動就改的是「區塊內」；區塊外手寫的條目與註解原樣保留。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { format, resolveConfig } from 'prettier';

import { ROOT, workspacePackages } from './workspace-packages.js';
import type { Alias } from './workspace-packages.js';

const BEGIN = '// BEGIN generated package aliases — pnpm run gen-tsconfig-paths';
const END = '// END generated package aliases';

/**
 * web 的 tsconfig 只收這幾條（[#3147](https://github.com/DemianLi/nexus-agent/issues/3147)）：web 只能相依 `@nexus/wire`，
 * 其餘 workspace 套件不進它的 `paths`，web 的程式碼 import 了就解不到、編不過。
 * `@nexus/plugin-workspace-changes/types` 是 wire 的原始碼自己 import 的型別（`workspace-changes.ts`），tsc 走進 wire 時要解得到；
 * wire 還 import 的 `@nexus/core/src/*` 走套件的 `exports['./src/*']`，不需要別名；那幾支 core 檔再 import 的 `@nexus/brand`、`@nexus/model`、`@nexus/tools`，與 `@nexus/tools` 再 import 的 `@nexus/sdk`，要有別名才解得到原始碼（沒建置 `lib/`）；`@nexus/model` 的設定 schema 再 import 的 `@nexus/timeout` 與 `@nexus/sdk/v2`（宣告提交時才查的限制）同理。
 */
export const WEB_SPECIFIERS: ReadonlySet<string> = new Set([
  '@nexus/wire',
  '@nexus/plugin-workspace-changes/types',
  '@nexus/brand',
  '@nexus/model',
  '@nexus/tools',
  '@nexus/sdk',
  '@nexus/sdk/v2',
  '@nexus/timeout',
]);

/** 要寫區塊的 tsconfig（路徑相對這個檔所在目錄寫），與它收哪些說法（沒給就全收）。不含 vendor：理由見檔頭。 */
const TARGETS: readonly { readonly file: string; readonly only?: ReadonlySet<string> }[] = [
  { file: 'tsconfig.base.json' },
  { file: 'web/tsconfig.json', only: WEB_SPECIFIERS },
];

/** 整份產生的執行期 tsconfig，含 vendor。 */
const RUNTIME = 'tsconfig.runtime.json';

/** 一條 alias 寫成一行 JSON 成員（路徑相對 `from` 目錄）。 */
function renderAlias(alias: Alias, from: string): string {
  const absolute = join(ROOT, alias.source);
  let path = relative(from, absolute).split('\\').join('/');
  if (!path.startsWith('.')) path = `./${path}`;
  return `${JSON.stringify(alias.specifier)}: [${JSON.stringify(path)}]`;
}

/**
 * 產生 alias 區塊本體（不含標記）。
 *
 * @param from - 要寫入的 tsconfig 所在目錄。
 * @param indent - 每行縮排。
 * @param withVendor - 要不要含 `harness/vendor/*`。
 * @param only - 只收這幾個說法；沒給就全收。
 */
export function renderRegion(
  from: string,
  indent: string,
  withVendor: boolean,
  only?: ReadonlySet<string>,
): string {
  const aliases = workspacePackages()
    .filter((pkg) => withVendor || !pkg.vendor)
    .flatMap((pkg) => pkg.aliases)
    .filter((alias) => only === undefined || only.has(alias.specifier));
  if (only !== undefined) {
    const missing = [...only].filter(
      (specifier) => !aliases.some((a) => a.specifier === specifier),
    );
    if (missing.length > 0) {
      throw new Error(`gen-tsconfig-paths：找不到要收的說法 ${missing.join('、')}`);
    }
  }
  const seen = new Set<string>();
  for (const alias of aliases) {
    if (seen.has(alias.specifier)) {
      throw new Error(`gen-tsconfig-paths：${alias.specifier} 被兩個套件同時宣告`);
    }
    seen.add(alias.specifier);
  }
  return aliases.map((alias) => `${indent}${renderAlias(alias, from)}`).join(',\n');
}

/**
 * 把區塊換成新內容。
 *
 * @throws 標記不見或順序不對。
 */
export function writeRegion(text: string, body: string, indent: string, file: string): string {
  const begin = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (begin < 0 || end < begin) {
    throw new Error(`gen-tsconfig-paths：${file} 缺少產生區塊的標記（${BEGIN}）`);
  }
  return `${text.slice(0, begin)}${BEGIN}\n${body}\n${indent}${END}${text.slice(end + END.length)}`;
}

function indentOf(text: string): string {
  const begin = text.indexOf(BEGIN);
  const lineStart = text.lastIndexOf('\n', begin) + 1;
  return text.slice(lineStart, begin);
}

/** 執行期 tsconfig 的完整內容：繼承 base 的編譯選項，`paths` 換成含 vendor 的全部。 */
export function renderRuntime(): string {
  const indent = '      ';
  return [
    '{',
    '  // 產生的檔，不要手改：pnpm run gen-tsconfig-paths（harness/scripts/gen-tsconfig-paths.ts）。',
    '  // tsx 與 vitest 用它把 @nexus/* 對回 src/；型別檢查用 tsconfig.base.json（不含 vendor，理由見產生器檔頭）。',
    '  "extends": "./tsconfig.base.json",',
    '  "compilerOptions": {',
    // vendor 的原始碼寫 `import { defineProperty, Dict } from 'cosmokit'`（Dict 是型別）：base 的 verbatimModuleSyntax 會讓
    // esbuild 把它原樣留著，tsx 載入時 `cosmokit does not provide an export named 'Dict'`。tsx 與 vitest 不做型別檢查，關掉它。
    '    "verbatimModuleSyntax": false,',
    '    "paths": {',
    renderRegion(ROOT, indent, true),
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
}

/**
 * 過 prettier 排成 repo 的格式。**這些檔也在 `prettier --check` 的範圍裡**（CI 的 static 查它們，不能列進 `.prettierignore`），
 * 所以預期內容是「產生之後再排版」的結果：`--check` 比的也是排版後的，產生器與 prettier 才不會互相拉扯。
 */
async function formatted(file: string, text: string): Promise<string> {
  const path = join(ROOT, file);
  const options = (await resolveConfig(path)) ?? {};
  return format(text, { ...options, filepath: path });
}

/** 預期內容 → 檔案。 */
async function expectedFiles(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  for (const { file, only } of TARGETS) {
    const current = readFileSync(join(ROOT, file), 'utf8');
    const indent = indentOf(current);
    const body = renderRegion(join(ROOT, file, '..'), indent, false, only);
    files.set(file, await formatted(file, writeRegion(current, body, indent, file)));
  }
  files.set(RUNTIME, await formatted(RUNTIME, renderRuntime()));
  return files;
}

if (process.argv[1] !== undefined && import.meta.filename === resolve(process.argv[1])) {
  const check = process.argv.includes('--check');
  let stale = false;
  for (const [target, next] of await expectedFiles()) {
    const file = join(ROOT, target);
    const current = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    if (next === current) continue;
    if (check) {
      console.error(
        `gen-tsconfig-paths：${target} 的套件別名過期了，跑 \`pnpm run gen-tsconfig-paths\`。`,
      );
      stale = true;
    } else {
      writeFileSync(file, next);
      console.log(`gen-tsconfig-paths：已改寫 ${target}`);
    }
  }
  if (stale) process.exitCode = 1;
  else if (check) console.log('gen-tsconfig-paths：套件別名是最新的。');
}
