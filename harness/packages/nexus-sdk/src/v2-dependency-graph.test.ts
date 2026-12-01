import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const SRC = dirname(fileURLToPath(import.meta.url));
const ENTRY = resolve(SRC, 'v2.ts');

interface Graph {
  readonly files: readonly string[];
  readonly bare: readonly string[];
}

/** 從 `entry` 出發，追所有相對 import（`import type`、`export … from`、動態 `import()` 都算），收齊走到的檔與裸 specifier。 */
function graphOf(entry: string): Graph {
  const files = new Set<string>();
  const bare = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || files.has(file)) continue;
    files.add(file);
    const source = ts.createSourceFile(
      file,
      readFileSync(file, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    const visit = (node: ts.Node): void => {
      let specifier: string | undefined;
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        specifier = node.moduleSpecifier.text;
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments[0] !== undefined &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        specifier = node.arguments[0].text;
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      ) {
        specifier = node.argument.literal.text;
      }
      if (specifier !== undefined) {
        if (specifier.startsWith('.')) {
          const target = resolve(dirname(file), specifier.replace(/\.js$/, '.ts'));
          if (!existsSync(target)) throw new Error(`${file} 的 ${specifier} 解不到 ${target}`);
          queue.push(target);
        } else {
          bare.add(specifier);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { files: [...files].sort(), bare: [...bare].sort() };
}

describe('@nexus/sdk/v2 的依賴圖不含 Cordis（#3028）', () => {
  const graph = graphOf(ENTRY);

  it('掃得到東西：入口與 manifest.ts 在圖裡（掃空了會永遠綠）', () => {
    expect(graph.files).toContain(ENTRY);
    expect(graph.files).toContain(resolve(SRC, 'manifest.ts'));
  });

  it('走到的檔沒有 token.ts、contract.ts、conformance.ts：那幾支是 v1，帶著 Cordis', () => {
    const names = graph.files.map((file) => file.slice(SRC.length + 1));
    expect(names).not.toContain('token.ts');
    expect(names).not.toContain('contract.ts');
    expect(names).not.toContain('conformance.ts');
  });

  it('裸 specifier 只有 semver 與 zod，沒有任何 @nexus/cordis*', () => {
    expect(graph.bare.filter((name) => name.startsWith('@nexus/cordis'))).toEqual([]);
    expect(graph.bare).toEqual(['semver', 'zod']);
  });

  it('套件的 exports 有 ./v2，指到 lib/v2.js（出貨的入口與依賴圖掃的是同一支）', () => {
    const manifest = JSON.parse(readFileSync(resolve(SRC, '../package.json'), 'utf8')) as {
      exports: Record<string, string>;
    };
    expect(manifest.exports['./v2']).toBe('./lib/v2.js');
    expect(manifest.exports['.']).toBe('./lib/index.js');
  });
});
