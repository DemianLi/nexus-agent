// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

/**
 * `text-stat` 只給主數字（`docs/development/web-ui.md` §5「字型」）。新的主數字元件把檔名加進 {@link STAT_FILES}。
 */
const STAT_FILES: readonly string[] = ['features/cost/context-meter.tsx'];

const SRC = fileURLToPath(new URL('..', import.meta.url));

/** class 名（含 variant、`!`、`/行高`），或在 CSS 裡直接取 `--text-stat`。 */
const USES = /(?<![\w-])text-stat(?![\w-])|var\(\s*--text-stat(?![\w])/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(?:tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}

/** 註解裡提到不算用。 */
const uses = (source: string) =>
  USES.test(source.replace(/\/\*[\s\S]*?\*\/|(?<![:\w])\/\/.*$/gm, ''));

const users = files(SRC)
  .filter((file) => uses(readFileSync(file, 'utf8')))
  .map((file) => relative(SRC, file).split(sep).join('/'));

describe('text-stat 只給主數字', () => {
  test('用到它的檔正好是名單上那些', () => {
    expect(users.sort()).toEqual([...STAT_FILES].sort());
  });

  test('判得出各種寫法；註解與更長的名字不算', () => {
    for (const source of [
      `'text-stat'`,
      `"md:text-stat"`,
      '`a !text-stat b`',
      `'text-stat/7'`,
      'font-size: var(--text-stat);',
      'line-height: var(--text-stat--line-height);',
    ]) {
      expect(uses(source), source).toBe(true);
    }
    for (const source of [
      `'text-status-done'`,
      `'text-stats'`,
      `// text-stat`,
      `/* text-stat */`,
    ]) {
      expect(uses(source), source).toBe(false);
    }
  });
});
