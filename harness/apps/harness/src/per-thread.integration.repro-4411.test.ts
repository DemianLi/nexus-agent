/**
 * 暫時（#4411 取證，送驗前還原）：反覆跑〈搜尋與 @ 會話候選只讀磁碟〉的情境。四條並行，時間到就收，印輪數與紅幾次。
 * 對話行程起了 10 秒還沒把 wire 的 socket 開出來，就把它每條執行緒停在哪裡印一次。
 */
import { readdirSync, readFileSync, readlinkSync } from 'node:fs';

import type { WireClient } from '@nexus/wire';
import { describe, expect, it } from 'vitest';

import { foldTurn } from './fixtures.js';
import { SERVE_TEST_PASSWORD } from './fixtures.js';
import { childrenRunning, SUPERVISOR, usePerThread } from './per-thread.fixture.js';
import type { Running } from './per-thread.fixture.js';
import { renderFailureReport } from './per-thread-failure-report.fixture.js';
import { SUPERVISOR_AUDIT_FILE } from './process-launcher.js';

const { start, clientOf } = usePerThread();
const BUDGET_MS = Number(process.env.REPRO_MS ?? 700_000);
const LANES = Number(process.env.REPRO_LANES ?? 4);
const SLOW_MS = 10_000;

const read = (path: string): string => {
  try {
    return readFileSync(path, 'utf8').trim();
  } catch (error) {
    return `<${(error as NodeJS.ErrnoException).code ?? 'ERR'}>`;
  }
};
const link = (path: string): string => {
  try {
    return readlinkSync(path);
  } catch {
    return '?';
  }
};
const list = (path: string): string[] => {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
};

function snapshot(pid: number): string {
  const root = `/proc/${String(pid)}`;
  const tasks = list(`${root}/task`).map((tid) => {
    const task = `${root}/task/${tid}`;
    const stat = read(`${task}/stat`);
    const f = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return `  ${tid} ${read(`${task}/comm`)} state=${f[0] ?? '?'} utime=${f[11] ?? '?'} stime=${f[12] ?? '?'} wchan=${read(`${task}/wchan`)} syscall=${read(`${task}/syscall`)}`;
  });
  const fds = list(`${root}/fd`).map((fd) => `${fd}→${link(`${root}/fd/${fd}`)}`);
  return [`load=${read('/proc/loadavg')}`, ...tasks, `  fd: ${fds.join(' ')}`].join('\n');
}

const argvOf = (pid: number): string[] => read(`/proc/${String(pid)}/cmdline`).split('\0');

/** 每半秒看一次子行程：起了多久才聽 `--socket`；超過 {@link SLOW_MS} 的印快照。 */
function watch(running: Running, lane: string, readyMs: number[]): () => void {
  const seen = new Map<number, { at: number; ready: boolean; shots: number }>();
  const timer = setInterval(() => {
    const sockets = read('/proc/net/unix');
    for (const pid of childrenRunning(running.pid, 'conversation-process')) {
      const entry = seen.get(pid) ?? { at: Date.now(), ready: false, shots: 0 };
      seen.set(pid, entry);
      if (entry.ready) continue;
      const argv = argvOf(pid);
      const socket = argv[argv.indexOf('--socket') + 1];
      const age = Date.now() - entry.at;
      if (socket !== undefined && socket !== '' && sockets.includes(socket)) {
        entry.ready = true;
        readyMs.push(age);
      } else if (age > SLOW_MS * (entry.shots + 1) && entry.shots < 2) {
        entry.shots += 1;
        console.log(
          `[4411] ${lane} 對話行程 ${String(pid)} 起了 ${String(age)} ms 還沒聽\n${snapshot(pid)}`,
        );
      }
    }
  }, 500);
  return () => clearInterval(timer);
}

async function scenario(client: WireClient): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    const threadId = `thread-lag-${String(i)}`;
    const downlink = new AbortController();
    const events = await client.openEvents(threadId, { signal: downlink.signal });
    await client.runStart(threadId, `問題 asked${String(i)}marker`);
    let done = false;
    const searching = (async () => {
      while (!done) {
        await client.searchThreads('replymarker');
        await client.sessionReferences('thread-lag-observer', '');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    })();
    await foldTurn(events).finally(() => {
      done = true;
    });
    await searching;
    downlink.abort();
  }
}

describe.skipIf(SUPERVISOR === undefined || process.arch !== 'arm64')('暫時：#4411 取證', () => {
  it(
    '反覆跑',
    async () => {
      const until = Date.now() + BUDGET_MS;
      const tally = { rounds: 0, fail: 0 };
      const readyMs: number[] = [];
      const reply = `回覆 replymarker ${'後面還在串'.repeat(10)}`;
      const lane = async (name: string): Promise<void> => {
        while (Date.now() < until) {
          const running = await start(
            [{ content: reply, tokenDelayMs: 20 }],
            `- id: thread-search\n  config:\n    openAt: startup\n`,
          );
          const unwatch = watch(running, name, readyMs);
          try {
            await scenario(await clientOf(await running.loginUrl(1)));
          } catch (error) {
            tally.fail += 1;
            console.log(
              `[4411] ${name} 紅：${String(error)}\n` +
                renderFailureReport({
                  logs: [running.log()],
                  audits: [read(`${running.home}/${SUPERVISOR_AUDIT_FILE}`)],
                  secrets: [SERVE_TEST_PASSWORD],
                }),
            );
          } finally {
            unwatch();
            tally.rounds += 1;
          }
          running.child.kill('SIGTERM');
          await new Promise((resolve) => running.child.once('exit', resolve));
        }
      };
      await Promise.all(Array.from({ length: LANES }, (_, i) => lane(`lane-${String(i)}`)));
      const sorted = readyMs.sort((a, b) => a - b);
      console.log(
        `[4411] arch=${process.arch} lanes=${String(LANES)} rounds=${String(tally.rounds)} fail=${String(tally.fail)} ` +
          `對話行程起動 ${String(sorted.length)} 次，中位 ${String(sorted[sorted.length >> 1])} ms、最大 ${String(sorted.at(-1))} ms`,
      );
      // 紅幾次看上面那行；這裡不紅，免得把每一輪的日誌都印一遍。
      expect(tally.rounds).toBeGreaterThan(0);
    },
    BUDGET_MS + 60_000,
  );
});
