import { readFileSync } from 'node:fs';

import type { AgentModel } from '@nexus/core';

import { startCountingProxy } from '../../smoke/counting-proxy.js';
import { shortHash } from '../result-file.js';
import { startDriverProcess } from './driver-process.js';
import type { DriverProcessOptions } from './driver-process.js';
import type { Tau2Domain } from './domains.js';
import { compositionBytes, composeTau2, measureTokens } from './measure.js';
import type { Sizes, Tau2Composition } from './measure.js';
import type { DomainDescription } from './protocol.js';
import { formatReport, parseResultFile, startResultFile, summarize } from './report.js';
import { runTau2Suite } from './suite.js';

export interface Tau2LiveOptions {
  readonly upstream: string;
  readonly approvedRequests: number;
  readonly apiKey: string;
  readonly createModel: (baseUrl: string) => AgentModel;
  readonly paths: Pick<DriverProcessOptions, 'python' | 'tau2Root'>;
  readonly spec: Tau2Domain;
  readonly domain: DomainDescription;
  readonly agentModel: string;
  readonly userModel: string;
  readonly taskSet: string;
  readonly taskIds: readonly string[];
  readonly samples: number;
  readonly seed: number;
  readonly withoutPolicySkill: boolean;
  readonly minIntervalMs: number;
  readonly outDir: string | undefined;
  readonly argv: readonly string[];
  readonly log: (message: string) => void;
}

export interface Tau2LiveOutcome {
  readonly path: string;
  readonly complete: boolean;
}

export function liveHeader(options: Tau2LiveOptions, composition: Tau2Composition, tokens: Sizes) {
  const { spec } = options;
  const retrieval = spec.envKwargs['retrieval_variant'];
  return {
    argv: options.argv,
    domain: spec.name,
    ...(retrieval === undefined ? {} : { retrieval }),
    agentModel: options.agentModel,
    userModel: options.userModel,
    taskSet: options.taskSet,
    taskIds: options.taskIds,
    samples: options.samples,
    seed: options.seed,
    withoutPolicySkill: options.withoutPolicySkill,
    systemPromptVersion: shortHash(composition.systemText),
    bytes: compositionBytes(composition),
    tokens,
  };
}

export async function runTau2Live(options: Tau2LiveOptions): Promise<Tau2LiveOutcome> {
  const { approvedRequests, apiKey, spec, domain, agentModel, userModel, taskIds, samples, seed } =
    options;
  const composition = await composeTau2(spec, domain, agentModel, options.withoutPolicySkill);
  const proxy = await startCountingProxy({
    upstream: options.upstream,
    cap: approvedRequests,
    minIntervalMs: options.minIntervalMs,
  });
  try {
    const tokens = await measureTokens(composition, {
      baseUrl: proxy.baseUrl,
      apiKey,
      model: agentModel,
    });
    const writer = startResultFile(options.outDir, liveHeader(options, composition, tokens));
    options.log(`核可 ${approvedRequests} 個 POST（出口硬擋）\n結果檔：${writer.path}（逐題寫入）`);
    let counted = proxy.forwardedPosts();
    const { stoppedByCap } = await runTau2Suite({
      taskIds,
      samples,
      spec,
      domain,
      seed,
      user: { model: userModel, apiBase: proxy.baseUrl },
      createModel: () => options.createModel(proxy.baseUrl),
      withoutPolicySkill: options.withoutPolicySkill,
      startDriver: () => startDriverProcess({ ...options.paths, apiKey }),
      overflowed: () => proxy.overflowed(),
      onTrial: (sample, trial) => {
        writer.append(sample, trial);
        const posts = proxy.forwardedPosts() - counted;
        counted += posts;
        const verdict = trial.pass === null ? '' : trial.pass ? ' 過' : ' 沒過';
        options.log(
          `第 ${sample} 次 題 ${trial.taskId}：${trial.status}${verdict}（${trial.seconds} 秒，POST ${posts}、其中 agent ${trial.modelCalls}，累計 ${counted}）${trial.failure === undefined ? '' : ` ${trial.failure}`}`,
        );
      },
    });
    writer.finish({ approvedRequests, sentRequests: proxy.forwardedPosts(), stoppedByCap });
    const result = parseResultFile(readFileSync(writer.path, 'utf8'));
    options.log(`\n${formatReport(result)}`);
    return {
      path: writer.path,
      complete: !stoppedByCap && summarize(result.trials).excluded === 0,
    };
  } finally {
    await proxy.close();
  }
}
