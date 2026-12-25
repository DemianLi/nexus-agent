/**
 * lint 規則：直接用 `child_process` 起 serve 就紅，要經看守程式（`spawn-serve.ts` 的 `spawnServe`，或自己起
 * `serve-leash.mjs`）。直接起的 serve，呼叫端被 `SIGKILL` 時沒人收（[#4427](https://github.com/DemianLi/nexus-agent/issues/4427)）。
 *
 * **判法**：`child_process` 匯入的起行程函式（含改名、namespace、`promisify`），指令與引數裡的識別字沿同一個檔的
 * 變數值往回找，找到 serve 的入口而且沒找到 `serve-leash.mjs`。
 *
 * **看不到的**：入口或 `child_process` 的函式經參數傳進來（自己包一層的 helper）、寫在字串裡的子行程腳本、
 * `require('child_process')`。
 */

/** serve 的入口：原始碼、建置產物、`bin` 名，與包著它的測試用入口。前面只能是路徑分隔或空白。 */
const SERVE_ENTRY =
  /(?:^|[\s/])(?:serve\.(?:ts|js)|serve-composition\.fixture\.ts|nexus-serve)(?=$|\s)/u;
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

/** 這個識別字是不是 `child_process` 的起行程函式。 */
function isSpawner(node, scope) {
  if (node.type === 'MemberExpression') {
    const { object, property } = node;
    return (
      object.type === 'Identifier' &&
      SPAWNERS.has(property.name) &&
      variableOf(scope, object.name)?.defs.some(
        (def) => def.type === 'ImportBinding' && CHILD_PROCESS.has(def.parent.source.value),
      ) === true
    );
  }
  if (node.type !== 'Identifier') return false;
  return (variableOf(scope, node.name)?.defs ?? []).some((def) => {
    if (def.type === 'ImportBinding') {
      return CHILD_PROCESS.has(def.parent.source.value) && SPAWNERS.has(def.node.imported?.name);
    }
    const init = def.node.init;
    return (
      init?.type === 'CallExpression' &&
      init.callee.name === 'promisify' &&
      init.arguments.some((argument) => isSpawner(argument, scope))
    );
  });
}

/** 這些運算式用得到的字串：字面量、樣板的固定段，加上識別字在本檔裡被給過的值。 */
function stringsIn(sourceCode, roots) {
  const found = [];
  const seen = new Set();
  const visit = (node) => {
    if (node === null || node === undefined || seen.has(node)) return;
    seen.add(node);
    if (node.type === 'Literal') {
      if (typeof node.value === 'string') found.push(node.value);
      return;
    }
    if (node.type === 'TemplateElement') {
      found.push(node.value.cooked ?? '');
      return;
    }
    if (node.type === 'Identifier') {
      const variable = variableOf(sourceCode.getScope(node), node.name);
      for (const def of variable?.defs ?? []) {
        if (def.type === 'Variable') visit(def.node.init);
      }
      for (const { identifier, writeExpr } of variable?.references ?? []) {
        visit(writeExpr);
        // `args.push(…)`、`args.unshift(…)` 塞進去的也算。
        const call = identifier.parent?.parent;
        if (
          call?.type === 'CallExpression' &&
          call.callee === identifier.parent &&
          ['push', 'unshift'].includes(identifier.parent.property?.name)
        ) {
          call.arguments.forEach(visit);
        }
      }
      return;
    }
    for (const key of sourceCode.visitorKeys[node.type] ?? []) {
      // `a.b` 的 `b`、物件的鍵是名字，不是變數。
      if (key === 'property' && node.type === 'MemberExpression' && !node.computed) continue;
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
        if (!isSpawner(node.callee, context.sourceCode.getScope(node))) return;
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
