/**
 * 讀清單時缺服務的列怎麼講（[#4683](https://github.com/DemianLi/nexus-agent/issues/4683)）：對話行程每讀一次把整份交出去，
 * 前台自己重讀看到的跟對話行程講過的不重講。量 `createThreadPluginList` 本身，不經 serve。
 */

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { createCordisRoot } from './cordis-root.js';
import type { CordisRoot } from './cordis-root.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { loadDefaultPlugins } from './plugin-config.js';
import type { LoadedPluginConfig } from './plugin-config.js';
import { RowGaps } from './row-gaps.js';
import type { RowGap } from './row-gaps.js';
import { serviceRowsPatch } from './service-rows.fixture.js';
import type { ServiceRow } from './service-rows.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { createThreadPluginList } from './thread-plugin-list.js';
import type { ThreadPluginListOptions } from './thread-plugin-list.js';

const temps = useTempDirs();
const roots: CordisRoot[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await root.dispose();
});

const A: ServiceRow = { id: 'row-a', provides: ['a.svc'] };
const B: ServiceRow = { id: 'row-b', needs: ['a.svc'] };

async function reader(
  rows: readonly ServiceRow[],
  options: Partial<ThreadPluginListOptions> = {},
  adjust: (loaded: LoadedPluginConfig) => LoadedPluginConfig = (loaded) => loaded,
) {
  const dir = temps.tempDir('nexus-gaps-', { mode: 0o700 });
  const patch = join(dir, 'rows.patch.yml');
  const write = (next: readonly ServiceRow[]) =>
    writeFileSync(patch, serviceRowsPatch(dir, next), { mode: 0o600 });
  write(rows);
  const root = createCordisRoot();
  roots.push(root);
  const load = async () =>
    adjust(
      await loadDefaultPlugins(
        { serve: true, env: { [HARNESS_HOME_ENV]: dir }, patches: [patch], warn: () => {} },
        { tree: root.tree },
      ),
    );
  const lines: string[] = [];
  const reading = createThreadPluginList({
    load,
    startup: await load(),
    trialDropped: [],
    audit: { live: false },
    startupRead: [],
    log: (line) => lines.push(line),
    ...options,
  });
  return {
    reading,
    write,
    told: () => lines.filter((line) => line.includes('沒掛上') && line.includes('row-b')).length,
  };
}

it('對話行程：每讀一次都交出整份，好了就是空的；不開對話的那一次也交', async () => {
  const reports: (readonly RowGap[])[] = [];
  const { reading, write } = await reader([B], { onGaps: (gaps) => reports.push(gaps) });
  await reading.read();
  write([A, B]);
  await reading.read();
  write([{ ...B, id: 'row-g', restricts: true }]);
  await expect(reading.read()).rejects.toThrow('row-g');
  expect(reports).toEqual([
    [{ id: 'row-b', services: ['a.svc'] }],
    [],
    [{ id: 'row-g', services: ['a.svc'] }],
  ]);
}, 60_000);

it('對話行程：內核不收的列交出去時沒有服務名；掛失敗的不交', async () => {
  const reports: (readonly RowGap[])[] = [];
  const drop = { module: 'm', stage: 'apply', message: 'x' } as const;
  const { reading } = await reader([A], { onGaps: (gaps) => reports.push(gaps) }, (loaded) => ({
    ...loaded,
    dropped: [
      { ...drop, id: 'row-a', refused: true },
      { ...drop, id: 'row-b' },
    ],
  }));
  await reading.read();
  expect(reports).toEqual([[{ id: 'row-a', services: [] }]]);
}, 60_000);

it('前台：對話行程講過的，自己重讀看到了不再講；沒講過的照講', async () => {
  const toldGaps = new RowGaps();
  const { reading, write, told } = await reader([A, B], { toldGaps });
  write([B]);
  toldGaps.report('c1', [{ id: 'row-b', services: ['a.svc'] }]);
  await reading.read();
  expect(told()).toBe(0);
  toldGaps.report('c2', []);
  write([A, B]);
  await reading.read();
  write([B]);
  await reading.read();
  expect(told()).toBe(1);
  expect(toldGaps.report('c3', [{ id: 'row-b', services: ['a.svc'] }])).toEqual([]);
}, 60_000);

it('前台、組合模式：只講還沒講過的服務，不把對話裡有的宿主服務說成缺的', async () => {
  const both = { ...B, needs: ['memory', 'a.svc', 'c.svc'] };
  const lines: string[] = [];
  const toldGaps = new RowGaps();
  const { reading, write } = await reader([A, both], {
    toldGaps,
    composition: true,
    log: (line) => lines.push(line),
  });
  const said = () => lines.filter((line) => line.includes('沒掛上') && line.includes('row-b'));
  // 對話行程先講過兩個：前台沒有新的要講。
  write([both]);
  toldGaps.report('c1', [{ id: 'row-b', services: ['a.svc', 'c.svc'] }]);
  await reading.read();
  expect(said()).toEqual([]);
  toldGaps.report('c2', [{ id: 'row-b', services: ['c.svc'] }]);
  write([A, both]);
  await reading.read();
  write([both]);
  await reading.read();
  expect(said()).toHaveLength(1);
  expect(said()[0]).toMatch(/等不到 a\.svc$/u);
}, 60_000);

it('前台：講過的那一列略過，排在後面、沒講過的照講', async () => {
  const lines: string[] = [];
  const toldGaps = new RowGaps();
  const later = { id: 'row-later', needs: ['a.svc'] };
  const { reading, write, told } = await reader([A, B, later], {
    toldGaps,
    log: (line) => lines.push(line),
  });
  write([B, later]);
  toldGaps.report('c1', [{ id: 'row-b', services: ['a.svc'] }]);
  await reading.read();
  expect(told()).toBe(0);
  const said = lines.filter((line) => line.includes('沒掛上'));
  expect(said).toHaveLength(1);
  expect(said[0]).toContain('row-later');
}, 60_000);

it('前台：不是缺服務的掉法照講，原因不變', async () => {
  const lines: string[] = [];
  const { reading, write } = await reader([A, B], {
    toldGaps: new RowGaps(),
    log: (line) => lines.push(line),
  });
  write([A, { ...B, config: '{ typo: 1 }' }]);
  await reading.read();
  expect(lines.filter((line) => line.includes('沒掛上') && line.includes('typo'))).toHaveLength(1);
}, 60_000);

it('不是前台：沒有共用那一份，缺服務的列照講', async () => {
  const { reading, write, told } = await reader([A, B]);
  write([B]);
  await reading.read();
  expect(told()).toBe(1);
}, 60_000);

it('前台：啟動時掉在別的原因的列不算講過缺服務', async () => {
  const toldGaps = new RowGaps();
  const { reading, write, told } = await reader([A, { ...B, config: '{ typo: 1 }' }], { toldGaps });
  write([B]);
  await reading.read();
  expect(told()).toBe(1);
}, 60_000);

it('前台、不是組合模式：對話裡也沒有 memory，照講', async () => {
  const toldGaps = new RowGaps();
  const { reading, write, told } = await reader([A], { toldGaps });
  write([A, { id: 'row-b', needs: ['memory'] }]);
  await reading.read();
  expect(told()).toBe(1);
}, 60_000);

it('前台：啟動警告已經講過的，對話行程再報不重講', async () => {
  const toldGaps = new RowGaps();
  await reader([B], { toldGaps });
  expect(toldGaps.report('c1', [{ id: 'row-b', services: ['a.svc'] }])).toEqual([]);
}, 60_000);
