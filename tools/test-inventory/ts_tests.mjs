// 用 TypeScript 的語法樹列出測試檔裡每一個 `it`／`test` 呼叫的行範圍：`ts_tests.mjs <app 目錄> <檔…>` → JSON `{檔: [{start, end, title}]}`，`title` 是標題，代入的地方（`${…}`、`%s`）是 NUL；整個算出來的是空字串。
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const [app, ...files] = process.argv.slice(2);
const ts = createRequire(join(process.cwd(), app, 'package.json'))('typescript');
const out = {};
for (const file of files) {
  const source = ts.createSourceFile(
    file,
    readFileSync(join(app, file), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const line = (pos) => source.getLineAndCharacterOfPosition(pos).line + 1;
  const found = [];
  // `it.skipIf(x).each(y)('…', fn)` 的最外層呼叫；回最左邊的識別字與途中的屬性名。
  const chain = (node) => {
    const names = [];
    let at = node;
    for (;;) {
      if (ts.isCallExpression(at) || ts.isTaggedTemplateExpression(at))
        at = at.expression ?? at.tag;
      else if (ts.isPropertyAccessExpression(at)) {
        names.push(at.name.text);
        at = at.expression;
      } else return { root: ts.isIdentifier(at) ? at.text : '', names };
    }
  };
  const titleOf = (node) =>
    (ts.isStringLiteralLike(node)
      ? node.text
      : ts.isTemplateExpression(node)
        ? [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join('\0')
        : ''
    ).replace(/%[sdifjo]/gu, '\0');
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      !(ts.isCallExpression(node.parent) && node.parent.expression === node) &&
      !ts.isPropertyAccessExpression(node.parent)
    ) {
      const { root, names } = chain(node);
      if (
        (root === 'it' || root === 'test') &&
        node.arguments.length > 0 &&
        !names.includes('extend')
      )
        found.push({
          start: line(node.getStart(source)),
          end: line(node.end),
          title: titleOf(node.arguments[0]),
        });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  out[file] = found;
}
process.stdout.write(JSON.stringify(out));
