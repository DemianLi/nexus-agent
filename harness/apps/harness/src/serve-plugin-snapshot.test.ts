/**
 * 對照快照看的是實際跑的行程模型，不是設定寫的：設定寫組合模式、跑的是行程內的單一 server。出貨的行程模式照設定跑，沒有這個差別，
 * 其餘幾條在 `per-thread.integration.serve-plugin-snapshot.test.ts`。
 */

import { OPTIONAL_ROWS_PATCH } from './fixtures.js';
import { chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { bodyLog } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import { seedHomePatch } from './plugin-journal.fixture.js';
import { PLUGIN_SNAPSHOT_FILE_NAME } from './plugin-snapshot.js';
import type { PluginSnapshot } from './plugin-snapshot.js';
import { runServe } from './serve-run.js';
import type { RunningServe } from './serve-run.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { sayOrError as say } from './serve-under-test.fixture.js';

const { tempDir } = useTempDirs();
let running: RunningServe | undefined;

afterEach(async () => {
  await running?.close();
  running = undefined;
});

interface Home {
  readonly env: NodeJS.ProcessEnv;
  readonly dir: string;
  readonly snapshotPath: string;
  /**
   * 把 home 層整份換成這份設定。**測試專用，不是產品行為**：這一組量的是快照怎麼對照「已儲存」與「執行中」，
   * 不是寫入口；產品上紀錄只增不改（寫入口與它的驗證見 `plugin-change.test.ts`、`serve-thread-reread.test.ts`）。
   */
  patch(body: string): void;
  snapshot(): PluginSnapshot;
}

function home(): Home {
  const dir = tempDir('nexus-plugin-snapshot-serve-');
  chmodSync(dir, 0o700);
  const snapshotPath = join(dir, PLUGIN_SNAPSHOT_FILE_NAME);
  return {
    env: { [HARNESS_HOME_ENV]: dir },
    dir,
    snapshotPath,
    patch(body) {
      seedHomePatch(dir, body);
    },
    snapshot: () => JSON.parse(readFileSync(snapshotPath, 'utf8')) as PluginSnapshot,
  };
}

async function start(env: NodeJS.ProcessEnv, lines: string[]): Promise<RunningServe> {
  const server = (await runServe({
    argv: ['--port', '0', '--patch', OPTIONAL_ROWS_PATCH],
    log: bodyLog(lines),
    env,
  })) as RunningServe;
  running = server;
  return server;
}

describe('serve 的對照快照檔（#1406）', () => {
  it('設定寫組合模式、serve 實際跑 single：改了 MCP 列仍是 next-thread（#4181）', async () => {
    const h = home();
    const mcp = (path: string): string =>
      [
        '- insert:',
        '    - id: mcp',
        "      name: '@nexus/plugin-mcp'",
        `      config: { serverName: notes, connection: { transport: http, url: 'http://127.0.0.1:1/${path}' } }`,
        '',
      ].join('\n');
    h.patch(mcp('a'));
    const server = await start(h.env, []);
    h.patch(mcp('b'));
    expect(await say(server, 'a')).toBeUndefined();
    expect(h.snapshot().rows.find((row) => row.id === 'mcp')?.sync).toBe('next-thread');
  }, 60000);
});
