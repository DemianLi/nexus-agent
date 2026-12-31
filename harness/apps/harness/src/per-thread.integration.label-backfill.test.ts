/**
 * per-thread 整合測試：補貼標籤（#4657）。日誌由各條對話的行程寫，前台開工作、挑題目、收結果。
 * 怎麼起、什麼時候跳過見 `per-thread.fixture.ts`；單行程的見 `turn-labels/label-backfill-serve.test.ts`。
 */

import { dirname, join } from 'node:path';

import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { LABEL_BACKFILL_PATH, LABEL_BACKFILL_PREVIEW_PATH, USAGE_STATS_PATH } from '@nexus/wire';
import type {
  LabelBackfillPreview,
  LabelBackfillPreviewResponse,
  LabelBackfillStatus,
  UsageStatsReady,
} from '@nexus/wire';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithCookie } from './fixtures.js';
import { projectKey } from './jsonl-session-store.js';
import {
  COMPOSITION_MODES,
  liveThreadsOf,
  SUPERVISOR,
  turn,
  usePerThread,
} from './per-thread.fixture.js';
import { useTempDirs } from './temp-dirs.testkit.js';
import { startEndpoint, until } from './turn-labels/turn-label-serve.fixture.js';
import { LogScript, writeLog } from './turn-stats/turn-stats.fixture.js';

const { start, clientOf, loginTo } = usePerThread();
const { tempDir } = useTempDirs();
const PAST = Date.now() - 86_400_000;
const EMPTY = { labeled: 0, skipped: 0, failed: 0, deleted: 0 };
const ROWS = '- id: thread-title-llm\n  disabled: true\n- id: turn-label-llm\n  disabled: false\n';

let endpoint: Awaited<ReturnType<typeof startEndpoint>>;
beforeEach(async () => {
  endpoint = await startEndpoint();
});
afterEach(() => endpoint.close());

/** 往還沒起的 serve 的 home 放舊對話：每條幾題，都沒有標籤。 */
const seeding =
  (threads: Readonly<Record<string, readonly string[]>>, moved?: string) =>
  async (home: string): Promise<void> => {
    const cwd = dirname(dirname(home));
    for (const [id, questions] of Object.entries(threads)) {
      const script = new LogScript([], PAST, id);
      for (const question of questions) script.wait(1_000).answered(question, '答');
      writeLog(join(home, 'sessions', projectKey(cwd)), id, script.events, {
        cwd,
        createdAt: PAST,
        ...(id === moved && { workspaceRoot: '/srv/old-workspace' }),
      });
    }
  };

const sent = (): (string | undefined)[] =>
  endpoint.seen.filter(({ label }) => label).map(({ question }) => question);

async function adminOf(url: string) {
  const fetch = fetchWithCookie(await loginTo(url));
  const send = async <T>(path: string, body?: unknown): Promise<T> => {
    const response = await fetch(new URL(path, `${new URL(url).origin}/`), {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as T;
  };
  const begin = async (): Promise<number> => {
    const askedBefore = Date.now() + 1;
    const plan = await vi.waitFor(
      async () => {
        const answer = await send<LabelBackfillPreviewResponse>(
          `${LABEL_BACKFILL_PREVIEW_PATH}?askedBefore=${String(askedBefore)}`,
        );
        expect(answer.state).toBe('ready');
        return answer as LabelBackfillPreview;
      },
      { timeout: 20_000, interval: 50 },
    );
    const expected = plan.unlabeled + plan.relabel;
    await send(LABEL_BACKFILL_PATH, { action: 'start', askedBefore, expected });
    return expected;
  };
  const ended = () =>
    vi.waitFor(
      async () => {
        const { job } = await send<LabelBackfillStatus>(LABEL_BACKFILL_PATH);
        expect(job!.state).toBe('done');
        return job!.counts;
      },
      { timeout: 60_000, interval: 50 },
    );
  return { send, begin, ended };
}

describe.skipIf(SUPERVISOR === undefined).each(COMPOSITION_MODES)(
  'per-thread 的補貼（composition: %s）',
  (composition) => {
    const boot = (threads: Readonly<Record<string, readonly string[]>>, dir?: string) =>
      start([], ROWS, dir === undefined ? seeding(threads) : undefined, [], {
        composition,
        liveBaseUrl: endpoint.baseUrl,
        ...(dir !== undefined && { dir }),
      });

    it('走過好幾條對話：每題都貼上，自己開的行程做完就收；使用者開著的那條留著，新問的題目照貼', async () => {
      const running = await boot({ a: ['一', '二'], b: ['三'], c: ['四'], mine: ['五'] });
      const url = await running.loginUrl(1);
      const client = await clientOf(url);
      await turn(client, 'mine', '使用者新問的');
      await until(() => sent().includes('使用者新問的'), '線上貼標');
      const admin = await adminOf(url);
      const release = endpoint.holdLabels(/一/u);
      expect(await admin.begin()).toBe(5);
      await until(() => sent().includes('一'), '補貼的第一條扣住');
      await turn(client, 'mine', '補貼途中問的');
      await until(() => sent().includes('補貼途中問的'), '新題不必等補貼');
      release();
      expect(await admin.ended()).toEqual({ ...EMPTY, labeled: 5 });
      expect(new Set(sent())).toEqual(
        new Set(['一', '二', '三', '四', '五', '使用者新問的', '補貼途中問的']),
      );
      // 出廠閒置要兩小時才收：這裡幾秒內就只剩使用者那一條。
      await vi.waitFor(async () => expect(await liveThreadsOf(running.home)).toEqual(['mine']), {
        timeout: 20_000,
        interval: 100,
      });
      const stats = await admin.send<UsageStatsReady>(USAGE_STATS_PATH);
      expect([stats.turns, stats.unlabeledTurns]).toEqual([7, 0]);
    }, 120_000);

    it.each([0, 3_000])(
      '停止後隔 %s 毫秒再開始：補貼開的行程做完照樣收',
      async (gap) => {
        const running = await boot({ a: ['一', '二'], b: ['三'] });
        const admin = await adminOf(await running.loginUrl(1));
        const release = endpoint.holdLabels(/一/u);
        await admin.begin();
        await until(() => sent().includes('一'), '扣住第一題');
        const { job } = await admin.send<LabelBackfillStatus>(LABEL_BACKFILL_PATH);
        await admin.send(LABEL_BACKFILL_PATH, { action: 'stop', id: job!.id });
        release();
        await new Promise((resolve) => setTimeout(resolve, gap));
        await admin.begin();
        expect(await admin.ended()).toEqual({ ...EMPTY, labeled: 3 });
        await vi.waitFor(async () => expect(await liveThreadsOf(running.home)).toEqual([]), {
          timeout: 12_000,
          interval: 100,
        });
      },
      60_000,
    );

    it('工作區換過的舊對話：馬上記成失敗，別條照做', async () => {
      const running = await start([], ROWS, seeding({ ok: ['好的'], old: ['搬過的'] }, 'old'), [], {
        composition,
        liveBaseUrl: endpoint.baseUrl,
        serveArgs: ['--workspace', tempDir('nx-ws-')],
      });
      const admin = await adminOf(await running.loginUrl(1));
      await admin.begin();
      const began = Date.now();
      expect(await admin.ended()).toEqual({ ...EMPTY, labeled: 1, failed: 1 });
      expect(Date.now() - began).toBeLessThan(20_000);
      expect(sent()).toEqual(['好的']);
    }, 90_000);

    it('做到一半整台停掉：重起接著做，做過的不再送；正在補的那條刪得掉', async () => {
      const first = await boot({ a: ['一', '二', '三'] });
      const admin = await adminOf(await first.loginUrl(1));
      const release = endpoint.holdLabels(/二/u);
      await admin.begin();
      await until(() => sent().includes('二'), '第二題扣住');
      signalPid(first.pid, 'SIGTERM');
      await new Promise((resolve) => first.child.once('exit', resolve));
      expect(sent()).toEqual(['一', '二']);

      const second = await boot({}, dirname(dirname(first.home)));
      const url = await second.loginUrl(1);
      await until(() => sent().length === 3, '重起之後接著做第二題');
      const again = await adminOf(url);
      const client = await clientOf(url);
      const began = Date.now();
      await client.threadDelete('a');
      expect(Date.now() - began).toBeLessThan(10_000);
      release();
      expect(await again.ended()).toEqual({ ...EMPTY, labeled: 1, deleted: 2 });
      expect(sent()).toEqual(['一', '二', '二']);
    }, 120_000);
  },
);
