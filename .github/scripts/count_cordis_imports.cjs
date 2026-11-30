// 數 @nexus/cordis* 的 import（#3025）。用法：node .github/scripts/count_cordis_imports.cjs <typescript 套件目錄>，印 JSON。
// 用 TypeScript 的語法樹數，所以多行 import 照算；kind：value（有值的具名或預設或命名空間）、type（import type）、
// inline-type-only（具名全是 type 修飾）、side-effect、dynamic、reexport-*、import-type-expr、declare-module。只讀本機。
const ts = require(process.argv[2]);
const fs = require('fs');
const cp = require('child_process');
const files = cp
  .execSync('git ls-files', { encoding: 'utf8' })
  .split('\n')
  .filter((f) => /\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(f));
const re = /^@nexus\/cordis(-|\/|$)/;
const out = [];
for (const f of files) {
  const text = fs.readFileSync(f, 'utf8');
  if (!text.includes('@nexus/cordis')) continue;
  const sf = ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true);
  const lc = (n) => {
    const s = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1,
      e = sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1;
    return [s, e];
  };
  const visit = (n) => {
    if (ts.isImportDeclaration(n) && re.test(n.moduleSpecifier.text)) {
      const c = n.importClause;
      let kind;
      if (!c) kind = 'side-effect';
      else if (c.isTypeOnly) kind = 'type';
      else {
        const els =
          c.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements : [];
        const hasValue =
          c.name ||
          (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) ||
          els.some((e) => !e.isTypeOnly);
        kind = hasValue ? 'value' : 'inline-type-only';
      }
      out.push({ f, spec: n.moduleSpecifier.text, kind, lines: lc(n) });
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && re.test(n.moduleSpecifier.text)) {
      out.push({
        f,
        spec: n.moduleSpecifier.text,
        kind: n.isTypeOnly ? 'reexport-type' : 'reexport-value',
        lines: lc(n),
      });
    } else if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0]) &&
      re.test(n.arguments[0].text)
    ) {
      out.push({ f, spec: n.arguments[0].text, kind: 'dynamic', lines: lc(n) });
    } else if (
      ts.isImportTypeNode(n) &&
      ts.isLiteralTypeNode(n.argument) &&
      re.test(n.argument.literal.text)
    ) {
      out.push({ f, spec: n.argument.literal.text, kind: 'import-type-expr', lines: lc(n) });
    } else if (ts.isModuleDeclaration(n) && ts.isStringLiteral(n.name) && re.test(n.name.text)) {
      out.push({ f, spec: n.name.text, kind: 'declare-module', lines: lc(n) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}
console.log(JSON.stringify(out, null, 1));
