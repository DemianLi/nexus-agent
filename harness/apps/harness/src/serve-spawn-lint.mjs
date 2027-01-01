/**
 * lint 規則：直接用 `child_process` 起 serve 就紅，要經看守程式（`spawn-serve.ts` 的 `spawnServe`，或自己起
 * `serve-leash.mjs`）。直接起的 serve，呼叫端被 `SIGKILL` 時沒人收（[#4427](https://github.com/DemianLi/nexus-agent/issues/4427)）。
 *
 * **判法**：`child_process` 匯入的起行程函式，指令與引數裡的識別字沿同一個檔的變數值往回找，找到 serve 的入口而且
 * 沒找到 `serve-leash.mjs`。起行程函式認得：具名匯入（含改名）、namespace 或預設匯入與 `await import()` 的方法
 * （`cp.spawn`、`cp['spawn']`）、解構（`const { spawn } = cp`）、改存別的變數（`const run = spawn`、`const c = cp`）、
 * `promisify(…)` 與 `util.promisify(…)`（存起來或當場呼叫）。
 *
 * **看不到的**（都不紅）：
 *
 * - 起行程函式：`require('child_process')`；`await import(…)` 直接解構（`const { spawn } = await import(…)`）或
 *   `.then()`；經參數傳進來或自己包一層的 helper；放進物件或陣列再取出；`call`、`apply`、`bind`；`cp[name]` 這種
 *   名字是變數的；別名的 `promisify`；別的套件（`execa`、`cross-spawn`）與 `new Worker`。
 * - 取得函式的其他寫法：包一層型別或運算式再呼叫或存起來（`(spawn as any)(…)`、`spawn!(…)`、`const run = spawn as …`、
 *   `(0, spawn)(…)`、三元或 `??` 選出來的）；解構帶預設值、字串鍵或事後指派（`const { spawn = x } = cp`、
 *   `const { 'spawn': run } = cp`、`({ spawn } = cp)`）；`import { default as cp }`、`cp.default.spawn`、
 *   `process.getBuiltinModule`。
 * - 入口：別的檔匯入的常數；函式的參數或回傳值；環境變數、讀檔得來的；事後寫進元素或屬性（`a[0] = …`、`o.entry = …`）；
 *   迴圈或解構出來的變數；檔名本身是拼出來的（`'ser' + 've.js'`、`` `lib/${name}.js` ``、`join(dir, name)`）。
 *   命令字串裡用反引號包住的入口。
 * - 寫在字串裡的子行程腳本（`-e` 的程式碼裡再起 serve）。
 */

/**
 * serve 的入口：原始碼、建置產物、`bin` 名，與包著它的測試用入口。前面只能是開頭、路徑分隔、空白或引號；後面只能是
 * 結尾、空白、引號或 shell 的分隔符號（整行命令裡的 `node "lib/serve.js"; true`）。
 */
const SERVE_ENTRY =
  /(?:^|[\s/"'])(?:serve\.(?:ts|js)|serve-in-process\.(?:ts|js)|serve-from-source\.ts|serve-composition\.fixture\.ts|nexus-serve)(?=$|[\s"';&|)<>])/u;
const LEASH = /(?:^|\/)serve-leash\.mjs$/u;
const SPAWNERS = new Set([
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'fork',
  'spawn',
  'spawnSync',
]);
const CHILD_PROCESS = new Set(['node:child_process', 'child_process']);

/**
 * 直接起 serve 是對的那幾支，逐一列名。
 *
 * - `docker-check.ts`：出貨的程式，在 `docker run --rm --init` 的容器裡跑，容器結束就全收。
 */
export const ALLOWED_FILES = ['harness/apps/harness/src/docker-check.ts'];

function variableOf(scope, name) {
  for (let current = scope; current !== null; current = current.upper) {
    const variable = current.set.get(name);
    if (variable !== undefined) return variable;
  }
  return undefined;
}

/** `a.b` 與 `a['b']` 的 `b`；名字是算出來的回 `undefined`。 */
function memberName({ computed, property }) {
  return computed ? property.value : property.name;
}

/** 這個識別字被給過的值（宣告的初值也算一次寫入）。 */
function writesOf(variable) {
  return (variable?.references ?? []).flatMap(({ writeExpr }) => writeExpr ?? []);
}

/** 這個運算式是不是 `child_process` 模組本身。`seen` 擋掉 `a = a` 這種繞回自己的寫法。 */
function isModule(node, sourceCode, seen) {
  if (node.type === 'AwaitExpression') {
    const { argument } = node;
    return argument.type === 'ImportExpression' && CHILD_PROCESS.has(argument.source.value);
  }
  if (node.type !== 'Identifier' || seen.has(node)) return false;
  seen.add(node);
  const variable = variableOf(sourceCode.getScope(node), node.name);
  const imported = variable?.defs.some(
    (def) =>
      def.type === 'ImportBinding' &&
      def.node.type !== 'ImportSpecifier' &&
      CHILD_PROCESS.has(def.parent.source.value),
  );
  return imported === true || writesOf(variable).some((value) => isModule(value, sourceCode, seen));
}

/** 這個運算式是不是 `child_process` 的起行程函式。 */
function isSpawner(node, sourceCode, seen = new Set()) {
  if (node.type === 'MemberExpression') {
    return SPAWNERS.has(memberName(node)) && isModule(node.object, sourceCode, new Set());
  }
  if (node.type === 'CallExpression') {
    const { callee } = node;
    const name = callee.type === 'MemberExpression' ? memberName(callee) : callee.name;
    return (
      name === 'promisify' &&
      node.arguments.some((argument) => isSpawner(argument, sourceCode, seen))
    );
  }
  if (node.type !== 'Identifier' || seen.has(node)) return false;
  seen.add(node);
  const variable = variableOf(sourceCode.getScope(node), node.name);
  return (variable?.defs ?? []).some((def) => {
    if (def.type === 'ImportBinding') {
      return CHILD_PROCESS.has(def.parent.source.value) && SPAWNERS.has(def.node.imported?.name);
    }
    // `const { spawn } = cp`、`const { spawn: run } = cp`。
    if (def.node.id?.type === 'ObjectPattern') {
      const property = def.name.parent;
      return SPAWNERS.has(property.key?.name) && isModule(def.node.init, sourceCode, new Set());
    }
    return writesOf(variable).some((value) => isSpawner(value, sourceCode, seen));
  });
}

/** 這些運算式用得到的字串：字面量、樣板的固定段，加上識別字在本檔裡被給過的值。 */
function stringsIn(sourceCode, roots) {
  const found = [];
  const seen = new Set();
  const visit = (node) => {
    if (!node || seen.has(node)) return;
    seen.add(node);
    if (node.type === 'Literal') {
      found.push(node.value);
      return;
    }
    if (node.type === 'TemplateElement') {
      found.push(node.value.cooked);
      return;
    }
    if (node.type === 'Identifier') {
      const variable = variableOf(sourceCode.getScope(node), node.name);
      // 宣告時的初值也是一次寫入。
      for (const { identifier, writeExpr } of variable?.references ?? []) {
        visit(writeExpr);
        // `args.push(…)`、`args.unshift(…)` 塞進去的也算。
        const call = identifier.parent?.parent;
        if (
          call?.callee === identifier.parent &&
          ['push', 'unshift'].includes(identifier.parent.property?.name)
        ) {
          call.arguments.forEach(visit);
        }
      }
      return;
    }
    for (const key of sourceCode.visitorKeys[node.type]) {
      // `a.b` 的 `b`、物件的鍵是名字，不是變數。
      if (key === 'property' && !node.computed) continue;
      if (key === 'key' && !node.computed) continue;
      [node[key]].flat().forEach(visit);
    }
  };
  roots.forEach(visit);
  return found;
}

const spawnServeRule = {
  meta: {
    type: 'problem',
    schema: [],
    messages: {
      direct:
        '直接起 serve：呼叫端被 SIGKILL 時它會留下。改用 spawn-serve.ts 的 spawnServe（要送訊號、量測或找子孫用 servePid）。',
    },
  },
  create(context) {
    const filename = context.filename.replaceAll('\\', '/');
    if (ALLOWED_FILES.some((file) => filename.endsWith(`/${file}`))) return {};
    return {
      CallExpression(node) {
        if (!isSpawner(node.callee, context.sourceCode)) return;
        // 只看指令與引數陣列：第三個參數（`env`、`cwd`）裡的字串不是被起的東西。
        const strings = stringsIn(context.sourceCode, node.arguments.slice(0, 2));
        if (strings.some((text) => LEASH.test(text))) return;
        if (strings.some((text) => SERVE_ENTRY.test(text))) {
          context.report({ node, messageId: 'direct' });
        }
      },
    };
  },
};

export const serveSpawnPlugin = { rules: { 'spawn-through-leash': spawnServeRule } };
