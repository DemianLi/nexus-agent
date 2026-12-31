/**
 * per-thread 整合測試：葉子（對話行程）在 `write_file` 寫到一半時被殺，下一句續接時把那次呼叫標成結果不明、那一輪標成中斷，不重做（#4315）。
 * 日誌由組合行程寫。怎麼起、什麼時候跳過見 `per-thread.fixture.ts`；停在寫檔途中靠 `interrupted-write-probe.mjs`。
 *
 * 期望的句子、碼與事件名都是手寫的字面值，不從 `@nexus/core` 引入。
 */

import { existsSync, readdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { signalPid } from '@nexus/core/src/test-pids.fixture.js';
import { describe, expect, it, onTestFinished } from 'vitest';

import { wireTextOf } from './fixtures.js';
import { HARNESS_CACHE_DIR_NAME, HARNESS_HOME_ENV, harnessSessionsDir } from './harness-home.js';
import { projectKey, sessionPathsIn } from './jsonl-session-store.js';
import { fakeEndpoint, isMainCall, mainOnly } from './log-derived-history.fixture.js';
import {
  childrenRunning,
  COMPOSITION,
  exitRecord,
  liveThreadsOf,
  replies,
  settled,
  SUPERVISOR,
  turn,
  usePerThread,
  WARM,
} from './per-thread.fixture.js';

const THREAD = 'thread-interrupted-write';
const CALL_ID = 'call-write';
const TARGET = 'report.txt';
const CONTENT = '第一行\n第二行\n';
const LOOPS = ['langgraph', 'native'] as const;

type Cut = 'before' | 'after';

interface LoggedEvent {
  readonly type: string;
  readonly seq: number;
  readonly data: {
    readonly callId?: string;
    readonly name?: string;
    readonly isError?: boolean;
    readonly error?: { readonly code?: string };
    readonly reason?: { readonly kind?: string };
  };
}

const { temps, start, clientOf } = usePerThread();

describe.skipIf(SUPERVISOR === undefined || COMPOSITION === undefined)(
  'per-thread：葉子在 write_file 途中被殺',
  () => {
    /** 起一台帶組合行程的 serve，模型第 0 次主呼叫叫 `write_file`，之後回「第 k 次回覆」；給了 `cut` 就帶探針。 */
    async function serveWriting(loop: (typeof LOOPS)[number], cut?: Cut) {
      const dir = await mkdtemp(join(tmpdir(), 'nexus-interrupted-write-'));
      temps.trackTemp(dir);
      const workspace = join(dir, 'workspace');
      await mkdir(workspace);
      const model = await fakeEndpoint(
        mainOnly((k) =>
          k === 0
            ? {
                tools: [
                  {
                    id: CALL_ID,
                    name: 'write_file',
                    args: { file_path: `/${TARGET}`, content: CONTENT },
                  },
                ],
              }
            : { content: `第 ${String(k)} 次回覆` },
        ),
        true,
      );
      onTestFinished(() => model.close());

      let marker = '';
      const probe = new URL('./interrupted-write-probe.mjs', import.meta.url);
      if (cut !== undefined) {
        marker = join(dir, 'home', 'harness-home', HARNESS_CACHE_DIR_NAME, 'interrupted-write');
        probe.search = new URLSearchParams({ target: TARGET, marker, cut }).toString();
      }
      const running = await start([], '', undefined, [], {
        dir,
        composition: true,
        liveBaseUrl: model.baseURL,
        serveArgs: ['--workspace', workspace, '--agent-loop', loop],
        nodeArgs: cut === undefined ? [] : ['--import', probe.href],
      });
      const paths = sessionPathsIn(
        join(harnessSessionsDir({ [HARNESS_HOME_ENV]: running.home }), projectKey(dir)),
        THREAD,
      );
      /** 磁碟上那份日誌寫完整的每一行，第一行是 header。 */
      const lines = (): unknown[] =>
        readFileSync(paths.log, 'utf8')
          .split('\n')
          .slice(0, -1)
          .map((line) => JSON.parse(line) as unknown);
      return {
        running,
        model,
        client: await clientOf(await running.loginUrl(1)),
        lock: join(paths.sessionDirectory, 'session.lock'),
        events: () => lines().slice(1) as LoggedEvent[],
        target: () => join((lines()[0] as { workspaceRoot: string }).workspaceRoot, TARGET),
        marks: () => (existsSync(marker) ? readFileSync(marker, 'utf8') : ''),
      };
    }

    const holds = (pid: number, path: string): boolean =>
      readdirSync(`/proc/${String(pid)}/fd`).some((fd) => {
        try {
          return readlinkSync(`/proc/${String(pid)}/fd/${fd}`) === path;
        } catch {
          return false;
        }
      });

    const ofCall = (events: readonly LoggedEvent[], type: string): LoggedEvent[] =>
      events.filter((event) => event.type === type && event.data.callId === CALL_ID);

    describe.each(LOOPS)('--agent-loop %s', (loop) => {
      it.each([
        ['rename 之前', 'before'],
        ['rename 之後、還沒回報', 'after'],
      ] as const)(
        '停在 %s被殺：續接後日誌標結果不明與中斷，不重做',
        async (_label, cut) => {
          const { running, model, client, lock, events, target, marks } = await serveWriting(
            loop,
            cut,
          );
          const supervisor = running.pid;
          const [leaf] = await settled(supervisor, 'conversation-process', WARM);

          const downlink = new AbortController();
          await client.openEvents(THREAD, { signal: downlink.signal });
          await client.runStart(THREAD, '把報告寫成檔');
          await expect.poll(marks, { timeout: 60_000 }).toBe(`${cut}\n`);

          const file = target();
          expect(existsSync(file) ? readFileSync(file, 'utf8') : undefined).toBe(
            cut === 'before' ? undefined : CONTENT,
          );
          expect(ofCall(events(), 'tool/call').map((event) => event.data.name)).toEqual([
            'write_file',
          ]);
          expect(ofCall(events(), 'tool/result')).toEqual([]);
          const holding = (entry: string): number[] =>
            childrenRunning(supervisor, entry).filter((pid) => holds(pid, lock));
          expect(holding('nexus-composition')).toHaveLength(1);
          expect(holding('conversation-process')).toEqual([]);

          // 前台收到 `down` 會了結這條 thread 所有在等的 `ensure`，所以下一句要等前台處理過舊葉子的 `down`。
          await expect
            .poll(() => liveThreadsOf(running.home), { timeout: 30_000 })
            .toEqual([THREAD]);
          expect(signalPid(leaf!, 'SIGKILL')).toBe(true);
          await expect.poll(() => liveThreadsOf(running.home), { timeout: 30_000 }).toEqual([]);
          expect(exitRecord(running.home, (record) => record.pid === leaf)).toMatchObject({
            role: 'conversation',
            thread: THREAD,
            signal: 9,
          });
          downlink.abort();
          // 之後再出現就是續接重做了。
          rmSync(file, { force: true });

          expect(replies(await turn(client, THREAD, '寫好了嗎'))).toEqual(['第 1 次回覆']);
          await expect
            .poll(() => events().filter((event) => event.type === 'turn/end').length, {
              timeout: 30_000,
            })
            .toBe(2);

          const logged = events();
          expect(logged.map((event) => event.seq)).toEqual(logged.map((_, index) => index));
          expect(ofCall(logged, 'tool/call')).toHaveLength(1);
          const results = ofCall(logged, 'tool/result');
          expect(results).toHaveLength(1);
          expect(results[0]!.data).toMatchObject({
            isError: true,
            error: { code: 'TOOL_OUTCOME_UNKNOWN' },
          });
          const afterResult = logged.slice(results[0]!.seq + 1);
          const nextTurn = afterResult.findIndex((event) => event.type === 'turn/start');
          expect(nextTurn).toBeGreaterThan(0);
          expect(
            afterResult
              .slice(0, nextTurn)
              .filter((event) => event.type === 'turn/end')
              .map((event) => event.data.reason?.kind),
          ).toEqual(['interrupted']);

          const resumed = model.bodies.filter(isMainCall).at(-1)!;
          expect(wireTextOf(resumed.messages.at(-1)!)).toContain('寫好了嗎');
          const toolTexts = resumed.messages
            .filter((message) => message.role === 'tool')
            .map(wireTextOf);
          expect(toolTexts).toHaveLength(1);
          expect(toolTexts[0]).toContain('Its outcome is unknown.');
          expect(toolTexts[0]).not.toContain('before the Harness recorded it as started');

          expect(marks()).toBe(`${cut}\n`);
          expect(existsSync(file)).toBe(false);
        },
        240_000,
      );

      it('對照：不攔也不殺，同一輪寫得出檔案', async () => {
        const { client, events, target } = await serveWriting(loop);
        expect(replies(await turn(client, THREAD, '把報告寫成檔'))).toContain('第 1 次回覆');
        expect(readFileSync(target(), 'utf8')).toBe(CONTENT);
        await expect
          .poll(() => ofCall(events(), 'tool/result').map((event) => event.data.isError ?? false))
          .toEqual([false]);
      }, 240_000);
    });
  },
);
