/**
 * per-thread 整合測試：前台與對話行程之間的路由、下行、取消、封存，與嵌入版的身分。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`。
 */

import { utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createWireClient, EMBED_PATH_PREFIX } from '@nexus/wire';
import type { WireClient } from '@nexus/wire';
import { describe, expect, it, vi } from 'vitest';

import { embedAuditLines, redeemEmbedCookie } from './embed/embed-redeem.fixture.js';
import { EMBED_IDENTITIES_FILE } from './embed/identities.js';
import { fetchWithCookie, foldTurn } from './fixtures.js';
import { HARNESS_HOME_ENV } from './harness-home.js';
import {
  childrenRunning,
  replies,
  settled,
  SUPERVISOR,
  turn,
  usePerThread,
  WARM,
} from './per-thread.fixture.js';
import type { Running } from './per-thread.fixture.js';
import { composeEntries, defaultSources } from './plugin-config.js';
import { appendRaw, journalPathOf, seedHomePatch } from './plugin-journal.fixture.js';
import { readJournal } from './plugin-journal.js';
import type { ScriptedTurn } from './scripted-model.js';

const { start, loginTo, clientOf } = usePerThread();

describe.skipIf(SUPERVISOR === undefined)('per-thread：監督行程、前台與對話行程', () => {
  it('對話行程的內部路由不經前台：帶擁有者 cookie 打前台的 activity／plugins／stop 落到靜態檔（404／405），行程照常', async () => {
    const running = await start([{ content: '回覆。' }, { content: '第二輪。' }]);
    const url = await running.loginUrl(1);
    const client = await clientOf(url);
    // 先讓這條的行程起來：前台若把這幾條轉下去，對話行程會當擁有者答。
    expect(replies(await turn(client, 'thread-i', '你好'))).toEqual(['回覆。']);
    const fetchAsOwner = fetchWithCookie(await loginTo(url));
    const { origin } = new URL(url);
    for (const [action, method] of [
      ['activity', 'GET'],
      ['plugins', 'GET'],
      ['stop', 'POST'],
      ['turn-failures', 'GET'],
      ['plugin-failures', 'GET'],
      ['plugin-failures', 'POST'],
      ['fork-seed', 'POST'],
      ['fork-adopt', 'POST'],
      ['flush', 'POST'],
    ] as const) {
      const response = await fetchAsOwner(`${origin}/internal/threads/thread-i/${action}`, {
        method,
      });
      const body = await response.text();
      // 不是 `/threads` 底下的路徑，前台交給靜態檔：GET 找不到檔是 404，POST 是 405。
      expect({ action, status: response.status, body }).toEqual({
        action,
        status: method === 'GET' ? 404 : 405,
        body: expect.not.stringMatching(/activity|bindings/u) as string,
      });
    }
    expect(replies(await turn(client, 'thread-i', '再一輪'))).toEqual(['第二輪。']);
    const history = await client.threadHistory('thread-i');
    expect(JSON.stringify(history)).toContain('再一輪');
  }, 180_000);

  it('掉列紀錄：同一列在兩個對話行程都掛不上，紀錄裡只有一筆 failed', async () => {
    const probe = [
      'export default {',
      "  name: 'probe',",
      '  apply(_registry, config) {',
      "    if (config?.ok !== true) throw new Error('故意在 apply 裡壞掉');",
      '  },',
      '};',
      '',
    ].join('\n');
    let harnessHome = '';
    const running = await start([{ content: '回覆。' }], '', async (home) => {
      harnessHome = home;
      await writeFile(join(home, 'probe.ts'), probe, { mode: 0o600 });
      seedHomePatch(
        home,
        "- insert:\n    - id: probe\n      name: './probe.ts'\n      config:\n        ok: true\n",
      );
    });
    const client = await clientOf(await running.loginUrl(1));
    expect(replies(await turn(client, 'thread-warm', '你好'))).toEqual(['回覆。']);
    const failed = (): number =>
      (readJournal(journalPathOf(harnessHome))?.records ?? []).filter(({ op }) => op === 'failed')
        .length;
    expect(failed()).toBe(0);

    // 繞過寫入口追加一筆讓 probe 掛不上的設定（同 `serve-plugin-failed-record.test.ts` 的 `setProbe`）。
    const env = { [HARNESS_HOME_ENV]: harnessHome };
    const name = composeEntries(defaultSources({ serve: true, env })).find(
      ({ id }) => id === 'probe',
    )?.name;
    expect(name).toBeDefined();
    await appendRaw(harnessHome, {
      op: 'config-set',
      id: 'probe',
      name: name!,
      before: { ok: true },
      after: { ok: false },
    });
    const [a, b] = await Promise.all([
      turn(client, 'thread-x', '你好'),
      turn(client, 'thread-y', '你好'),
    ]);
    expect([replies(a), replies(b)]).toEqual([['回覆。'], ['回覆。']]);
    expect(await settled(running.pid, 'conversation-process', 3 + WARM)).toHaveLength(3 + WARM);
    await expect.poll(failed, { timeout: 10_000 }).toBe(1);
    expect(replies(await turn(client, 'thread-z', '你好'))).toEqual(['回覆。']);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(failed()).toBe(1);
  }, 180_000);

  it('只讀開的下行：開著就不照只讀的閒置時間收，關掉之後才收', async () => {
    const running = await start([{ content: '回覆。' }], '', undefined, [
      '--read-only-idle-ms',
      '1500',
    ]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    const downlink = new AbortController();
    await client.openEvents('thread-ro', { signal: downlink.signal });
    const opened = await settled(supervisor, 'conversation-process', 1 + WARM);
    expect(opened).toHaveLength(1 + WARM);

    // 只讀閒置 1.5 秒＋對話行程每秒回報一次：4 秒內沒收，就是開著的下行讓它不回報閒置。
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    expect(childrenRunning(supervisor, 'conversation-process')).toEqual(opened);

    // 對照：下行一關，同一個行程照只讀的閒置時間收掉。
    downlink.abort();
    const after = await settled(supervisor, 'conversation-process', WARM);
    expect(after).toHaveLength(WARM);
  }, 180_000);

  it('講過話的 thread：下行收掉前台送 release，監督行程不收它（只收只讀開的）', async () => {
    const running = await start([{ content: '回覆。' }], '', undefined, [
      '--read-only-idle-ms',
      '1500',
    ]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    // 下行用 signal 收：沒讀完就 `return()` 的產生器不會取消本文，連線還開著。
    const downlink = new AbortController();
    const events = await client.openEvents('thread-run', { signal: downlink.signal });
    await client.runStart('thread-run', '你好');
    expect(replies(await foldTurn(events))).toEqual(['回覆。']);
    downlink.abort();
    const spoken = await settled(supervisor, 'conversation-process', 1 + WARM);
    expect(spoken).toHaveLength(1 + WARM);
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    expect(childrenRunning(supervisor, 'conversation-process')).toEqual(spoken);
  }, 180_000);

  it('全域下行與列表的在跑：前台從對話行程接過來，跟 single 一樣', async () => {
    const running = await start([
      { content: '慢慢串的一段回覆，好讓列表問得到它在跑。', tokenDelayMs: 150 },
    ]);
    const client = await clientOf(await running.loginUrl(1));
    const feedLine = new AbortController();
    const feed = await client.openThreadFeed(feedLine.signal);
    const statuses: boolean[] = [];
    void (async () => {
      for await (const frame of feed) {
        if (frame.type === 'status' && frame.threadId === 'thread-live')
          statuses.push(frame.running);
      }
    })().catch(() => {});
    const runningInList = async (): Promise<boolean | undefined> => {
      const outcome = await client.listThreads();
      if (outcome.kind !== 'ok') return undefined;
      return outcome.result.items.find(({ threadId }) => threadId === 'thread-live')?.running;
    };

    const downlink = new AbortController();
    const events = await client.openEvents('thread-live', { signal: downlink.signal });
    await client.runStart('thread-live', '你好');
    await expect.poll(() => statuses, { timeout: 20_000 }).toContain(true);
    await expect.poll(runningInList, { timeout: 20_000 }).toBe(true);

    expect(replies(await foldTurn(events))).toEqual(['慢慢串的一段回覆，好讓列表問得到它在跑。']);
    await expect.poll(() => statuses.at(-1), { timeout: 20_000 }).toBe(false);
    await expect.poll(runningInList, { timeout: 20_000 }).toBe(false);
    downlink.abort();
    feedLine.abort();
  }, 180_000);

  it('搜之前排空的來回：活著的對話行程 0、1、4 條各搜 20 次，印出多花多少', async () => {
    // 量測用新起的一台：講過話的 thread 下行關掉後監督行程不收它，前面幾支留下的行程會混進「活著幾條」。
    // 只讀開的下行開著時行程不被收，關掉才收，所以用它控制活著的條數。
    const running = await start(
      [{ content: '回覆。' }],
      `- id: thread-search\n  config:\n    openAt: startup\n`,
    );
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    const timed = async (): Promise<string> => {
      const took: number[] = [];
      for (let i = 0; i < 20; i += 1) {
        const began = performance.now();
        const outcome = await client.searchThreads('replymarker');
        took.push(performance.now() - began);
        if (outcome.kind !== 'ok') throw new Error(outcome.message);
      }
      took.sort((a, b) => a - b);
      return `中位數 ${String(Math.round(took[10]!))} ms、p95 ${String(Math.round(took[18]!))} ms`;
    };
    const flushCost: string[] = [];
    expect(await settled(supervisor, 'conversation-process', WARM)).toHaveLength(WARM);
    flushCost.push(`活著 0 條：${await timed()}`);
    const held: AbortController[] = [];
    for (const live of [1, 4]) {
      while (held.length < live) {
        const line = new AbortController();
        await client.openEvents(`thread-flush-${String(held.length)}`, { signal: line.signal });
        held.push(line);
      }
      expect(await settled(supervisor, 'conversation-process', live + WARM)).toHaveLength(
        live + WARM,
      );
      flushCost.push(`活著 ${String(live)} 條：${await timed()}`);
    }
    for (const line of held) line.abort();
    console.log(`[#2689 排空來回] ${flushCost.join('；')}`);
  }, 180_000);

  it('沒有行程的 thread：run.cancel 照 single 回受理、不起行程；評分要寫日誌，起一個', async () => {
    const running = await start([{ content: '回覆。' }]);
    const supervisor = running.pid;
    const client = await clientOf(await running.loginUrl(1));
    const idle = await settled(supervisor, 'conversation-process', WARM);
    expect(idle).toHaveLength(WARM);

    expect(await client.runCancel('thread-cold')).toMatchObject({
      type: 'success',
      result: { ok: true, value: { accepted: true } },
    });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(childrenRunning(supervisor, 'conversation-process')).toEqual(idle);

    expect(await client.feedbackList('thread-cold')).toMatchObject({ kind: 'ok' });
    expect(await settled(supervisor, 'conversation-process', 1 + WARM)).toHaveLength(1 + WARM);
  }, 180_000);

  it('封存由前台寫：問對話行程在跑什麼、請它停，之後那個行程的閘門就擋', async () => {
    const slow = '慢慢串的一段很長的回覆，'.repeat(20);
    const running = await start([
      { content: slow, tokenDelayMs: 100 },
      { content: '封存之後不該跑出來的回覆。' },
    ]);
    const url = await running.loginUrl(1);
    const client = await clientOf(url);
    const events = await client.openEvents('thread-archive');
    await client.runStart('thread-archive', '你好');
    await new Promise((resolve) => setTimeout(resolve, 500));

    expect(await client.threadArchive('thread-archive')).toMatchObject({
      kind: 'ok',
      result: { ok: false, error: { code: 'thread_active', activity: ['turn'] } },
    });
    expect(await client.threadArchive('thread-archive', { stopActivity: true })).toMatchObject({
      kind: 'ok',
      result: { ok: true, value: { archivedThreadIds: ['thread-archive'] } },
    });
    // 對話行程的內部路由只在 0700 的 socket 上：從前台的入口打，主機擁有者也打不到。
    const internal = await fetchWithCookie(await loginTo(url))(
      `${new URL(url).origin}/internal/threads/thread-archive/activity`,
    );
    expect(internal.status).toBe(404);
    // 停是真的停了：這一輪照腳本要串 24 秒，沒停的話這裡會拿到整段。
    expect(replies(await foldTurn(events))).not.toContain(slow);
    await events.return?.(undefined);

    expect(replies(await turn(client, 'thread-archive', '再一輪'))).not.toContain(
      '封存之後不該跑出來的回覆。',
    );
  }, 180_000);

  describe('嵌入版（身分由前台往下傳）', () => {
    const EMBED_ROWS =
      '- id: embed-login\n  config:\n    embedders:\n      - id: crm\n    ticketTtlSeconds: 60\n';
    const TABLE = {
      version: 1,
      mappings: [
        { embedder: 'crm', subject: 'alice', userId: 'alice' },
        { embedder: 'crm', subject: 'bob', userId: 'bob' },
      ],
    };

    async function startEmbedded(turns: readonly ScriptedTurn[]): Promise<Running> {
      return start(turns, EMBED_ROWS, async (home) => {
        await writeFile(join(home, EMBED_IDENTITIES_FILE), JSON.stringify(TABLE), { mode: 0o600 });
      });
    }

    async function embedCookie(running: Running, subject: string): Promise<string> {
      const base = `http://127.0.0.1:${String(running.port)}`;
      const login = { embedder: 'crm', subject, sessionId: `s-${subject}` };
      return (await redeemEmbedCookie(base, running.home, login)).cookie;
    }

    function embedClient(running: Running, cookie: string): WireClient {
      const origin = `http://127.0.0.1:${String(running.port)}`;
      return createWireClient({
        baseUrl: `${origin}${EMBED_PATH_PREFIX}`,
        fetch: fetchWithCookie(cookie),
      });
    }

    it('嵌入身分開的 thread 歸那個人：本人跑得了一輪，別人打開被拒、記 access', async () => {
      const running = await startEmbedded([{ content: '嵌入版的回覆。' }]);
      await running.loginUrl(1);
      const alice = embedClient(running, await embedCookie(running, 'alice'));
      expect(replies(await turn(alice, 'e-owned', '你好'))).toEqual(['嵌入版的回覆。']);

      const bob = embedClient(running, await embedCookie(running, 'bob'));
      expect(await bob.threadHistory('e-owned')).toMatchObject({
        kind: 'rejected',
        code: 'thread_not_owned',
      });
      await vi.waitFor(
        async () => {
          const access = (await embedAuditLines(running.home)).filter(
            (line) => line.event === 'access',
          );
          expect(access).toEqual([
            expect.objectContaining({
              threadId: 'e-owned',
              userId: 'bob',
              reason: 'thread_not_owned',
            }),
          ]);
        },
        { timeout: 5_000 },
      );
    }, 180_000);

    it('撤權（#2489）：從表上拿掉之後，經前台轉送的下行 2 秒內被切掉，稽核記 opened 與 cut', async () => {
      const running = await startEmbedded([{ content: '回覆。' }]);
      await running.loginUrl(1);
      const cookie = await embedCookie(running, 'alice');
      const origin = `http://127.0.0.1:${String(running.port)}`;
      const response = await fetch(`${origin}/embed/threads/e-revoke/stream`, {
        method: 'POST',
        headers: { origin, cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ channels: ['messages', 'lifecycle'] }),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe(': connected\n\n');

      const table = join(running.home, EMBED_IDENTITIES_FILE);
      await writeFile(table, JSON.stringify({ version: 1, mappings: [] }), { mode: 0o600 });
      const later = new Date(Date.now() + 5_000);
      await utimes(table, later, later);
      const revokedAt = performance.now();
      await expect(
        (async () => {
          for (;;) {
            const { done } = await reader.read();
            if (done) return;
          }
        })(),
      ).resolves.toBeUndefined();
      expect(performance.now() - revokedAt).toBeLessThan(2_000);
      await vi.waitFor(
        async () => {
          const streams = (await embedAuditLines(running.home)).filter(
            (line) => line.event === 'stream',
          );
          expect(streams).toEqual([
            expect.objectContaining({ outcome: 'opened', threadId: 'e-revoke', userId: 'alice' }),
            expect.objectContaining({ outcome: 'cut', threadId: 'e-revoke', reason: 'not_mapped' }),
          ]);
        },
        { timeout: 5_000 },
      );
    }, 180_000);
  });
});
