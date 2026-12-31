/**
 * 對話檢索接在單行程的 serve 上：登入、角色、稽核檔、刪除、更正與「唯讀看到的不能拿去送話」都走真的路由。
 * per-thread 的見 `../per-thread.integration.conversation-search.test.ts`。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CONVERSATION_HISTORY_PATH,
  CONVERSATION_SEARCH_PATH,
  createWireClient,
  TURN_LABEL_CORRECTIONS_PATH,
  USAGE_STATS_PATH,
} from '@nexus/wire';
import type {
  ConversationHistoryResponse,
  ConversationSearchBatch,
  UsageStatsReady,
} from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ACCOUNT_AUDIT_FILE } from '../accounts/account-audit.js';
import { fetchWithCookie, foldTurn, loginToServe } from '../fixtures.js';
import { HARNESS_HOME_ENV } from '../harness-home.js';
import { startScriptedServe } from '../scripted-serve.js';
import { PROCESS_MODEL_UNDER_TEST, SERVE_TEST_TIMEOUT_MS } from '../serve-under-test.fixture.js';
import { useTempDirs } from '../temp-dirs.testkit.js';

const PERSISTENCE_OFF_PATCH = fileURLToPath(
  new URL('../settings/persistence-off.patch.yml', import.meta.url),
);

const { tempDir } = useTempDirs();
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe.skipIf(PROCESS_MODEL_UNDER_TEST === 'per-thread')('單行程的 serve', () => {
  it(
    '管理員搜得到剛問完的、讀得到；一般使用者 403；讀得到的不能送話；刪掉之後還查得到、不能更正',
    async () => {
      const { running, close } = await startScriptedServe([{ content: '明天早上。' }], {
        optionalRows: true,
        env: { [HARNESS_HOME_ENV]: tempDir('nx-search-serve-') },
      });
      cleanups.push(close);
      const as = async (id: string, role: 'user' | 'buyer-admin') => {
        const fetch = fetchWithCookie(await loginToServe(running, { as: { id, role } }));
        const send = (path: string, body?: unknown) =>
          fetch(new URL(path, `${running.url}/`), {
            method: body === undefined ? 'GET' : 'POST',
            headers: { 'content-type': 'application/json' },
            ...(body !== undefined && { body: JSON.stringify(body) }),
          });
        return { client: createWireClient({ baseUrl: running.url, fetch }), send };
      };
      const alice = await as('alice', 'user');
      const buyer = await as('buyer', 'buyer-admin');
      const events = await alice.client.openEvents('t');
      await alice.client.runStart('t', '公文什麼時候送？');
      await foldTurn(events);
      await events.return?.(undefined);

      const find = () =>
        vi.waitFor(
          async () => {
            const response = await buyer.send(CONVERSATION_SEARCH_PATH, {
              filter: { keyword: '明天早上' },
            });
            const body = (await response.json()) as ConversationSearchBatch;
            expect(body.state).toBe('ready');
            return body;
          },
          { timeout: 10_000, interval: 20 },
        );
      const hit = (await find()).items[0]!;
      expect(hit).toMatchObject({
        threadId: 't',
        title: '公文什麼時候送？',
        owner: { kind: 'account', userId: 'alice' },
        deleted: false,
      });
      const read = async () =>
        (await (
          await buyer.send(`${CONVERSATION_HISTORY_PATH}?threadId=t&turnSeq=${String(hit.turnSeq)}`)
        ).json()) as ConversationHistoryResponse;
      expect(await read()).toMatchObject({ deleted: false, page: { hasMore: false } });
      expect(JSON.stringify(await read())).toContain('明天早上。');

      expect((await (await buyer.send(USAGE_STATS_PATH)).json()) as UsageStatsReady).toMatchObject({
        turns: 1,
        users: { accounts: 1, embeds: 0 },
        labeling: false,
      });
      expect((await alice.send(USAGE_STATS_PATH)).status).toBe(403);
      expect((await alice.send(CONVERSATION_SEARCH_PATH, { filter: {} })).status).toBe(403);
      expect(await buyer.client.runStart('t', '我來插話')).toMatchObject({
        error: 'thread_not_owned',
      });

      await alice.client.threadDelete('t');
      expect((await find()).items).toMatchObject([{ threadId: 't', deleted: true }]);
      expect(await read()).toMatchObject({ deleted: true });
      const corrected = await buyer.send(TURN_LABEL_CORRECTIONS_PATH, {
        threadId: 't',
        turnSeq: hit.turnSeq,
        topics: ['other'],
        status: 'answered',
      });
      expect(corrected.status).toBe(404);

      const audit = readFileSync(join(running.home, ACCOUNT_AUDIT_FILE), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter(({ event }) => String(event).startsWith('conversation_'));
      expect(audit[0]).toMatchObject({
        event: 'conversation_search',
        filter: { keyword: '明天早上' },
        threadIds: ['t'],
        by: 'buyer',
      });
      expect(audit.map(({ event }) => event)).toContain('conversation_view');
    },
    SERVE_TEST_TIMEOUT_MS,
  );

  it(
    '設定把落盤關掉：照樣起得來，檢索與統計說沒有保存對話，歷史是找不到',
    async () => {
      const { running, close } = await startScriptedServe([{ content: '' }], {
        env: { [HARNESS_HOME_ENV]: tempDir('nx-search-serve-') },
        argv: ['--patch', PERSISTENCE_OFF_PATCH],
      });
      cleanups.push(close);
      const fetch = fetchWithCookie(
        await loginToServe(running, { as: { id: 'dev', role: 'developer-admin' } }),
      );
      const headers = { 'content-type': 'application/json' };
      const searched = await fetch(new URL(CONVERSATION_SEARCH_PATH, `${running.url}/`), {
        method: 'POST',
        headers,
        body: JSON.stringify({ filter: {} }),
      });
      expect(await searched.json()).toEqual({ state: 'unavailable', reason: 'no-session-log' });
      const counted = await fetch(new URL(USAGE_STATS_PATH, `${running.url}/`), { headers });
      expect(await counted.json()).toEqual({ state: 'unavailable', reason: 'no-session-log' });
      const read = await fetch(
        new URL(`${CONVERSATION_HISTORY_PATH}?threadId=t`, `${running.url}/`),
        { headers },
      );
      expect(read.status).toBe(404);
    },
    SERVE_TEST_TIMEOUT_MS,
  );
});
