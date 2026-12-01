import type { AgentModel } from '@nexus/core';

import { startCountingProxy } from '../../smoke/counting-proxy.js';
import { runL1Trial } from './run.js';
import type { L1ResultWriter, L1Trial, RunL1Options } from './run.js';
import type { L1Case } from './types.js';

export interface RunL1LiveOptions {
  readonly cases: readonly L1Case[];
  readonly samples: number;
  readonly approvedRequests: number;
  readonly upstream: string;
  readonly createModel: (baseUrl: string) => AgentModel;
  readonly writer: L1ResultWriter;
  readonly trial?: Pick<RunL1Options, 'recursionLimit' | 'deadlineMs'>;
  readonly log?: (line: string) => void;
}

export interface L1LiveOutcome {
  readonly written: number;
  readonly sent: number;
  readonly stoppedAt: number | undefined;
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
  const proxy = await startCountingProxy({
    upstream: options.upstream,
    cap: options.approvedRequests,
    onBlocked: () => stop.abort(),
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
  options.writer.finish({ approved: options.approvedRequests, sent, stoppedAt });
  return { written, sent, stoppedAt };
}
