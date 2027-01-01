import { expect, it } from 'vitest';

import { MAX_GAP_LINES_PER_PROCESS, RowGaps } from './row-gaps.js';

const rows = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: `row-${String(index)}`,
    services: ['x.svc'],
  }));

it('一次少超過上限：這個行程只講到上限，剩下的由下一個行程講完，之後不重講', () => {
  const gaps = new RowGaps();
  const many = rows(MAX_GAP_LINES_PER_PROCESS + 6);
  expect(gaps.report('c1', many)).toEqual(many.slice(0, MAX_GAP_LINES_PER_PROCESS));
  expect(gaps.report('c1', many)).toEqual([]);
  expect(gaps.report('c2', many)).toEqual(many.slice(MAX_GAP_LINES_PER_PROCESS));
  expect(gaps.report('c3', many)).toEqual([]);
});

it('一列有一部分講過、這次超過上限沒講：沒講的那一個下一次還會講', () => {
  const gaps = new RowGaps();
  const full = rows(MAX_GAP_LINES_PER_PROCESS);
  const late = (services: string[]) => [...full, { id: 'row-late', services }];
  gaps.claim('row-late', ['a.svc']);
  expect(gaps.report('c1', late(['a.svc', 'b.svc']))).toEqual(full);
  expect(gaps.claim('row-late', ['a.svc'])).toEqual([]);
  expect(gaps.report('c2', late(['a.svc', 'b.svc']))).toEqual([
    { id: 'row-late', services: ['a.svc', 'b.svc'] },
  ]);
});

it('沒有東西要講的行程不佔那張表：講滿的行程不會因此又講得了', () => {
  const gaps = new RowGaps();
  gaps.report('c0', rows(MAX_GAP_LINES_PER_PROCESS));
  for (let index = 1; index <= 1024; index += 1) gaps.report(`c${String(index)}`, []);
  expect(gaps.report('c0', rows(1))).toEqual([]);
});

it('每個行程講了幾行的表不會一直長', () => {
  const gaps = new RowGaps();
  const fill = () => gaps.report('c0', rows(MAX_GAP_LINES_PER_PROCESS)).length;
  const reset = (boot: string) => gaps.report(boot, []);
  expect(fill()).toBe(MAX_GAP_LINES_PER_PROCESS);
  reset('c0');
  expect(fill()).toBe(0);
  for (let index = 1; index <= 1024; index += 1) {
    reset('c0');
    gaps.report(`c${String(index)}`, rows(1));
  }
  reset('c0');
  expect(fill()).toBe(MAX_GAP_LINES_PER_PROCESS);
});
