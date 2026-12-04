/**
 * 哪些插件模組**真的被新一致性套件量過而且要求全綠**（切換 gate 的 `conformance` 格，`switch-gate.ts`）。
 *
 * 靜態讀測試檔的 TS AST，不執行。算一次的條件全部成立：`it(...)`（不是 `it.skip`／`it.todo`，外層 `describe.skipIf` 只准
 * `BIN === undefined`）裡有 `const r = await <呼叫 checkKernelConformance>`，同一個 `it` 斷言了 `r` 全綠
 * （`r.failures` 是 `[]` 且 `r.ran` 是 `true`），而且那個 target 的 `manifest` 追得到某個模組 import 進來的 `manifest`。
 * 展開改過的 manifest（`{ ...manifest, consumes: [] }`）是突變，不算。
 *
 * **追不出來就不算**（gate 於是紅）：認得物件字面值、本檔的常數與函式回傳值、`for…of` 走的陣列。
 *
 * @module
 */

import ts from 'typescript';

const SUITE = 'checkKernelConformance';
const SUITE_SPECIFIER = /(^|\/)kernel-conformance(\.js)?$/;
const MAX_DEPTH = 8;

type Declared =
  | { readonly kind: 'value'; readonly node: ts.Expression }
  | { readonly kind: 'function'; readonly node: ts.FunctionLikeDeclaration }
  | { readonly kind: 'each'; readonly node: ts.Expression }
  | { readonly kind: 'opaque' };

interface Imports {
  /** 本檔的名字 → 提供 `manifest` 的模組 specifier。 */
  readonly manifests: ReadonlyMap<string, string>;
  readonly suite: ReadonlySet<string>;
}

function importsOf(source: ts.SourceFile): Imports {
  const manifests = new Map<string, string>();
  const suite = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
      continue;
    if (statement.importClause?.isTypeOnly === true) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    const specifier = statement.moduleSpecifier.text;
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const imported = (element.propertyName ?? element.name).text;
      if (imported === 'manifest') manifests.set(element.name.text, specifier);
      if (imported === SUITE && SUITE_SPECIFIER.test(specifier)) suite.add(element.name.text);
    }
  }
  return { manifests, suite };
}

function unwrap(node: ts.Expression): ts.Expression {
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isAwaitExpression(node)
  ) {
    return unwrap(node.expression);
  }
  return node;
}

function declaredIn(statements: ts.NodeArray<ts.Statement>, name: string): Declared | undefined {
  for (const statement of statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) {
      return { kind: 'function', node: statement };
    }
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name) continue;
      if (declaration.initializer === undefined) return { kind: 'opaque' };
      const value = unwrap(declaration.initializer);
      return ts.isArrowFunction(value) || ts.isFunctionExpression(value)
        ? { kind: 'function', node: value }
        : { kind: 'value', node: value };
    }
  }
  return undefined;
}

/** 照詞法範圍往外找 `name` 的宣告；本檔沒有（import 進來的或全域的）回 `undefined`。 */
function lookup(from: ts.Node, name: string): Declared | undefined {
  for (let node: ts.Node | undefined = from.parent; node !== undefined; node = node.parent) {
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      const found = declaredIn(node.statements, name);
      if (found !== undefined) return found;
    }
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const [declaration] = node.initializer.declarations;
      if (
        declaration !== undefined &&
        ts.isIdentifier(declaration.name) &&
        declaration.name.text === name
      ) {
        return { kind: 'each', node: node.expression };
      }
    }
    if (
      ts.isFunctionLike(node) &&
      node.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name)
    ) {
      return { kind: 'opaque' };
    }
  }
  return undefined;
}

function returned(fn: ts.FunctionLikeDeclaration): ts.Expression | undefined {
  const body = (fn as { body?: ts.ConciseBody }).body;
  if (body === undefined) return undefined;
  if (!ts.isBlock(body)) return unwrap(body);
  const last = body.statements.find(ts.isReturnStatement);
  return last?.expression === undefined ? undefined : unwrap(last.expression);
}

/** 一個運算式可能是哪些物件字面值（陣列取元素）；追不出來回 `undefined`。 */
function literalsOf(input: ts.Expression, depth = 0): ts.ObjectLiteralExpression[] | undefined {
  if (depth > MAX_DEPTH) return undefined;
  const node = unwrap(input);
  if (ts.isObjectLiteralExpression(node)) return [node];
  if (ts.isArrayLiteralExpression(node)) {
    const all = node.elements.map((element) => literalsOf(element, depth + 1));
    return all.every((found) => found !== undefined) ? all.flat() : undefined;
  }
  if (ts.isIdentifier(node)) {
    const found = lookup(node, node.text);
    return found?.kind === 'value' || found?.kind === 'each'
      ? literalsOf(found.node, depth + 1)
      : undefined;
  }
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
    const found = lookup(node, node.expression.text);
    if (found?.kind !== 'function') return undefined;
    const result = returned(found.node);
    return result === undefined ? undefined : literalsOf(result, depth + 1);
  }
  return undefined;
}

function manifestsOfExpression(input: ts.Expression, imports: Imports, depth: number): string[] {
  if (depth > MAX_DEPTH) return [];
  const node = unwrap(input);
  if (ts.isIdentifier(node)) {
    if (lookup(node, node.text) !== undefined) return [];
    const specifier = imports.manifests.get(node.text);
    return specifier === undefined ? [] : [specifier];
  }
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'manifest') {
    return (literalsOf(node.expression) ?? []).flatMap((literal) =>
      manifestsOfLiteral(literal, imports, depth + 1),
    );
  }
  return [];
}

/** 一個 target 字面值量的是哪個模組的 manifest；`manifest` 之後又展開別的東西就不算。 */
function manifestsOfLiteral(
  literal: ts.ObjectLiteralExpression,
  imports: Imports,
  depth = 0,
): string[] {
  let value: ts.Expression | undefined;
  for (const property of literal.properties) {
    if (ts.isSpreadAssignment(property)) value = undefined;
    else if (property.name?.getText() !== 'manifest') continue;
    else if (ts.isShorthandPropertyAssignment(property)) value = property.name;
    else if (ts.isPropertyAssignment(property)) value = property.initializer;
  }
  return value === undefined ? [] : manifestsOfExpression(value, imports, depth);
}

/** 這個呼叫（直接或經本檔的一層函式）交給套件的 target。 */
function suiteTarget(call: ts.CallExpression, imports: Imports): ts.Expression | undefined {
  if (!ts.isIdentifier(call.expression)) return undefined;
  if (imports.suite.has(call.expression.text)) return call.arguments[0];
  const found = lookup(call, call.expression.text);
  if (found?.kind !== 'function') return undefined;
  const inner = returned(found.node);
  return inner !== undefined &&
    ts.isCallExpression(inner) &&
    ts.isIdentifier(inner.expression) &&
    imports.suite.has(inner.expression.text)
    ? inner.arguments[0]
    : undefined;
}

function squeeze(node: ts.Node): string {
  return node
    .getText()
    .replace(/\s+/g, '')
    .replace(/,(?=[\]})])/g, '');
}

function assertsGreen(body: ts.Block, result: string): boolean {
  const lines = new Set(
    body.statements.filter(ts.isExpressionStatement).map((s) => squeeze(s.expression)),
  );
  return (
    lines.has(`expect(${result}).toEqual({ran:true,failures:[]})`) ||
    (lines.has(`expect(${result}.failures).toEqual([])`) &&
      lines.has(`expect(${result}.ran).toBe(true)`))
  );
}

/** 這個 `it` 會不會跑：沒有被 `skip`／`todo` 包住，`skipIf` 只認 `BIN === undefined`。 */
function runs(call: ts.CallExpression): boolean {
  for (let node: ts.Node | undefined = call.parent; node !== undefined; node = node.parent) {
    if (!ts.isCallExpression(node)) continue;
    const callee = node.expression;
    if (ts.isPropertyAccessExpression(callee) && /^(skip|todo)$/.test(callee.name.text)) {
      return false;
    }
    if (
      ts.isCallExpression(callee) &&
      ts.isPropertyAccessExpression(callee.expression) &&
      callee.expression.name.text === 'skipIf' &&
      callee.arguments.map(squeeze).join() !== 'BIN===undefined'
    ) {
      return false;
    }
  }
  return true;
}

function greenIn(body: ts.Block, imports: Imports): string[] {
  const found: string[] = [];
  for (const statement of body.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      const initializer = declaration.initializer;
      if (initializer === undefined || !ts.isAwaitExpression(initializer)) continue;
      const call = initializer.expression;
      if (!ts.isCallExpression(call) || !ts.isIdentifier(declaration.name)) continue;
      const target = suiteTarget(call, imports);
      if (target === undefined || !assertsGreen(body, declaration.name.text)) continue;
      for (const literal of literalsOf(target) ?? []) {
        found.push(...manifestsOfLiteral(literal, imports));
      }
    }
  }
  return found;
}

/**
 * 一個測試檔裡被新套件量過、而且要求全綠的模組。
 *
 * @param sourceText - 測試檔原文。
 * @param fileName - 檔名，只給解析器用。
 * @returns 那些模組的 import specifier，不重複。
 */
export function greenManifestSpecifiers(sourceText: string, fileName = 'file.test.ts'): string[] {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const imports = importsOf(source);
  if (imports.suite.size === 0) return [];
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'it' &&
      runs(node)
    ) {
      const fn = node.arguments[1];
      if (fn !== undefined && ts.isArrowFunction(fn) && ts.isBlock(fn.body)) {
        for (const specifier of greenIn(fn.body, imports)) found.add(specifier);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return [...found].sort();
}
