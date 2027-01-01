/**
 * 寫入口不讓必要依賴繞成一圈（[#4781](https://github.com/DemianLi/nexus-agent/issues/4781)）：組合模式只斷得開選配依賴，
 * 圈上全是必要依賴的話那幾列永遠在等，之後的對話開不起來。量具見 `service-rows.fixture.ts`。
 */

import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import { changePlugin, PluginChangeRejected } from './plugin-change.js';
import type { PluginChange, PluginChangeOptions } from './plugin-change.js';
import { appendRaw, journalPathOf, seedHomePatch } from './plugin-journal.fixture.js';
import { readJournal } from './plugin-journal.js';
import { serviceRowsPatch } from './service-rows.fixture.js';
import type { ServiceRow } from './service-rows.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();

/** 一個 home，紀錄裡插好 `rows`；`patch` 是 `--patch` 檔的內容。 */
function home(rows: readonly ServiceRow[], patch = '[]\n') {
  const dir = temps.tempDir('nexus-cycle-', { mode: 0o700 });
  seedHomePatch(dir, serviceRowsPatch(dir, rows));
  const file = join(dir, 'extra.patch.yml');
  writeFileSync(file, patch, { mode: 0o600 });
  chmodSync(file, 0o600);
  const options = { env: { [HARNESS_HOME_ENV]: dir }, patches: [file] };
  return { dir, options };
}

const opsOf = (dir: string): string[] =>
  (readJournal(journalPathOf(dir))?.records ?? []).map((record) => record.op);

const enable = (id: string): PluginChange => ({ op: 'enable', id });
const disable = (id: string): PluginChange => ({ op: 'disable', id });

async function rejection(change: PluginChange, options: PluginChangeOptions): Promise<string> {
  const error = await changePlugin(change, options).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof PluginChangeRejected)) throw new Error(`預期被拒，卻是：${String(error)}`);
  return error.message;
}

const accepted = async (change: PluginChange, options: PluginChangeOptions): Promise<void> => {
  expect((await changePlugin(change, options)).outcome, `${change.op} ${change.id}`).toBe(
    'recorded',
  );
};

/** 每一列要下一列的服務，最後一列要第一列的。 */
const ring = (ids: readonly string[], extra: Partial<ServiceRow> = {}): ServiceRow[] =>
  ids.map((id, index) => ({
    id,
    provides: [`${id}.svc`],
    needs: [`${ids[(index + 1) % ids.length] ?? ''}.svc`],
    ...extra,
  }));

describe('啟用讓必要依賴繞成一圈：不寫入', () => {
  it.each([[['row-x', 'row-y']], [['row-x', 'row-y', 'row-z']]])(
    '%j：最後一次 enable 被拒，訊息列出圈上每一列與它要的服務，清單不變',
    async (ids) => {
      const { dir, options } = home(ring(ids, { disabled: true }));
      for (const id of ids.slice(0, -1)) await accepted(enable(id), options);
      const message = await rejection(enable(ids.at(-1) ?? ''), options);
      expect(message).toContain('繞成一圈');
      ids.forEach((id, index) => {
        const next = ids[(index + 1) % ids.length] ?? '';
        expect(message).toContain(`"${id}" 要 ${next}.svc（由 "${next}" 提供）`);
      });
      expect(opsOf(dir)).toEqual(['patch', ...ids.slice(0, -1).map(() => 'enable'), 'rejected']);
    },
    120_000,
  );

  it('圈外靠著圈的列不列出來', async () => {
    const { options } = home([
      { id: 'row-out', needs: ['row-x.svc'] },
      ...ring(['row-x', 'row-y']).map((row, index) =>
        index === 1 ? { ...row, disabled: true as const } : row,
      ),
    ]);
    const message = await rejection(enable('row-y'), options);
    expect(message).not.toContain('row-out');
  }, 60_000);

  it('停用舊版那一列，同一個插件的新版才送進內核、接上圈：擋', async () => {
    const dir = temps.tempDir('nexus-cycle-new-', { mode: 0o700 });
    const next = serviceRowsPatch(dir, [
      { id: 'row-old', provides: ['p.svc'], needs: ['y.svc'] },
      { id: 'row-y', provides: ['y.svc'], needs: ['p.svc'] },
    ]).replace('- id: row-old', '- id: row-new');
    const { options } = home([{ id: 'row-old', provides: ['p.svc'] }], next);
    const message = await rejection(disable('row-old'), options);
    expect(message).toContain('"row-new" 要 y.svc');
  }, 60_000);

  it('停用落盤之後，原本送不進內核的列接上圈：擋', async () => {
    const { options } = home([
      { id: 'row-x', provides: ['sessionDurability', 'x.svc'], needs: ['y.svc'] },
      { id: 'row-y', provides: ['y.svc'], needs: ['x.svc'] },
    ]);
    expect(await rejection(disable('session-persistence'), options)).toContain('繞成一圈');
  }, 60_000);

  it('改好一列的設定讓它開始提供，圈才接上：一樣擋', async () => {
    const [x, y] = ring(['row-x', 'row-y']);
    const { options } = home([{ ...x!, config: '{ typo: 1 }' }, y!]);
    expect(await rejection({ op: 'config-set', id: 'row-x', config: {} }, options)).toContain(
      '繞成一圈',
    );
  }, 60_000);
});

describe('不會讓對話開不了的，照收', () => {
  it.each<[string, readonly ServiceRow[]]>([
    [
      '圈上有一條選配依賴',
      [
        { id: 'row-x', provides: ['x.svc'], needs: ['y.svc'] },
        { id: 'row-y', provides: ['y.svc'], needs: [{ token: 'x.svc', optional: true }] },
      ],
    ],
    [
      '版本不合的那一項不算邊',
      [
        { id: 'row-x', provides: ['x.svc'], needs: ['y.svc'] },
        { id: 'row-y', provides: ['y.svc'], needs: [{ token: 'x.svc', range: '^2.0.0' }] },
      ],
    ],
    ['一列要自己提供的服務', [{ id: 'row-y', provides: ['y.svc'], needs: ['y.svc'] }]],
  ])(
    '%s',
    async (_what, rows) => {
      const { options } = home(
        rows.map((row) => (row.id === 'row-y' ? { ...row, disabled: true } : row)),
      );
      await accepted(enable('row-y'), options);
    },
    60_000,
  );

  it('服務是宿主給的，不是同名提供它的那一列給的', async () => {
    const { options } = home([
      { id: 'row-x', provides: ['x.svc'], needs: ['memory'], disabled: true },
      { id: 'row-y', provides: ['memory'], needs: ['x.svc'] },
    ]);
    await accepted(enable('row-x'), options);
  }, 60_000);

  it('圈上有一列內核不收，圈接不起來', async () => {
    const { options } = home([
      { id: 'row-x', provides: ['memory', 'x.svc'], needs: ['y.svc'] },
      { id: 'row-y', provides: ['y.svc'], needs: ['x.svc'], disabled: true },
    ]);
    await accepted(enable('row-y'), options);
  }, 60_000);

  it('清單裡已經有圈：啟用靠著它的列照准', async () => {
    const { options } = home([
      ...ring(['row-x', 'row-y']),
      { id: 'row-z', needs: ['row-x.svc'], disabled: true },
    ]);
    await accepted(enable('row-z'), options);
  }, 60_000);

  it('要啟用的列被 --patch 停著：寫了也接不成圈', async () => {
    const { options } = home(ring(['row-x', 'row-y']), '- id: row-y\n  disabled: true\n');
    await accepted(disable('row-y'), options);
    await accepted(enable('row-y'), options);
  }, 60_000);

  it.each(['row-x', 'row-y'])(
    '清單裡已經有圈：改不相干的列照准，停用圈上的 %s 也照准',
    async (id) => {
      const { options } = home([...ring(['row-x', 'row-y']), { id: 'row-c' }]);
      await accepted(disable('row-c'), options);
      await accepted(enable('row-c'), options);
      await accepted(disable(id), options);
    },
    120_000,
  );

  it('清單裡已經有圈、現在又讀不起來：把清單救回來的那一筆照准', async () => {
    const { dir, options } = home(ring(['row-x', 'row-y']));
    await appendRaw(dir, {
      op: 'disable',
      id: 'session-reference',
      name: '@nexus/plugin-session-reference',
      before: false,
      after: true,
    });
    await accepted(enable('session-reference'), options);
  }, 60_000);

  it('清單裡已經有圈：改圈上一列的設定照准', async () => {
    const { options } = home(ring(['row-x', 'row-y']));
    await accepted({ op: 'config-set', id: 'row-x', config: { late: false } }, options);
  }, 60_000);
});
