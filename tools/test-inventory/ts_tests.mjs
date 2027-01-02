// 用 TypeScript 的語法樹列出測試檔裡每一個 `it`／`test` 呼叫的行範圍：`ts_tests.mjs <app 目錄> <檔…>` → JSON `{檔: [{start, end, each}]}`。
// `each`：自己或外層的 describe 帶 `.each`／`.for`，或寫在迴圈、函式裡，所以一個呼叫展開成好幾條。
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const [app, ...files] = process.argv.slice(2);
const ts = createRequire(join(process.cwd(), app, 'package.json'))('typescript');
const out = {};
for (const file of files) {
  const source = ts.createSourceFile(file, readFileSync(join(app, file), 'utf8'), ts.ScriptTarget.Latest, true);
  const line = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
  const found = [];
  // `it.skipIf(x).each(y)('…', fn)` 的最外層呼叫；回最左邊的識別字與途中的屬性名。
  const chain = (node) => {
    const names = [];
    let at = node;
    for (;;) {
      if (ts.isCallExpression(at) || ts.isTaggedTemplateExpression(at)) at = at.expression ?? at.tag;
      else if (ts.isPropertyAccessExpression(at)) {
        names.push(at.name.text);
        at = at.expression;
      } else return { root: ts.isIdentifier(at) ? at.text : '', names };
    }
  };
  const visit = (node, each) => {
    let inner = each;
    if (ts.isCallExpression(node) && !(ts.isCallExpression(node.parent) && node.parent.expression === node) && !ts.isPropertyAccessExpression(node.parent)) {
      const { root, names } = chain(node);
      const many = names.includes('each') || names.includes('for');
      if (root === 'describe') inner = each || many;
      if ((root === 'it' || root === 'test') && node.arguments.length > 0 && !names.includes('extend'))
        found.push({ start: line(node.getStart(source)), end: line(node.end), each: each || many });
    }
    if (ts.isIterationStatement(node, false) || ts.isFunctionDeclaration(node)) inner = true;
    ts.forEachChild(node, (child) => visit(child, inner));
  };
  visit(source, false);
  out[file] = found;
}
process.stdout.write(JSON.stringify(out));
