/**
 * 統計表接在真的 serve 上：從 wire 送訊息，從 `RunningServe.turnStats` 查。也驗對話行程那一側卡住時查詢照樣回得來。
 */

import { appendFileSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { join } from 'node:path';

import { appendDecision, uniformDecisions } from '@nexus/wire';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { approvalAt, foldTurn, serveClient } from '../fixtures.js';
import { FrontForwarder } from '../front-forward.js';
import { statsThreadsOverSocket } from '../front-wire.js';
import { HARNESS_HOME_ENV } from '../harness-home.js';
import { projectKey, sessionPathsIn } from '../jsonl-session-store.js';
import type { ScriptedTurn } from '../scripted-model.js';
import { startScriptedServe } from '../scripted-serve.js';
import { PROCESS_MODEL_UNDER_TEST, SERVE_TEST_TIMEOUT_MS } from '../serve-under-test.fixture.js';
import { useTempDirs } from '../temp-dirs.testkit.js';
import { CWD, LogScript, writeLog } from './turn-stats.fixture.js';
import { TurnStatsService } from './turn-stats.js';
import type { TurnStats, TurnStatsFilter, TurnStatsReady } from './turn-stats-query.js';

const { tempDir } = useTempDirs();
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function ready(stats: TurnStats, filter: TurnStatsFilter = {}): Promise<TurnStatsReady> {
  return vi.waitFor(
    async () => {
      const result = await stats.query({ filter, firstConversations: 100 });
      if (result.state !== 'ready') throw new Error(result.state);
      return result;
    },
    { timeout: 10_000, interval: 20 },
  );
}

const rows = async (stats: TurnStats) =>
  (await ready(stats)).rows.map((row) => [row.question, row.outcome]);

describe.skipIf(PROCESS_MODEL_UNDER_TEST === 'per-thread')('單行程的 serve', () => {
  it(
    '問完馬上查得到，不等批次寫入；停在核准點是還沒收尾，核准跑完是完成，重啟後直接送下一題是中斷',
    async () => {
      const gated: ScriptedTurn = {
        content: '我把這一筆寫進去。',
        toolCalls: [
          { name: 'submit_record', args: { file_path: '/visitors.csv', record: { 姓名: '阿明' } } },
        ],
      };
      const env = { [HARNESS_HOME_ENV]: tempDir('nx-stats-serve-') };
      const { running, close } = await startScriptedServe(
        [{ content: '第一個回答' }, gated, { content: '寫好了' }, gated],
        { optionalRows: true, env },
      );
      let closed = false;
      const closeFirst = async (): Promise<void> => {
        if (!closed) await close();
        closed = true;
      };
      cleanups.push(closeFirst);
      const stats = running.turnStats!;
      const client = await serveClient(running);
      const events = await client.openEvents('t');
      cleanups.push(async () => void (await events.return?.(undefined)));

      await client.runStart('t', '第一題');
      let state = await foldTurn(events);
      expect(await rows(stats)).toEqual([['第一題', 'completed']]);
      expect((await ready(stats, { keyword: '第一個回答' })).totals.turns).toBe(1);

      await client.runStart('t', '第二題');
      state = await foldTurn(events, state);
      expect((await rows(stats)).at(-1)).toEqual(['第二題', 'open']);

      const pending = approvalAt(state.pendings);
      await client.inputRespond('t', {
        namespace: [...pending.namespace],
        interrupt_id: pending.interruptId,
        response: uniformDecisions(pending, 'approve'),
      });
      state = await foldTurn(events, appendDecision(state, pending.interruptId, 'approve'));
      expect((await rows(stats)).at(-1)).toEqual(['第二題', 'completed']);

      await client.runStart('t', '第三題');
      await foldTurn(events, state);
      expect((await rows(stats)).at(-1)).toEqual(['第三題', 'open']);

      // 停在核准點時送的下一句會排隊；重啟之後沒有排隊的東西，直接送就蓋過去。
      await closeFirst();
      const second = await startScriptedServe([{ content: '第四個回答' }], {
        optionalRows: true,
        env,
      });
      cleanups.push(second.close);
      expect((await rows(second.running.turnStats!)).at(-1)).toEqual(['第三題', 'open']);
      const again = await serveClient(second.running);
      const more = await again.openEvents('t');
      await again.runStart('t', '第四題');
      await foldTurn(more);
      await more.return?.(undefined);
      expect(await rows(second.running.turnStats!)).toEqual([
        ['第一題', 'completed'],
        ['第二題', 'completed'],
        ['第三題', 'interrupted'],
        ['第四題', 'completed'],
      ]);
    },
    SERVE_TEST_TIMEOUT_MS,
  );
});

describe.skipIf(PROCESS_MODEL_UNDER_TEST === 'per-thread')('單行程的 serve，接線', () => {
  it('對話還開著、這一輪早就停了：日誌裡沒收尾的那一題是中斷，不因為對話開著就當在跑', async () => {
    const env = { [HARNESS_HOME_ENV]: tempDir('nx-stats-serve-') };
    const { running, close } = await startScriptedServe([{ content: '答' }], {
      optionalRows: true,
      env,
    });
    cleanups.push(close);
    const client = await serveClient(running);
    const events = await client.openEvents('t');
    cleanups.push(async () => void (await events.return?.(undefined)));
    await client.runStart('t', '第一題');
    await foldTurn(events);
    expect(await rows(running.turnStats!)).toEqual([['第一題', 'completed']]);
    const { log } = sessionPathsIn(
      join(env[HARNESS_HOME_ENV], 'sessions', projectKey(process.cwd())),
      't',
    );
    const seq = readFileSync(log, 'utf8').trimEnd().split('\n').length - 1;
    const data = { kind: 'message', text: '沒收尾的' };
    const lost = { type: 'turn/start', seq, time: Date.now() - 60_000, data };
    appendFileSync(log, `${JSON.stringify(lost)}\n`);
    expect(Object.fromEntries(await rows(running.turnStats!))).toEqual({
      第一題: 'completed',
      沒收尾的: 'interrupted',
    });
  });

  it('已刪除存放區與刪除紀錄接對地方：搬過去的標成已刪除，不見了的列跟著刪', async () => {
    const home = tempDir('nx-stats-serve-');
    const cwd = process.cwd();
    const key = projectKey(cwd);
    const write = (root: string, id: string): string => {
      const script = new LogScript();
      script.answered(id, '答');
      writeLog(join(home, root, key), id, script.events, { cwd });
      return sessionPathsIn(join(home, root, key), id).sessionDirectory;
    };
    write('sessions', 'live');
    const gone = write('sessions', 'gone');
    write('sessions-deleted', 'removed');
    const { running, close } = await startScriptedServe([{ content: '答' }], {
      optionalRows: true,
      env: { [HARNESS_HOME_ENV]: home },
    });
    cleanups.push(close);
    const stats = running.turnStats!;
    const listed = async () =>
      Object.fromEntries((await ready(stats)).rows.map((row) => [row.threadId, row.deleted]));
    expect(await listed()).toEqual({ live: false, gone: false, removed: true });
    rmSync(gone, { recursive: true });
    expect(await listed()).toEqual({ live: false, removed: true });
    expect((await ready(stats)).unreadable).toEqual([]);
  });

  it('關掉落盤的 serve：說得出是沒開落盤', async () => {
    const { running, close } = await startScriptedServe([{ content: '答' }], {
      optionalRows: true,
      env: { [HARNESS_HOME_ENV]: tempDir('nx-stats-serve-') },
      extraRows: '- id: session-persistence\n  disabled: true\n',
    });
    cleanups.push(close);
    expect(await running.turnStats!.query({ filter: {} })).toEqual({
      state: 'unavailable',
      reason: 'no-session-log',
    });
  });
});

describe('對話行程那一側', () => {
  const servers: Server[] = [];
  async function conversation(answer: boolean): Promise<string> {
    const socket = join(tempDir('nx-stats-sock-'), 's');
    const server = createServer((_, response) => {
      if (answer) response.writeHead(204).end();
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    return socket;
  }

  it('有一個不回應：查詢在 1.5 秒內回來，說有一個沒寫完；在跑沒有還不知道的當在跑', async () => {
    const sockets = new Map([
      ['ok', await conversation(true)],
      ['stuck', await conversation(false)],
    ]);
    const forwarder = new FrontForwarder();
    cleanups.push(async () => forwarder.close());
    const threads = statsThreadsOverSocket(
      { liveThreads: () => [...sockets.keys()], socketOf: (threadId) => sockets.get(threadId) },
      forwarder,
      (threadId) => (threadId === 'ok' ? false : undefined),
    );
    expect(threads.running()).toEqual(['stuck']);

    const home = tempDir('nx-stats-front-');
    const key = projectKey(CWD);
    const sessionsDir = join(home, 'sessions', key);
    for (const id of ['ok', 'stuck']) {
      const script = new LogScript();
      script.ask(`${id} 還沒答完`);
      writeLog(sessionsDir, id, script.events);
    }
    const stats = new TurnStatsService({
      table: {
        file: join(home, 'turn-stats.sqlite'),
        sessionsDir,
        deletedDir: join(home, 'sessions-deleted', key),
        deletionsFile: join(home, 'thread-deletions.json'),
        projectKey: key,
        cwd: CWD,
        timeZone: 'Asia/Taipei',
        title: { maxWords: 8, maxBytes: 80 },
      },
      timeZone: 'Asia/Taipei',
      threads,
      topics: async () => [],
      warn: () => {},
    });
    cleanups.push(() => stats.close());
    await ready(stats);
    const started = performance.now();
    const result = await ready(stats);
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(result.unflushed).toBe(1);
    expect(result.rows.map((row) => [row.threadId, row.outcome]).sort()).toEqual([
      ['ok', 'interrupted'],
      ['stuck', 'open'],
    ]);
  });
});
