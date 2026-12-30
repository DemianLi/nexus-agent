/**
 * per-thread 整合測試：統計表（#3951）的 worker 在前台裡起得來，讀得到對話行程寫的日誌；前台重起不必重讀沒變的。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { describe, expect, it, vi } from 'vitest';

import { COMPOSITION_MODES, SUPERVISOR, turn, usePerThread } from './per-thread.fixture.js';
import { rowsInTable } from './turn-stats/turn-stats.fixture.js';

const { start, clientOf } = usePerThread();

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
