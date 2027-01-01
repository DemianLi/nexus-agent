/**
 * lint 規則 `serve/spawn-through-leash`（`serve-spawn-lint.mjs`）：直接起 serve 的寫法紅、經看守程式的與列名的例外放行，
 * 而且 repo 的 ESLint 設定裝著它。
 */

import { fileURLToPath } from 'node:url';

import { ESLint, Linter } from 'eslint';
import { describe, expect, it } from 'vitest';

const { serveSpawnPlugin } = (await import(
  new URL('./serve-spawn-lint.mjs', import.meta.url).href
)) as { serveSpawnPlugin: ESLint.Plugin };

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
const RULE = 'serve/spawn-through-leash';

const messages = (code: string, filename = `${REPO}harness/apps/harness/src/x.test.ts`) =>
  new Linter({ cwd: REPO }).verify(
    code,
    [{ files: ['**/*.ts'], plugins: { serve: serveSpawnPlugin }, rules: { [RULE]: 'error' } }],
    { filename },
  );

const SPAWN = "import { spawn } from 'node:child_process';\n";
const EXEC = "import { exec } from 'node:child_process';\n";
const NS = "import * as cp from 'node:child_process';\n";

describe('紅：直接起 serve', () => {
  it.each([
    [
      '入口經常數',
      `${SPAWN}const entry = fileURLToPath(new URL('./serve.ts', import.meta.url));
       spawn(process.execPath, ['--import', 'tsx', entry]);`,
    ],
    ['建置產物', `${SPAWN}spawn(process.execPath, [join(root, 'lib/serve.js'), '--port', '0']);`],
    ['引數陣列是變數', `${SPAWN}const args = ['lib/serve.js', '--live'];\nspawn('node', args);`],
    [
      '展開引數陣列',
      `${SPAWN}const args = ['src/serve.ts'];\nspawn('node', [...args, '--port', '0']);`,
    ],
    ['push 進引數', `${SPAWN}const args = [];\nargs.push('lib/serve.js');\nspawn('node', args);`],
    ['事後指派', `${SPAWN}let entry;\nentry = 'lib/serve.js';\nspawn('node', [entry]);`],
    [
      'bin 名的符號連結',
      `${SPAWN}const link = join(dir, 'nexus-serve');\nspawn(process.execPath, [link]);`,
    ],
    ['當指令跑', `${SPAWN}spawn('nexus-serve', ['--port', '0']);`],
    [
      '包著 serve 的測試用入口',
      `${SPAWN}spawn('node', [join(src, 'serve-composition.fixture.ts')]);`,
    ],
    ['行程內的測試入口', `${SPAWN}spawn('node', ['lib/serve-in-process.js']);`],
    ['行程內的測試入口（原始碼）', `${SPAWN}spawn('node', ['src/serve-in-process.ts']);`],
    ['原始碼目錄的啟動腳本', `${SPAWN}spawn('tsx', ['harness/scripts/serve-from-source.ts']);`],
    ['樣板字串', `${SPAWN}spawn('sh', ['-c', \`exec node \${root}/lib/serve.js --port 0\`]);`],
    ['整行命令', "import { exec } from 'node:child_process';\nexec('node lib/serve.js --port 0');"],
    [
      'spawnSync',
      "import { spawnSync } from 'child_process';\nspawnSync('node', ['lib/serve.js']);",
    ],
    [
      '匯入改名',
      "import { spawn as run } from 'node:child_process';\nrun('node', ['lib/serve.js']);",
    ],
    [
      'namespace 匯入',
      "import * as cp from 'node:child_process';\ncp.spawn('node', ['lib/serve.js']);",
    ],
    [
      'promisify',
      `import { execFile } from 'node:child_process';
       const run = promisify(execFile);
       run('node', ['lib/serve.js']);`,
    ],
    [
      '引數接在自己後面',
      `${SPAWN}let args = [];\nargs = [...args, 'lib/serve.js'];\nspawn('node', args);`,
    ],
    ['索引是變數', `${SPAWN}const entry = 'lib/serve.js';\nspawn('node', [table[entry]]);`],
    ['計算出來的物件鍵', `${SPAWN}const entry = 'lib/serve.js';\nspawn('node', { [entry]: 1 });`],
    [
      '函式裡起、匯入與常數在外層',
      `${SPAWN}const entry = 'lib/serve.js';\nfunction start() {\n  spawn('node', [entry]);\n}`,
    ],
    ['改存別的變數', `${SPAWN}const run = spawn;\nrun('node', ['lib/serve.js']);`],
    ['事後存進別的變數', `${SPAWN}let run;\nrun = spawn;\nrun('node', ['lib/serve.js']);`],
    ['解構', `${NS}const { spawn } = cp;\nspawn('node', ['lib/serve.js']);`],
    ['解構改名', `${NS}const { spawn: run } = cp;\nrun('node', ['lib/serve.js']);`],
    ['字串索引', `${NS}cp['spawn']('node', ['lib/serve.js']);`],
    ['namespace 改存別的變數', `${NS}const other = cp;\nother.spawn('node', ['lib/serve.js']);`],
    ['預設匯入', "import cp from 'child_process';\ncp.spawn('node', ['lib/serve.js']);"],
    [
      '動態匯入',
      "const cp = await import('node:child_process');\ncp.spawn('node', ['lib/serve.js']);",
    ],
    ['動態匯入當場用', "(await import('child_process')).spawn('node', ['lib/serve.js']);"],
    [
      'promisify 當場呼叫',
      "import { execFile } from 'node:child_process';\npromisify(execFile)('node', ['lib/serve.js']);",
    ],
    [
      'util.promisify',
      `import { execFile } from 'node:child_process';
       const run = util.promisify(execFile);
       run('node', ['lib/serve.js']);`,
    ],
    ['命令裡入口在雙引號', `${EXEC}exec('node "lib/serve.js"');`],
    ['命令裡入口在單引號', `${EXEC}exec("node 'serve.js' --port 0");`],
    ['命令裡接分號', `${EXEC}exec('node lib/serve.js; true');`],
    ['命令裡接 &&', `${EXEC}exec('node lib/serve.js&& true');`],
    ['命令裡接管線', `${EXEC}exec('node lib/serve.js| tee log');`],
    ['命令裡接右括號', `${EXEC}exec('(node lib/serve.js)');`],
    ['命令裡接重導', `${EXEC}exec('node lib/serve.js>log');`],
    ['命令裡接輸入重導', `${EXEC}exec('node lib/serve.js<in');`],
  ])('%s', (_name, code) => {
    expect(messages(code)).toEqual([expect.objectContaining({ ruleId: RULE })]);
  });

  it('列名的例外只認那一條路徑：別處同名的檔照紅', () => {
    const code = `${SPAWN}spawn(process.execPath, [join(root, 'lib/serve.js')]);`;
    expect(messages(code, `${REPO}harness/apps/harness/src/measure/docker-check.ts`)).toHaveLength(
      1,
    );
  });
});

describe('放行', () => {
  it.each([
    [
      '經看守程式',
      `${SPAWN}const LEASH = fileURLToPath(new URL('./serve-leash.mjs', import.meta.url));
       spawn(process.execPath, [LEASH, '--import', 'tsx', 'src/serve.ts']);`,
    ],
    [
      'spawnServe',
      "import { spawnServe } from './spawn-serve.js';\nspawnServe(['lib/serve.js'], { cwd, env });",
    ],
    ['起別的入口', `${SPAWN}spawn(process.execPath, ['src/account-cli.ts', 'add']);`],
    [
      '名字只是像',
      `${SPAWN}spawn('node', ['serve.tsx', 'nexus-serve-shutdown-', 'e2e-serve.ts']);`,
    ],
    [
      '屬性名與某個常數同名',
      `${SPAWN}const execPath = 'lib/serve.js';\nspawn(process.execPath, ['x.js']);`,
    ],
    [
      '物件的鍵與某個常數同名',
      `${SPAWN}const entry = 'lib/serve.js';\nspawn('node', { entry: 1 });`,
    ],
    ['字串在第三個參數', `${SPAWN}spawn('node', ['x.js'], { env: { ENTRY: 'lib/serve.js' } });`],
    ['同名的本地函式', "const spawn = (a, b) => b;\nspawn('node', ['lib/serve.js']);"],
    ['別的模組的 spawn', "import { spawn } from './pool.js';\nspawn('node', ['lib/serve.js']);"],
    [
      '別的物件的方法',
      `${SPAWN}import * as pool from './pool.js';\npool.spawn('lib/serve.js');\n/x/.exec('lib/serve.js');`,
    ],
    ['沒有初值的同名變數', "let run;\nrun('node', ['lib/serve.js']);"],
    ['promisify 包的不是起行程函式', "const run = promisify(readFile);\nrun('lib/serve.js');"],
    ['別的函式包著起行程函式', `${SPAWN}const run = memo(spawn);\nrun('node', ['lib/serve.js']);`],
    [
      'child_process 裡不起行程的匯入',
      "import { other } from 'node:child_process';\nother('lib/serve.js');",
    ],
    [
      'child_process 上不起行程的方法',
      "import * as cp from 'node:child_process';\ncp.other('lib/serve.js');",
    ],
    ['本地物件的 spawn', "const pool = { spawn() {} };\npool.spawn('lib/serve.js');"],
    ['沒宣告的物件', "host.spawn('node', ['lib/serve.js']);"],
    [
      '引數陣列上的其他方法',
      `${SPAWN}const args = [];\nargs.includes('lib/serve.js');\nspawn('node', args);`,
    ],
    [
      'push 只是被當值傳出去',
      `${SPAWN}const args = [];\nlog(args.push, 'lib/serve.js');\nspawn('node', args);`,
    ],
    ['解構到的是別的方法', `${NS}const { other } = cp;\nother('lib/serve.js');`],
    ['解構的不是 child_process', "const { spawn } = pool;\nspawn('node', ['lib/serve.js']);"],
    ['字串索引到別的方法', `${NS}cp['other']('lib/serve.js');`],
    ['索引是變數的方法', `${NS}cp[name]('lib/serve.js');`],
    ['動態匯入別的模組', "const cp = await import('./pool.js');\ncp.spawn('lib/serve.js');"],
    ['await 的不是匯入', "const cp = await load('child_process');\ncp.spawn('lib/serve.js');"],
    [
      '具名匯入的東西上的方法',
      "import { spawn } from 'node:child_process';\nspawn.spawn('lib/serve.js');",
    ],
    ['別的模組的預設匯入', "import cp from './pool.js';\ncp.spawn('node', ['lib/serve.js']);"],
    [
      '變數繞回自己',
      "let a;\nlet b;\na = b;\nb = a;\na('lib/serve.js');\nb.spawn('lib/serve.js');",
    ],
    ['util.promisify 包的不是起行程函式', "util.promisify(readFile)('lib/serve.js');"],
    ['命令裡只是檔名開頭像', `${EXEC}exec('node lib/serve.jsx');`],
  ])('%s', (_name, code) => {
    expect(messages(code)).toEqual([]);
  });

  it('列名的例外：docker-check.ts', () => {
    const code = `${SPAWN}spawn(process.execPath, [join(root, 'lib/serve.js')]);`;
    expect(messages(code, `${REPO}harness/apps/harness/src/docker-check.ts`)).toEqual([]);
  });
});

describe('repo 的 ESLint 設定裝著這條規則', () => {
  it.each([
    ['harness/apps/harness', 'src/x.test.ts'],
    ['harness/packages/nexus-core', 'src/x.test.ts'],
    ['web', 'e2e/x.ts'],
    ['web', 'scripts/x.mjs'],
  ])(
    '%s 的 %s',
    async (project, filePath) => {
      const [result] = await new ESLint({ cwd: `${REPO}${project}` }).lintText(
        `${SPAWN}spawn('node', ['lib/serve.js']);\n`,
        { filePath },
      );
      expect(result!.messages.map((message) => message.ruleId)).toContain(RULE);
    },
    60_000,
  );
});
