/**
 * 打包驗證與 `smoke-built-bin` 用來看統計表好不好的那兩支（`harness/scripts/turn-stats-probe.ts`）：假的表檔與假的 socket，不必真的打包。
 */

import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { turnStatsProblems, turnStatsQueryProblems } from '../../../../scripts/turn-stats-probe.js';
import { useTempDirs } from '../temp-dirs.testkit.js';

const { tempDir } = useTempDirs();
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

/** 時限短：該過的在這之前就過，該失敗的不必久等。 */
const SOON_MS = 400;
/** 晚一點才好：第一次看的時候還沒有。 */
const LATER_MS = 150;

describe('turnStatsProblems：表建好了沒', () => {
  function table(home: string, rows: number): void {
    const db = new DatabaseSync(join(home, 'turn-stats.sqlite'));
    db.exec('CREATE TABLE source (n)');
    for (let row = 0; row < rows; row += 1) db.exec('INSERT INTO source VALUES (1)');
    db.close();
  }

  it('建好了：沒有問題', async () => {
    const home = tempDir('nx-probe-');
    table(home, 1);
    expect(await turnStatsProblems(home, SOON_MS)).toEqual([]);
  });

  it('晚一點才建好：等得到', async () => {
    const home = tempDir('nx-probe-');
    setTimeout(() => table(home, 1), LATER_MS);
    expect(await turnStatsProblems(home, 5_000)).toEqual([]);
  });

  it.each<[string, (home: string) => void]>([
    ['檔不在', () => {}],
    ['不是資料庫', (home) => writeFileSync(join(home, 'turn-stats.sqlite'), '壞'.repeat(500))],
    ['建到一半，還沒寫是哪個會話目錄的', (home) => table(home, 0)],
  ])('%s：到時限就說沒建好，不拋', async (_, prepare) => {
    const home = tempDir('nx-probe-');
    prepare(home);
    expect(await turnStatsProblems(home, SOON_MS)).toEqual([
      expect.stringContaining('統計表的 worker 沒把'),
    ]);
  });
});

describe('turnStatsQueryProblems：查得到放進去的那一題沒有', () => {
  /** 照順序回這幾個，最後一個一直回。 */
  async function answering(replies: readonly object[], socket: string): Promise<void> {
    let asked = 0;
    const server = createServer((request, response) => {
      request.resume();
      response.end(JSON.stringify(replies[Math.min(asked, replies.length - 1)]));
      asked += 1;
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
  }
  const ready = (turns: number): object => ({ state: 'ready', totals: { turns }, rows: [] });
  const building = { state: 'building', done: 0, total: null };
  const socketPath = (): string => join(tempDir('nx-probe-'), 's');

  it('整理好之後查到一題：沒有問題', async () => {
    const socket = socketPath();
    await answering([building, ready(1)], socket);
    expect(await turnStatsQueryProblems(socket, 5_000)).toEqual([]);
  });

  it.each<[string, object, string]>([
    ['準備好了卻是 0 題', ready(0), '"turns":0'],
    ['一直在整理', building, '"building"'],
    ['一直是壞的', { state: 'unavailable', reason: 'failed' }, '"failed"'],
  ])('%s：到時限就說查不到，帶上最後一次的回覆', async (_, reply, shown) => {
    const socket = socketPath();
    await answering([reply], socket);
    const problems = await turnStatsQueryProblems(socket, SOON_MS);
    expect(problems).toEqual([expect.stringContaining('統計表查不到放進去的那一題')]);
    expect(problems[0]).toContain(shown);
  });

  it('連不上：繼續等，晚一點起來就好；一直連不上就說原因，不拋', async () => {
    const late = socketPath();
    setTimeout(() => void answering([ready(1)], late), LATER_MS);
    expect(await turnStatsQueryProblems(late, 5_000)).toEqual([]);
    const problems = await turnStatsQueryProblems(socketPath(), SOON_MS);
    expect(problems).toEqual([expect.stringContaining('ENOENT')]);
  });
});
