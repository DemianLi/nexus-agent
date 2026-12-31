// @vitest-environment node
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

/**
 * `text-stat` 只給主數字（`docs/development/web-ui.md` §5「字型」）。新的主數字元件把檔名加進 {@link STAT_FILES}。
 */
const STAT_FILES: readonly string[] = [
  'features/cost/blocks.tsx',
  'features/cost/context-meter.tsx',
  'features/trace/turn-head.tsx',
  'features/usage-stats/stats.tsx',
];

const SRC = fileURLToPath(new URL('..', import.meta.url));

/**
 * class 名（含 variant、`!`、`/行高`），或取用 `--text-stat`／`--text-stat--*` 這些變數（`var()`、Tailwind 的
 * `-(…)` 與 `-[…]` 寫法）。後面接 `:` 的是定義它，不算。
 */
const USES = /(?<![\w-])text-stat(?![\w-])|--text-stat(?:--[\w-]+)?(?![\w-])(?!\s*:)/;

/** 掃哪些檔：ts、tsx、css，測試檔不掃。 */
const scans = (name: string) => /\.(?:tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return scans(name) ? [path] : [];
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

  test('掃 ts、tsx、css，不掃測試檔與其他副檔名', () => {
    const scanned = files(SRC);
    for (const end of ['.ts', '.tsx', '.css']) {
      expect(
        scanned.some((file) => file.endsWith(end)),
        end,
      ).toBe(true);
    }
    expect(scanned.filter((file) => !/\.(?:tsx?|css)$/.test(file))).toEqual([]);
    expect(scanned.filter((file) => /\.test\.tsx?$/.test(file))).toEqual([]);
    for (const name of ['a.ts.snap', 'a.test.ts', 'a.test.tsx']) {
      expect(scans(name), name).toBe(false);
    }
    for (const name of ['latest.ts', 'a.test.tsx.css']) {
      expect(scans(name), name).toBe(true);
    }
  });

  test('判得出各種寫法；註解與更長的名字不算', () => {
    for (const source of [
      `'text-stat'`,
      `"md:text-stat"`,
      '`a !text-stat b`',
      `'text-stat/7'`,
      'font-size: var(--text-stat);',
      'line-height: var(--text-stat--line-height);',
      `'text-(length:--text-stat)'`,
      `'text-(--text-stat)'`,
      `'text-[length:--text-stat]'`,
      `'leading-(--text-stat--line-height)'`,
      `['https://example.com', 'text-stat']`,
      `['a//b', 'text-stat']`,
    ]) {
      expect(uses(source), source).toBe(true);
    }
    for (const source of [
      `'text-status-done'`,
      `'text-stats'`,
      `// text-stat`,
      `/* text-stat */`,
      '/*\n * text-stat\n */',
      '/* a */ /* text-stat */',
      '// text-stat\nconst a = 1;',
      `'xtext-stat'`,
      `'text-stat-x'`,
      '--text-stat : 20px;',
      '--text-stat: 20px;',
      '--text-stat--line-height: 28px;',
    ]) {
      expect(uses(source), source).toBe(false);
    }
  });
});
