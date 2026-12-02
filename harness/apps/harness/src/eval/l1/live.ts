import type { AgentModel } from '@nexus/core';

import { startCountingProxy } from '../../smoke/counting-proxy.js';
import { runL1Trial } from './run.js';
import type { L1ResultWriter, L1Trial, RunL1Options } from './run.js';
import type { L1Case } from './types.js';
import { backoffPauseMs, lostToRateLimit } from './throttle.js';
import type { L1Throttle, L1ThrottleAccount } from './throttle.js';

export interface RunL1LiveOptions {
  readonly cases: readonly L1Case[];
  readonly samples: number;
  readonly approvedRequests: number;
  readonly upstream: string;
  readonly createModel: (baseUrl: string) => AgentModel;
  readonly writer: L1ResultWriter;
  readonly trial?: Pick<RunL1Options, 'recursionLimit' | 'deadlineMs' | 'plugins'>;
  readonly throttle?: L1Throttle;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly log?: (line: string) => void;
}

export interface L1LiveOutcome {
  readonly written: number;
  readonly sent: number;
  readonly stoppedAt: number | undefined;
  readonly throttle: L1ThrottleAccount;
}

function blockedTrial(trial: L1Trial, approved: number): L1Trial {
  return {
    caseId: trial.caseId,
    status: 'excluded',
    pass: null,
    failure: {
      reason: 'throttled',
      status: 429,
      message: `被請求數上限 ${approved} 擋下（出口不再轉出 POST），這一筆記成資料損失`,
    },
    seconds: trial.seconds,
    rounds: trial.rounds,
    toolCalls: trial.toolCalls,
    ...(trial.usage === undefined ? {} : { usage: trial.usage }),
  };
}

export async function runL1Live(options: RunL1LiveOptions): Promise<L1LiveOutcome> {
  const log = options.log ?? (() => undefined);
  const stop = new AbortController();
  const throttle = options.throttle ?? { minIntervalMs: 0, backoffInitialMs: 0, backoffMaxMs: 0 };
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let streak = 0;
  let pauses = 0;
  let pausedMs = 0;
  const proxy = await startCountingProxy({
    upstream: options.upstream,
    cap: options.approvedRequests,
    onBlocked: () => stop.abort(),
    minIntervalMs: throttle.minIntervalMs,
  });
  let written = 0;
  let stoppedAt: number | undefined;
  try {
    const createModel = () => options.createModel(proxy.baseUrl);
    outer: for (let sample = 0; sample < options.samples; sample += 1) {
      for (const testCase of options.cases) {
        const ran = await runL1Trial(testCase, {
          createModel,
          signal: stop.signal,
          ...options.trial,
        });
        const blocked = proxy.overflowed();
        const trial = blocked ? blockedTrial(ran, options.approvedRequests) : ran;
        options.writer.append(sample, trial);
        written += 1;
        const verdict =
          trial.pass === null ? `資料損失（${trial.failure?.reason}）` : trial.pass ? '過' : '沒過';
        log(
          `  · #${sample + 1} ${testCase.id} ${verdict} ${trial.seconds}s ${trial.rounds} 輪（累計 POST ${proxy.forwardedPosts()}／${options.approvedRequests}）`,
        );
        streak = !blocked && lostToRateLimit(trial) ? streak + 1 : 0;
        const pause = backoffPauseMs(throttle, streak);
        if (!blocked && pause > 0) {
          log(`  ⏸ 連續第 ${streak} 筆被 429 吃掉，暫停 ${pause} 毫秒再跑下一筆`);
          pauses += 1;
          pausedMs += pause;
          await sleep(pause);
        }
        if (blocked) {
          stoppedAt = written;
          log(
            `請求數上限 ${options.approvedRequests} 已用完，停在第 ${written} 筆（${testCase.id}），後面的題不再跑`,
          );
          break outer;
        }
      }
    }
  } finally {
    await proxy.close();
  }
  const sent = proxy.forwardedPosts();
  const account: L1ThrottleAccount = {
    minIntervalMs: throttle.minIntervalMs,
    intervalWaitedMs: proxy.intervalWaitedMs(),
    pauses,
    pausedMs,
  };
  options.writer.finish({ approved: options.approvedRequests, sent, stoppedAt, throttle: account });
  return { written, sent, stoppedAt, throttle: account };
}
