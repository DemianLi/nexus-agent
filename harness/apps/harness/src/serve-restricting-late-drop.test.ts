/**
 * `single`：擋得住工具的列在組 thread 時才掉（來源拋錯、工具名撞到基座保留的名字），對話不開，訊息指名那一列；
 * 不擋工具的列照舊只少那一列（[#4683](https://github.com/DemianLi/nexus-agent/issues/4683)）。組合模式同樣的兩種在
 * `per-thread.integration.missing-provider.test.ts`，CLI 的在 `cli-composition.integration.test.ts`。
 */

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { serveClient } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { changePlugin } from './plugin-change.js';
import { appendRaw, seedHomePatch } from './plugin-journal.fixture.js';
import { pluginSnapshotPath } from './plugin-snapshot.js';
import type { PluginSnapshot } from './plugin-snapshot.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import { LATE_REASON, serviceRowsPatch } from './service-rows.fixture.js';
import type { ServiceRow } from './service-rows.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';

const temps = useTempDirs();
let running: RunningServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

async function start(rows: readonly ServiceRow[]) {
  const dir = temps.tempDir('nexus-late-drop-', { mode: 0o700 });
  const env = { [HARNESS_HOME_ENV]: dir };
  seedHomePatch(dir, serviceRowsPatch(dir, rows));
  const lines: string[] = [];
  running = (await runServe({
    argv: ['--port', '0'],
    log: (line) => lines.push(line),
    env,
  })) as RunningServe;
  const client = await serveClient(running);
  /** 開一條對話；開不了就是 `false`。 */
  const opens = async (thread: string): Promise<boolean> => {
    const events = await client.openEvents(thread).catch(() => undefined);
    await events?.return?.(undefined);
    return events !== undefined;
  };
  /** 對照快照上「已儲存」那一份說這一列怎樣。 */
  const saved = (id: string) =>
    (JSON.parse(readFileSync(pluginSnapshotPath(env), 'utf8')) as PluginSnapshot).rows.find(
      (row) => row.id === id,
    )?.saved.state;
  return { dir, env, lines, opens, saved };
}

describe.each<[NonNullable<ServiceRow['failsLate']>, string]>([
  ['source', LATE_REASON],
  ['reserved-tool', 'write_file'],
])('組 thread 時才掉：%s', (failsLate, reason) => {
  it('擋得住工具的列：serve 起得來，每一條對話都不開，訊息指名那一列與原因；停用它就開得了', async () => {
    const { env, lines, opens } = await start([{ id: 'row-late', restricts: true, failsLate }]);
    for (const thread of ['a', 'b']) {
      expect(await opens(thread), thread).toBe(false);
      const refused = lines.join('\n').split(`[thread] "${thread}" 建不起來`)[1];
      expect(refused).toContain('row-late');
      expect(refused).toContain(reason);
    }
    const snapshot = JSON.parse(readFileSync(pluginSnapshotPath(env), 'utf8')) as PluginSnapshot;
    expect(snapshot.rows.find((row) => row.id === 'row-late')?.saved).toMatchObject({
      state: 'dropped',
      dropStage: 'apply',
    });
    await changePlugin({ op: 'disable', id: 'row-late' }, { env });
    expect(await opens('c')).toBe(true);
  }, 120_000);

  it('不擋工具的列：只少那一列，對話照開', async () => {
    const { lines, opens } = await start([{ id: 'row-late', failsLate }]);
    for (const thread of ['a', 'b']) expect(await opens(thread), thread).toBe(true);
    expect(lines.join('\n')).toMatch(/row-late（[^\n]*apply/u);
  }, 120_000);
});

it('serve 跑著時才改壞的（繞過寫入口）：下一條對話不開；啟動試組沒掉過的不記進對照快照', async () => {
  const { dir, opens, saved } = await start([
    { id: 'row-late', restricts: true, failsLate: 'source', disabled: true },
  ]);
  expect(await opens('a')).toBe(true);
  await appendRaw(dir, {
    op: 'enable',
    id: 'row-late',
    name: `file://${dir}/row-late.mjs`,
    before: true,
    after: false,
  });
  expect(await opens('b')).toBe(false);
  expect(saved('row-late')).toBe('mounted');
}, 120_000);

it('壞掉的攔截列不擋無關的改動，改它自己才要先修好', async () => {
  const { env } = await start([
    { id: 'row-late', restricts: true, failsLate: 'source' },
    { id: 'row-c' },
  ]);
  expect((await changePlugin({ op: 'disable', id: 'row-c' }, { env })).outcome).toBe('recorded');
}, 120_000);

it('出貨的 mcp 連不上（failOnStartupError）不算：對話照開，之後的對話也不再試它', async () => {
  const dir = temps.tempDir('nexus-late-drop-', { mode: 0o700 });
  const env = { [HARNESS_HOME_ENV]: dir };
  const config = {
    serverName: 'gone',
    connection: { transport: 'stdio', command: '/nonexistent/mcp-server' },
    failOnStartupError: true,
  };
  seedHomePatch(
    dir,
    `- insert:\n    - id: mcp-gone\n      name: '@nexus/plugin-mcp'\n      config: ${JSON.stringify(config)}\n`,
  );
  const lines: string[] = [];
  running = (await runServe({
    argv: ['--port', '0'],
    log: (line) => lines.push(line),
    env,
  })) as RunningServe;
  expect(lines.join('\n')).toContain('mcp-gone');
  const client = await serveClient(running);
  const events = await client.openEvents('a');
  await events.return?.(undefined);
  expect(lines.filter((line) => line.includes('[組裝]'))).toEqual([]);
}, 120_000);

describe('對照快照跟著這一條對話的結果，不用再開一條', () => {
  it('好了就說掛上；又壞，第一條被拒的對話之後就說掉了', async () => {
    const fixed = join(temps.tempDir('nexus-late-fixed-'), 'ok');
    const { opens, saved } = await start([
      { id: 'row-late', restricts: true, failsLate: 'source', fixedBy: fixed },
    ]);
    expect(await opens('a')).toBe(false);
    expect(saved('row-late')).toBe('dropped');
    writeFileSync(fixed, '');
    expect(await opens('b')).toBe(true);
    expect(saved('row-late')).toBe('mounted');
    rmSync(fixed);
    expect(await opens('c')).toBe(false);
    expect(saved('row-late')).toBe('dropped');
  }, 120_000);

  it('啟動時壞，改成另一份仍然壞的：第一條被拒之後就說掉了；再改好就說掛上', async () => {
    const { dir, opens, saved } = await start([
      { id: 'row-late', restricts: true, failsLate: 'source' },
    ]);
    const configure = (before: Record<string, unknown> | null, after: Record<string, unknown>) =>
      appendRaw(dir, {
        op: 'config-set',
        id: 'row-late',
        name: `file://${dir}/row-late.mjs`,
        before,
        after,
      });
    await configure(null, { late: 2 });
    expect(await opens('a')).toBe(false);
    expect(saved('row-late')).toBe('dropped');
    await configure({ late: 2 }, { late: false });
    expect(await opens('b')).toBe(true);
    expect(saved('row-late')).toBe('mounted');
  }, 120_000);
});
