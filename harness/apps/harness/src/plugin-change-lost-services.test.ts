/**
 * 寫入口不拿走別的列還在用的服務（[#4683](https://github.com/DemianLi/nexus-agent/issues/4683)）：照宣告比改之前與改之後，
 * 有列的必要服務從有人提供變成沒有，就拒收並列出那幾列。量具見 `service-rows.fixture.ts`。
 */

import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { HARNESS_HOME_ENV } from './harness-home.js';
import type * as PluginConfigModule from './plugin-config.js';
import { changePlugin, PluginChangeRejected } from './plugin-change.js';
import type { PluginChange, PluginChangeOptions } from './plugin-change.js';
import { appendRaw, journalPathOf, seedHomePatch } from './plugin-journal.fixture.js';
import { readJournal } from './plugin-journal.js';
import { serviceRowsPatch } from './service-rows.fixture.js';
import type { ServiceRow } from './service-rows.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

/** 第二次讀清單（改之前的那一份）拋這個；沒設就照常讀。 */
const failure: { onSecondLoad?: Error; loads: number } = { loads: 0 };

vi.mock('./plugin-config.js', async (original) => {
  const actual = await original<typeof PluginConfigModule>();
  return {
    ...actual,
    loadPluginConfig: (...args: Parameters<typeof actual.loadPluginConfig>) => {
      failure.loads += 1;
      return failure.onSecondLoad !== undefined && failure.loads === 2
        ? Promise.reject(failure.onSecondLoad)
        : actual.loadPluginConfig(...args);
    },
  };
});

afterEach(() => {
  delete failure.onSecondLoad;
});

const temps = useTempDirs();

/** 一個 home，紀錄裡插好 `rows`；`patched` 那幾列另外由 `--patch` 插入。 */
function home(rows: readonly ServiceRow[], patched: readonly ServiceRow[] = []) {
  const dir = temps.tempDir('nexus-lost-services-', { mode: 0o700 });
  if (rows.length > 0) seedHomePatch(dir, serviceRowsPatch(dir, rows));
  const patch = join(dir, 'extra.patch.yml');
  writeFileSync(patch, patched.length > 0 ? serviceRowsPatch(dir, patched) : '[]\n', {
    mode: 0o600,
  });
  chmodSync(patch, 0o600);
  const options = { env: { [HARNESS_HOME_ENV]: dir }, patches: [patch] };
  return { dir, patch, options };
}

async function rejection(change: PluginChange, options: PluginChangeOptions): Promise<string> {
  const error = await changePlugin(change, options).then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  if (!(error instanceof PluginChangeRejected)) throw new Error(`預期被拒，卻是：${String(error)}`);
  return error.message;
}

const opsOf = (dir: string): string[] =>
  (readJournal(journalPathOf(dir))?.records ?? []).map((record) => record.op);

const disable = (id: string): PluginChange => ({ op: 'disable', id });

const A: ServiceRow = { id: 'row-a', provides: ['a.svc', 'a2.svc'] };
const B: ServiceRow = { id: 'row-b', needs: ['a.svc', 'a2.svc'], provides: ['b.svc'] };
const C: ServiceRow = { id: 'row-c', needs: ['b.svc'] };

describe('停用還有人用的提供者：不寫入', () => {
  it('列出每一個直接用它的列與服務，不列隔一層的；先停用那幾列就停得掉', async () => {
    const { dir, options } = home([A, B, C, { id: 'row-d', needs: ['a.svc'] }]);
    const message = await rejection(disable('row-a'), options);
    expect(message).toContain('"row-b" 要 a.svc（由 "row-a" 提供）');
    expect(message).toContain('"row-b" 要 a2.svc（由 "row-a" 提供）');
    expect(message).toContain('"row-d" 要 a.svc（由 "row-a" 提供）');
    expect(message).not.toContain('row-c');
    expect(message).not.toContain('--patch');
    expect(opsOf(dir)).toEqual(['patch', 'rejected']);
    for (const id of ['row-c', 'row-b', 'row-d', 'row-a']) {
      expect((await changePlugin(disable(id), options)).outcome, id).toBe('recorded');
    }
  }, 120_000);

  it('同時依賴只有內核給的服務（memory）也擋得到', async () => {
    const { options } = home([A, { id: 'row-b', needs: ['memory', 'a.svc'] }]);
    expect(await rejection(disable('row-a'), options)).toContain('"row-b" 要 a.svc');
  }, 60_000);

  it('用它的列由 --patch 插入：講明要改那個檔', async () => {
    const { options } = home([A], [{ id: 'row-b', needs: ['a.svc'] }]);
    expect(await rejection(disable('row-a'), options)).toMatch(
      /"row-b" 要 a\.svc[^\n]*--patch 檔/u,
    );
  }, 60_000);

  it('用它的列在紀錄裡，卻由 --patch 強制啟用：一樣講明要改那個檔', async () => {
    const { patch, options } = home([A, { id: 'row-b', needs: ['a.svc'] }]);
    writeFileSync(patch, '- id: row-b\n  disabled: false\n', { mode: 0o600 });
    expect(await rejection(disable('row-a'), options)).toMatch(
      /"row-b" 要 a\.svc[^\n]*--patch 檔/u,
    );
  }, 60_000);

  it('sessionDurability 由宿主給，只在 session-persistence 掛著時才有：停用它也擋', async () => {
    const { options } = home([{ id: 'row-b', needs: ['sessionDurability'] }]);
    expect(await rejection(disable('session-persistence'), options)).toContain(
      '"row-b" 要 sessionDurability（由 "session-persistence" 提供）',
    );
  }, 60_000);
});

describe('必要依賴繞成一圈：停得掉圈上任一列', () => {
  const ring = (ids: readonly string[]): ServiceRow[] =>
    ids.map((id, index) => ({
      id,
      provides: [`${id}.svc`],
      needs: [`${ids[(index + 1) % ids.length] ?? ''}.svc`],
    }));

  it.each([[['row-x', 'row-y']], [['row-x', 'row-y', 'row-z']]])(
    '%j',
    async (ids) => {
      for (const id of ids) {
        const { options } = home(ring(ids));
        expect((await changePlugin(disable(id), options)).outcome, id).toBe('recorded');
      }
    },
    120_000,
  );

  it('圈外有列直接用它：照擋，只列圈外那一列；先停那一列就停得掉', async () => {
    const { options } = home([
      ...ring(['row-x', 'row-y']),
      { id: 'row-out', needs: ['row-x.svc'] },
    ]);
    const message = await rejection(disable('row-x'), options);
    expect(message).toContain('"row-out" 要 row-x.svc');
    expect(message).not.toContain('"row-y" 要');
    await changePlugin(disable('row-out'), options);
    expect((await changePlugin(disable('row-x'), options)).outcome).toBe('recorded');
  }, 120_000);

  it('提供者另有一個不靠它的來源，不是圈：照擋', async () => {
    const { options } = home([
      { id: 'row-x', provides: ['x.svc'], needs: ['y.svc'] },
      { id: 'row-y', provides: ['y.svc'], needs: ['x.svc'] },
      { id: 'row-y2', provides: ['y.svc'] },
    ]);
    expect(await rejection(disable('row-x'), options)).toContain('"row-y" 要 x.svc');
  }, 60_000);

  it('提供者缺別的服務而在等：照擋，先停用它的那一列就解得開', async () => {
    const { options } = home([
      { ...A, needs: ['nobody.svc'] },
      { id: 'row-b', needs: ['a.svc'] },
    ]);
    expect(await rejection(disable('row-a'), options)).toContain('"row-b" 要 a.svc');
  }, 60_000);
});

describe('改設定讓提供者不再交出服務：不寫入', () => {
  it('試掛就拒收，訊息指名提供者，並列出直接用它的列與服務', async () => {
    const { options } = home([A, B, C]);
    const message = await rejection(
      { op: 'config-set', id: 'row-a', config: { empty: true } },
      options,
    );
    expect(message).toContain('"row-a"（apply）');
    expect(message).toContain('"row-b" 要 a.svc（由 "row-a" 提供）');
    expect(message).not.toContain('"row-c"');
  }, 60_000);

  it('掛不上的那一列沒有人用：不多列', async () => {
    const { options } = home([A]);
    const message = await rejection(
      { op: 'config-set', id: 'row-a', config: { empty: true } },
      options,
    );
    expect(message).not.toContain('這些列要用');
  }, 60_000);
});

describe('沒有拿走別人的服務：照收', () => {
  it.each<[string, readonly ServiceRow[], PluginChange]>([
    [
      '只是選配依賴',
      [A, { id: 'row-b', needs: [{ token: 'a.svc', optional: true }] }],
      disable('row-a'),
    ],
    ['用它的列已經停用', [A, { ...B, disabled: true }], disable('row-a')],
    [
      '提供者的設定寫錯，本來就沒在提供',
      [
        { ...A, config: '{ typo: 1 }' },
        { id: 'row-b', needs: ['a.svc'] },
      ],
      disable('row-a'),
    ],
    [
      '另有列提供同一個服務',
      [A, { id: 'row-e', provides: ['a.svc'] }, { id: 'row-b', needs: ['a.svc'] }],
      disable('row-a'),
    ],
    [
      '清單本來就缺別的服務，改無關的列',
      [{ id: 'row-b', needs: ['nobody.svc'] }, { id: 'row-c' }],
      disable('row-c'),
    ],
    [
      '提供的版本本來就不合',
      [A, { id: 'row-b', needs: [{ token: 'a.svc', range: '^2.0.0' }] }],
      disable('row-a'),
    ],
    [
      '被改的那一列自己缺服務',
      [{ id: 'row-b', needs: ['nobody.svc'], disabled: true }],
      { op: 'enable', id: 'row-b' },
    ],
    [
      '宿主本來就給的服務，插件也宣告提供',
      [
        { id: 'row-a', provides: ['memory'] },
        { id: 'row-b', needs: ['memory'] },
      ],
      disable('row-a'),
    ],
    [
      '提供者自己也用那個服務',
      [{ id: 'row-a', provides: ['a.svc'], needs: ['a.svc'] }],
      disable('row-a'),
    ],
  ])(
    '%s',
    async (_what, rows, change) => {
      const { options } = home(rows);
      expect((await changePlugin(change, options)).outcome).toBe('recorded');
    },
    60_000,
  );

  it('現在的清單讀不起來（紀錄裡停用了關不掉的列）：把它啟用回來照收', async () => {
    const { dir, options } = home([A, B]);
    await appendRaw(dir, {
      op: 'disable',
      id: 'session-reference',
      name: '#settings/session-reference',
      before: false,
      after: true,
    });
    const result = await changePlugin({ op: 'enable', id: 'session-reference' }, options);
    expect(result.outcome).toBe('recorded');
  }, 60_000);

  it('讀現在的清單時出的錯不是清單寫錯：照拋，不當成沒有可比的', async () => {
    const { dir, options } = home([A, B]);
    const error = new TypeError('內部錯誤');
    Object.assign(failure, { onSecondLoad: error, loads: 0 });
    await expect(changePlugin(disable('row-a'), options)).rejects.toBe(error);
    expect(opsOf(dir)).toEqual(['patch']);
  }, 60_000);
});
