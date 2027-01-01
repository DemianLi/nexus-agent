import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { DEFERRED_IN_KERNEL } from './v2-module.js';

/** 葉子交給插件的把手裡，本體有呼叫 `stageAdoption` 的方法名：葉子實際延後做的那一組。 */
function deferredByLeaf(): ReadonlySet<string> {
  const path = fileURLToPath(new URL('./kernel-leaf-host.ts', import.meta.url));
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
  const names = new Set<string>();
  const stages = (node: ts.Node): boolean =>
    (ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'stageAdoption') ||
    (ts.forEachChild(node, (child) => stages(child) || undefined) ?? false);
  const collect = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
      const value = node.initializer;
      // 只收方法本身：`tools: (scope) => ({…})` 那一層的本體是物件字面值。
      if (
        ts.isArrowFunction(value) &&
        !ts.isParenthesizedExpression(value.body) &&
        stages(value.body)
      ) {
        names.add(node.name.text);
      }
    }
    ts.forEachChild(node, collect);
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'handles'
    ) {
      collect(node.initializer);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return names;
}

describe('啟動警告認的延後登記', () => {
  it('跟葉子實際延後的方法是同一組（`events.on` 的把手不經包裝，除外）', () => {
    const leaf = new Set(deferredByLeaf());
    expect(leaf.delete('on')).toBe(true);
    expect([...leaf].sort()).toEqual([...DEFERRED_IN_KERNEL].map(String).sort());
  });
});
