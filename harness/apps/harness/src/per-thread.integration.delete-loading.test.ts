/**
 * per-thread 整合測試：對話還在載入時刪除（#4768）。怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 * 寫租約只有在 `harness/native/` 找得到 spawner 時才是真的，找不到時只驗到「等它起來、請它放手」。
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { projectKey, sessionPathsIn } from './jsonl-session-store.js';
import {
  COMPOSITION_MODES,
  settled,
  SUPERVISOR,
  usePerThread,
  WARM,
} from './per-thread.fixture.js';
import { LogScript, writeLog } from './turn-stats/turn-stats.fixture.js';

const { start, clientOf } = usePerThread();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const sessionsOf = (home: string) => join(home, 'sessions', projectKey(dirname(dirname(home))));
const IDS = ['d0', 'd1', 'd2'];

describe.skipIf(SUPERVISOR === undefined).each(COMPOSITION_MODES)(
  '載入中刪除（composition: %s）',
  (composition) => {
    it('長對話打開之後馬上刪：不必等到時限，原處也不再長出來', async () => {
      const past = Date.now() - 86_400_000;
      const seed = async (home: string): Promise<void> => {
        for (const id of IDS) {
          const log = new LogScript([], past, id);
          for (let i = 0; i < 3_000; i += 1) log.answered(`問 ${String(i)}`, '答'.repeat(200));
          const cwd = dirname(dirname(home));
          writeLog(sessionsOf(home), id, log.events, { cwd, createdAt: past });
        }
      };
      const running = await start([{ content: '好' }], '', seed, [], { composition });
      const client = await clientOf(await running.loginUrl(1));
      for (const [index, id] of IDS.entries()) {
        await settled(running.pid, 'conversation-process', WARM);
        const opening = client.openEvents(id).catch(() => undefined);
        await sleep(index * 100);
        const began = Date.now();
        const answer = await client.threadDelete(id);
        expect(answer).toMatchObject({ kind: 'ok', result: { ok: true } });
        expect(Date.now() - began).toBeLessThan(10_000);
        await opening;
      }
      await sleep(500);
      const left = IDS.filter((id) =>
        existsSync(sessionPathsIn(sessionsOf(running.home), id).sessionDirectory),
      );
      expect(left).toEqual([]);
    }, 90_000);
  },
);
