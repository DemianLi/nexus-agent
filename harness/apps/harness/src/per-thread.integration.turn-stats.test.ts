/**
 * per-thread 整合測試：統計表（#3951）的 worker 在前台裡起得來，讀得到對話行程寫的日誌；前台重起不必重讀沒變的。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { describe, expect, it, vi } from 'vitest';

import { COMPOSITION_MODES, SUPERVISOR, turn, usePerThread } from './per-thread.fixture.js';
import { askProbe, probeArgs, rowsInTable } from './turn-stats/turn-stats.fixture.js';

const { start, clientOf, temps } = usePerThread();

describe.skipIf(SUPERVISOR === undefined).each(COMPOSITION_MODES)(
  'per-thread 的統計表（composition: %s）',
  (composition) => {
    it('開始聽之後在背景整理出上一次跑的題目，權限 0600', async () => {
      const turns = [{ content: '今天下午。' }];
      const first = await start(turns, '', undefined, [], { composition });
      await turn(await clientOf(await first.loginUrl(1)), 'stats', '公文什麼時候送？');
      signalPid(first.pid, 'SIGTERM');
      await new Promise((resolve) => first.child.once('exit', resolve));

      const second = await start(turns, '', undefined, [], {
        composition,
        dir: dirname(dirname(first.home)),
      });
      await second.loginUrl(1);
      const file = join(second.home, 'turn-stats.sqlite');
      await vi.waitFor(
        () =>
          expect(rowsInTable(file)).toMatchObject({
            stats: [{ question: '公文什麼時候送？', answer: '今天下午。', outcome: 'completed' }],
          }),
        { timeout: 20_000, interval: 100 },
      );
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(second.log()).not.toContain('[統計]');
    }, 120_000);
  },
);

/** 每一種跑法各起一台；`single` 不用監督行程，但入口、收尾與探針都走同一套。 */
const MODELS = [
  ['single', { single: true }],
  ...COMPOSITION_MODES.map(
    (composition) =>
      [`per-thread（composition: ${String(composition)}）`, { composition }] as const,
  ),
] as const;

describe.skipIf(SUPERVISOR === undefined).each(MODELS)('%s：回答到一半殺掉', (_, model) => {
  it('殺掉之前是還沒收尾；整台重起、沒人打開那條對話，查到的是中斷', async () => {
    const socket = join(temps.tempDir('nxp-'), 's');
    const nodeArgs = probeArgs(socket);
    const slow = [{ content: '這個回答故意拖得很長。'.repeat(200), tokenDelayMs: 20 }];
    const query = { filter: {}, firstConversations: 10 };
    const outcomes = async () => {
      const result = await askProbe(socket, { query });
      return result.state === 'ready'
        ? result.rows.map((row) => [row.threadId, row.question, row.outcome])
        : result.state;
    };

    const first = await start(slow, '', undefined, [], { ...model, nodeArgs });
    const client = await clientOf(await first.loginUrl(1));
    await client.runStart('half', '會被打斷的一題');
    await vi.waitFor(
      async () => expect(await outcomes()).toEqual([['half', '會被打斷的一題', 'open']]),
      { timeout: 20_000, interval: 50 },
    );
    // 過了「剛開跑一律當在跑」的那一秒，靠的是前台真的問得到它在不在跑。
    await sleep(1_500);
    expect(await outcomes()).toEqual([['half', '會被打斷的一題', 'open']]);
    const exited = new Promise((resolve) => first.child.once('exit', resolve));
    signalPid(first.pid, 'SIGKILL');
    await exited;

    const second = await start(slow, '', undefined, [], {
      ...model,
      nodeArgs,
      dir: dirname(dirname(first.home)),
    });
    await second.loginUrl(1);
    await vi.waitFor(
      async () => expect(await outcomes()).toEqual([['half', '會被打斷的一題', 'interrupted']]),
      { timeout: 20_000, interval: 50 },
    );
  }, 120_000);
});
