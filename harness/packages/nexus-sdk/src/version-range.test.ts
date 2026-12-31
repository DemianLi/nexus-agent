import semver from 'semver';
import { describe, expect, it } from 'vitest';

import { isPlainVersion, versionIntervals } from './version-range.js';
import type { VersionInterval } from './version-range.js';

/** 照內核的比法：大於等於 `lo`、小於 `hi`，落在任何一段就算。 */
function within(intervals: readonly VersionInterval[], version: string): boolean {
  const at = version.split('.').map(Number);
  const before = (a: readonly number[], b: readonly number[]): boolean => {
    const index = a.findIndex((part, i) => part !== b[i]);
    return index >= 0 && a[index]! < b[index]!;
  };
  return intervals.some(([lo, hi]) => !before(at, lo) && (hi === null || before(at, hi)));
}

const PARTS = [0, 1, 2, 3] as const;
const VERSIONS = PARTS.flatMap((major) =>
  PARTS.flatMap((minor) => PARTS.map((patch) => [major, minor, patch].join('.'))),
);

const BOUNDS = [
  '0.0.0',
  '0.0.2',
  '0.2.1',
  '1.0.0',
  '1.2.3',
  '2.0.0',
  '0.0.0-0',
  '1.2.3-beta.1',
  '2.0.0-0',
  '1.2.3+build',
  'v1.2.0',
  '*',
  'x',
  '0',
  '1',
  '2',
  '1.x',
  '1.2',
  '0.2.x',
  '1.2.*',
];
const SIMPLE = ['', '=', '^', '~', '>', '>=', '<', '<='].flatMap((operator) =>
  BOUNDS.map((bound) => `${operator}${bound}`),
);
const HYPHEN = BOUNDS.flatMap((low) => BOUNDS.map((high) => `${low} - ${high}`));
const PAIRS = SIMPLE.flatMap((left, index) =>
  SIMPLE.filter((_, other) => (index * 7 + other) % 5 === 0).flatMap((right) => [
    `${left} ${right}`,
    `${left} || ${right}`,
  ]),
);

describe('versionIntervals', () => {
  it.each([
    ['1.x', '1.0.0 到 2.0.0'],
    ['*', '0.0.0 以上'],
    ['', '0.0.0 以上'],
    ['>=1.2.3', '1.2.3 以上'],
    ['>1.2.3', '1.2.4 以上'],
    ['1.2.3', '1.2.3 到 1.2.4'],
    ['^0.2.3', '0.2.3 到 0.3.0'],
    ['^0.0.3', '0.0.3 到 0.0.4'],
    ['~1.2.3', '1.2.3 到 1.3.0'],
    ['^1.0.0 || ^3.0.0', '1.0.0 到 2.0.0、3.0.0 到 4.0.0'],
    ['1.2 - 2.0', '1.2.0 到 2.1.0'],
    ['^1.0.0-beta', '1.0.0 到 2.0.0'],
    ['<2.0.0-0', '0.0.0 到 2.0.0'],
    ['1.0.0-beta', ''],
    ['<0.0.0', ''],
    ['>2.0.0 <1.0.0', ''],
  ])('%j 是 %j', (range, expected) => {
    const shown = versionIntervals(range)?.map(([lo, hi]) =>
      hi === null ? `${lo.join('.')} 以上` : `${lo.join('.')} 到 ${hi.join('.')}`,
    );
    expect(shown?.join('、')).toBe(expected);
  });

  it.each(['not-a-range', '1.2.3.4', '^', '>=1.0.0 foo', 'latest'])('%s：讀不懂', (range) => {
    expect(versionIntervals(range)).toBeUndefined();
  });

  it('跟 semver.satisfies 對拍：每種寫法乘每個三段數字的版本都一樣', () => {
    const differences: string[] = [];
    const answers = { yes: 0, no: 0, empty: 0, unbounded: 0, prerelease: 0 };
    for (const range of [...SIMPLE, ...HYPHEN, ...PAIRS]) {
      const intervals = versionIntervals(range);
      if ((intervals !== undefined) !== (semver.validRange(range) !== null)) {
        differences.push(`${range}：讀不讀得懂`);
      }
      if (intervals === undefined) continue;
      if (intervals.length === 0) answers.empty += 1;
      if (intervals.some(([, hi]) => hi === null)) answers.unbounded += 1;
      if (range.includes('-beta')) answers.prerelease += 1;
      for (const version of VERSIONS) {
        const expected = semver.satisfies(version, range);
        answers[expected ? 'yes' : 'no'] += 1;
        if (within(intervals, version) !== expected) differences.push(`${range} 對 ${version}`);
      }
    }
    expect(differences).toEqual([]);
    for (const [kind, count] of Object.entries(answers)) {
      expect(count, `${kind} 一次都沒量到`).toBeGreaterThan(100);
    }
  });
});

describe('isPlainVersion', () => {
  it.each(['0.0.0', '1.2.3', '10.20.30'])('%s：收', (value) => {
    expect(isPlainVersion(value)).toBe(true);
  });

  it.each([
    '1.0.0-beta',
    '1.0.0+build',
    'v1.0.0',
    ' 1.0.0',
    '1.0.0 ',
    '1.0.0\n',
    '01.0.0',
    '1.0',
    '1.0.0.0',
    '1.x.0',
    '99999999999999999999.0.0',
    '',
  ])('%j：不收', (value) => {
    expect(isPlainVersion(value)).toBe(false);
  });
});
