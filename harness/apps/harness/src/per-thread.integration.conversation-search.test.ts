/**
 * per-thread 整合測試：對話檢索（#3952）與統計（#3953）由前台自己答，不轉給對話行程、也不因此起一個。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { dirname } from 'node:path';

import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import {
  CONVERSATION_HISTORY_PATH,
  CONVERSATION_SEARCH_PATH,
  CONVERSATION_TURNS_PATH,
  USAGE_STATS_PATH,
} from '@nexus/wire';
import type {
  ConversationHistoryResponse,
  ConversationSearchBatch,
  UsageStatsReady,
} from '@nexus/wire';
import { describe, expect, it, vi } from 'vitest';

import { fetchWithCookie } from './fixtures.js';
import {
  COMPOSITION_MODES,
  liveThreadsOf,
  SUPERVISOR,
  turn,
  usePerThread,
} from './per-thread.fixture.js';

const { start, clientOf, loginTo } = usePerThread();

describe.skipIf(SUPERVISOR === undefined).each(COMPOSITION_MODES)(
  'per-thread 的對話檢索（composition: %s）',
  (composition) => {
    it('剛問完的馬上搜得到；重啟後對話沒有行程，照樣搜得到、展開、讀得到、算得出統計，也沒有起行程', async () => {
      const turns = [{ content: '今天下午。' }];
      const first = await start(turns, '', undefined, [], { composition });
      const url = await first.loginUrl(1);
      await turn(await clientOf(url), 'find-me', '公文什麼時候送？');

      const asking = async (base: string) => {
        const fetch = fetchWithCookie(await loginTo(base));
        return async <T>(path: string, body?: unknown): Promise<T> => {
          const response = await fetch(new URL(path, `${new URL(base).origin}/`), {
            method: body === undefined ? 'GET' : 'POST',
            headers: { 'content-type': 'application/json' },
            ...(body !== undefined && { body: JSON.stringify(body) }),
          });
          expect(response.status).toBe(200);
          return (await response.json()) as T;
        };
      };
      const find = (ask: Awaited<ReturnType<typeof asking>>) =>
        vi.waitFor(
          async () => {
            const found = await ask<ConversationSearchBatch>(CONVERSATION_SEARCH_PATH, {
              filter: { keyword: '今天下午' },
            });
            expect(found.state).toBe('ready');
            return found;
          },
          { timeout: 20_000, interval: 50 },
        );
      expect((await find(await asking(url))).items).toMatchObject([
        { threadId: 'find-me', title: '公文什麼時候送？' },
      ]);
      signalPid(first.pid, 'SIGTERM');
      await new Promise((resolve) => first.child.once('exit', resolve));

      const second = await start(turns, '', undefined, [], {
        composition,
        dir: dirname(dirname(first.home)),
      });
      const ask = await asking(await second.loginUrl(1));
      const found = await find(ask);
      const [hit] = found.items;
      expect(hit).toMatchObject({ threadId: 'find-me' });
      expect(
        await ask(CONVERSATION_TURNS_PATH, { searchId: found.searchId, threadId: 'find-me' }),
      ).toMatchObject({ turns: [{ question: '公文什麼時候送？', outcome: 'completed' }] });
      const { page } = await ask<ConversationHistoryResponse>(
        `${CONVERSATION_HISTORY_PATH}?threadId=find-me&turnSeq=${String(hit!.turnSeq)}`,
      );
      expect(JSON.stringify(page)).toContain('今天下午。');
      expect(await ask<UsageStatsReady>(USAGE_STATS_PATH)).toMatchObject({
        turns: 1,
        users: { accounts: 1, embeds: 0 },
        outcomes: { completed: 1 },
      });
      expect(await liveThreadsOf(second.home)).toEqual([]);
      expect(second.log()).not.toContain('[對話檢索]');
    }, 120_000);
  },
);
