/**
 * 題號就是 τ² v2.0.0 自帶的 `train`／`test` 切分。
 */
import type { DomainDescription } from './protocol.js';

const ids = (text: string): readonly string[] => text.split(' ');

export const TUNE_TASKS = ids(
  '0 1 3 4 5 7 9 10 11 12 14 15 17 20 21 23 27 28 33 34 36 38 39 40 41 42 43 46 47 49',
);

export const HOLDOUT_TASKS = ids('2 6 8 13 16 18 19 22 24 25 26 29 30 31 32 35 37 44 45 48');

export function selectTasks(spec: string): readonly string[] {
  if (spec === 'tune') return TUNE_TASKS;
  if (spec === 'holdout') return HOLDOUT_TASKS;
  const wanted = spec.split(',').map((id) => id.trim());
  const known = new Set([...TUNE_TASKS, ...HOLDOUT_TASKS]);
  const unknown = wanted.filter((id) => !known.has(id));
  if (unknown.length > 0) throw new Error(`認不得的題號：${unknown.join('、')}`);
  return wanted;
}

export function assertSplitsMatch(splits: DomainDescription['splits']): void {
  const same = (mine: readonly string[], theirs: readonly string[]): boolean =>
    [...mine].sort().join() === [...theirs].sort().join();
  if (!same(TUNE_TASKS, splits.train) || !same(HOLDOUT_TASKS, splits.test)) {
    throw new Error('τ² 的 train／test 切分跟 splits.ts 寫死的不同：確認 τ² 的版本');
  }
}
