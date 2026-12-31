/**
 * npm 版本範圍化成三段數字的區間：整個 repo 只有這裡把範圍的字串變成比對用的資料，組合行程的內核收區間、只比大小。
 *
 * @module
 */

import semver from 'semver';

/** `主.次.修`。 */
export type VersionTriple = readonly [major: number, minor: number, patch: number];

/** 一段版本：大於等於 `lo`、小於 `hi`；`hi` 是 `null` 就沒有上限。 */
export type VersionInterval = readonly [lo: VersionTriple, hi: VersionTriple | null];

function compare(a: VersionTriple, b: VersionTriple): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/**
 * 一條比較式收的那一段。只對三段數字的版本成立：帶預發的 `1.2.3-x` 排在 `1.2.3` 之前、`1.2.2` 之後，
 * 所以大於它就是大於等於 `1.2.3`，小於它就是小於 `1.2.3`，等於它的一個都沒有（上下限相同的空段，{@link intersect} 會丟掉）。
 */
function intervalOf({ operator, semver: bound }: semver.Comparator): VersionInterval {
  // `*` 的比較式沒有版本，`semver` 是一個 Symbol，沒有 `major`。
  if (bound.major === undefined) return [[0, 0, 0], null];
  const at: VersionTriple = [bound.major, bound.minor, bound.patch];
  const after: VersionTriple =
    bound.prerelease.length > 0 ? at : [bound.major, bound.minor, bound.patch + 1];
  switch (operator) {
    case '>=':
      return [at, null];
    case '>':
      return [after, null];
    case '<':
      return [[0, 0, 0], at];
    case '<=':
      return [[0, 0, 0], after];
    default:
      return [at, after];
  }
}

/** 兩段都收的那一段；沒有就是 `undefined`。 */
function intersect(a: VersionInterval, b: VersionInterval): VersionInterval | undefined {
  const lo = compare(a[0], b[0]) >= 0 ? a[0] : b[0];
  const hi = a[1] === null || (b[1] !== null && compare(b[1], a[1]) < 0) ? b[1] : a[1];
  return hi !== null && compare(hi, lo) <= 0 ? undefined : [lo, hi];
}

/**
 * npm 的範圍（`^1.0.0`、`1.x`、`1.2 - 2.0`、`||`……）化成區間，`||` 的每一邊各一段，照原本的順序。
 *
 * 對三段數字的版本，落在任何一段裡跟 `semver.satisfies` 說符合是同一件事。
 *
 * @returns 區間清單；空的是「什麼版本都不收」（例如 `<0.0.0`）。讀不懂回 `undefined`。
 */
export function versionIntervals(range: string): readonly VersionInterval[] | undefined {
  let parsed: semver.Range;
  try {
    parsed = new semver.Range(range);
  } catch {
    return undefined;
  }
  return parsed.set.flatMap((comparators) => {
    let kept: VersionInterval | undefined = [[0, 0, 0], null];
    for (const comparator of comparators) {
      kept = kept && intersect(kept, intervalOf(comparator));
    }
    return kept === undefined ? [] : [kept];
  });
}

/** 是不是三段數字的版本：`v` 開頭、前後空白、預發與 build 都不是，數字大到 semver 不收的也不是。 */
export function isPlainVersion(value: string): boolean {
  return /^\d+\.\d+\.\d+$/u.test(value) && semver.valid(value) === value;
}
