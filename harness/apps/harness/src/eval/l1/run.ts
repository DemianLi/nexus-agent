import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { AgentModel, PluginEntry } from '@nexus/core';

import { classify, EVAL_DEADLINE_MS, EVAL_RECURSION_LIMIT } from '../compare.js';
import { defaultResultDir, readGitProvenance, redactMessage, shortHash } from '../result-file.js';
import type { EvalProvenance } from '../result-file.js';
import type { FailureReason } from '../compare.js';
import { runBenchmarkCase } from '../runner.js';
import type { BenchmarkCase } from '../dataset.js';
import type { TokenUsage } from '../runner.js';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { AIMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type { LLMResult } from '@langchain/core/outputs';
import { CompositionProbe, verifyComposition } from './composition.js';
import { gradeTrial } from './grade.js';
import type { L1Case, L1Check, L1Observation } from './types.js';
import type { L1ThrottleAccount } from './throttle.js';
import { stableStringify } from '../../stable-stringify.js';

export interface L1Trial {
  readonly caseId: string;
  /** `graded`：判完了；`budget`：被上限切掉，算沒完成；`excluded`：資料損失。 */
  readonly status: 'graded' | 'budget' | 'excluded';
  /** 過不過；資料損失是 `null`。 */
  readonly pass: boolean | null;
  readonly checks?: readonly L1Check[];
  readonly observation?: Pick<L1Observation, 'toolCalls' | 'finalText'>;
  readonly failure?: {
    readonly reason: FailureReason;
    readonly message: string;
    readonly status?: number;
  };
  readonly seconds: number;
  /** 模型呼叫次數（含工具回合之間的每一次）。 */
  readonly rounds: number;
  readonly toolCalls: number;
  /** 全程輸入加輸出 token；沒回報是 `undefined`，不是零。 */
  readonly usage?: TokenUsage;
  /** 第一次請求的常駐量：系統提示詞與工具 schema 位元組，對帳沒過時 `problems` 非空。 */
  readonly composition?: {
    readonly systemBytes: number;
    readonly toolBytes: number;
    readonly problems: readonly string[];
  };
}

export class ToolCallTap extends BaseCallbackHandler {
  name = 'eval-l1-tool-call-tap';
  readonly calls: { name: string; args: Record<string, unknown> }[] = [];

  constructor() {
    super();
    this.awaitHandlers = true;
  }

  override handleLLMEnd(output: LLMResult): void {
    for (const generation of output.generations.flat()) {
      const message = (generation as { message?: BaseMessage }).message;
      if (message === undefined || !AIMessage.isInstance(message)) continue;
      for (const call of message.tool_calls ?? []) {
        this.calls.push({ name: call.name, args: call.args ?? {} });
      }
    }
  }
}

export interface RunL1Options {
  readonly createModel: () => AgentModel;
  readonly recursionLimit?: number;
  /** 毫秒；`0` 不設。 */
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
  /** 每個 trial 造一份插件清單；省略即 serve 的出貨清單（實驗用，例如 `--lazy-schema`）。 */
  readonly plugins?: () => Promise<readonly PluginEntry[]>;
}

function asBenchmarkCase(testCase: L1Case): BenchmarkCase {
  return { id: testCase.id, prompt: testCase.prompt, expected: { toolCalls: [] } };
}

function secondsSince(started: number): number {
  return Number(((Date.now() - started) / 1000).toFixed(1));
}

/** 跑一次並判分。**不拋**：失敗都收成 {@link L1Trial}。 */
export async function runL1Trial(testCase: L1Case, options: RunL1Options): Promise<L1Trial> {
  const started = Date.now();
  const deadlineMs = options.deadlineMs ?? EVAL_DEADLINE_MS;
  const deadline = deadlineMs > 0 ? AbortSignal.timeout(deadlineMs) : undefined;
  const stop =
    options.signal === undefined
      ? deadline
      : deadline === undefined
        ? options.signal
        : AbortSignal.any([deadline, options.signal]);
  let spent: TokenUsage | undefined;
  const model = options.createModel();
  const bound = model as unknown as { boundTools?: readonly unknown[] };
  const probe = new CompositionProbe(
    bound.boundTools === undefined ? undefined : () => bound.boundTools ?? [],
  );
  const tap = new ToolCallTap();
  const calls: import('../runner.js').ModelCallRecord[] = [];
  const common = (): Pick<L1Trial, 'rounds' | 'composition'> => {
    const first = probe.first;
    return {
      rounds: calls.length,
      ...(first === undefined
        ? {}
        : {
            composition: {
              systemBytes: Buffer.byteLength(first.systemText, 'utf8'),
              toolBytes: first.toolsArrayBytes,
              problems: verifyComposition(first, probe.unmatchedSources),
            },
          }),
    };
  };
  try {
    const run = await runBenchmarkCase(asBenchmarkCase(testCase), {
      model,
      ...(options.plugins === undefined ? {} : { plugins: await options.plugins() }),
      recursionLimit: options.recursionLimit ?? EVAL_RECURSION_LIMIT,
      calls,
      snapshotFiles: true,
      callbacks: [probe, tap],
      onUsage: (usage) => {
        spent = {
          inputTokens: (spent?.inputTokens ?? 0) + usage.inputTokens,
          outputTokens: (spent?.outputTokens ?? 0) + usage.outputTokens,
          totalTokens: (spent?.totalTokens ?? 0) + usage.totalTokens,
        };
      },
      ...(testCase.seedFiles === undefined ? {} : { seedFiles: testCase.seedFiles }),
      ...(stop === undefined ? {} : { signal: stop }),
    });
    const verdict = gradeTrial(testCase, {
      toolCalls: run.toolCalls,
      finalText: run.finalText,
      files: run.files ?? {},
    });
    return {
      caseId: testCase.id,
      status: 'graded',
      pass: verdict.pass,
      checks: verdict.checks,
      observation: {
        toolCalls: tap.calls,
        finalText: run.finalText,
      },
      seconds: secondsSince(started),
      toolCalls: run.toolCalls.length,
      ...(run.usage === undefined
        ? spent === undefined
          ? {}
          : { usage: spent }
        : { usage: run.usage }),
      ...common(),
    };
  } catch (error) {
    const message = redactMessage(error instanceof Error ? error.message : String(error));
    const base = {
      caseId: testCase.id,
      seconds: secondsSince(started),
      toolCalls: tap.calls.length,
      ...(spent === undefined ? {} : { usage: spent }),
      observation: { toolCalls: tap.calls, finalText: '' },
      ...common(),
    };
    if (deadline?.aborted === true) {
      return {
        ...base,
        status: 'budget',
        pass: false,
        failure: { reason: 'budget', message: `超過單次執行的時間預算 ${deadlineMs / 1000} 秒` },
      };
    }
    const { reason, status } = classify(error);
    if (reason === 'budget') {
      return { ...base, status: 'budget', pass: false, failure: { reason, message } };
    }
    return {
      ...base,
      status: 'excluded',
      pass: null,
      failure: { reason, message, ...(status === undefined ? {} : { status }) },
    };
  }
}

export const L1_RESULT_FORMAT_VERSION = 1;

export interface L1Header {
  readonly type: 'header';
  readonly formatVersion: typeof L1_RESULT_FORMAT_VERSION;
  readonly tool: 'eval:l1';
  readonly startedAt: string;
  readonly argv: readonly string[];
  readonly provenance: EvalProvenance;
  readonly dataset: { readonly version: string; readonly caseIds: readonly string[] };
  readonly settings: {
    readonly modelId: string;
    readonly samples: number;
    readonly recursionLimit: number;
    readonly deadlineMs: number;
    readonly systemPromptVersion: string;
  };
  /** 常駐量（出貨組裝，離線量）：系統提示詞與工具 schema 位元組。 */
  readonly composition: { readonly systemBytes: number; readonly toolBytes: number };
}

interface TrialLine extends L1Trial {
  readonly type: 'trial';
  readonly sample: number;
}

export function l1DatasetVersion(cases: readonly L1Case[]): string {
  const text = stableStringify(
    JSON.parse(
      JSON.stringify(cases, (_key, value: unknown) =>
        typeof value === 'function' ? '[fn]' : value,
      ),
    ),
  );
  return shortHash(text);
}

export interface L1ResultWriter {
  readonly path: string;
  append(sample: number, trial: L1Trial): void;
  finish(requests?: L1RequestAccount): number;
}

export interface L1RequestAccount {
  readonly approved: number;
  readonly sent: number;
  readonly stoppedAt: number | undefined;
  readonly throttle?: L1ThrottleAccount;
}

export function startL1ResultFile(
  dir: string | undefined,
  header: Omit<L1Header, 'type' | 'formatVersion' | 'tool' | 'startedAt' | 'provenance'> & {
    readonly argv: readonly string[];
  },
): L1ResultWriter {
  const resolved = dir ?? defaultResultDir();
  mkdirSync(resolved, { recursive: true });
  const startedAt = new Date();
  const stamp = startedAt.toISOString().replace(/[:.]/g, '-');
  // session-file-exempt: eval:l1 結果檔，不是會話日誌。
  const path = join(resolved, `l1-${stamp}.jsonl`);
  const full: L1Header = {
    type: 'header',
    formatVersion: L1_RESULT_FORMAT_VERSION,
    tool: 'eval:l1',
    startedAt: startedAt.toISOString(),
    provenance: readGitProvenance(),
    ...header,
  };
  writeFileSync(path, `${JSON.stringify(full)}\n`, { flag: 'wx' });
  let count = 0;
  return {
    path,
    append(sample, trial) {
      appendFileSync(path, `${JSON.stringify({ type: 'trial', sample, ...trial })}\n`);
      count += 1;
    },
    finish(requests) {
      appendFileSync(
        path,
        `${JSON.stringify({ type: 'footer', finishedAt: new Date().toISOString(), trials: count, ...(requests === undefined ? {} : { requests }) })}\n`,
      );
      return count;
    },
  };
}

export interface ParsedL1Result {
  readonly header: L1Header;
  readonly trials: readonly (L1Trial & { readonly sample: number })[];
  readonly complete: boolean;
  readonly requests?: L1RequestAccount;
}

/** 解析結果檔；第一行不是認得的 header 或版號不同就拋。 */
export function parseL1ResultFile(text: string): ParsedL1Result {
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  const [first, ...rest] = lines;
  if (first === undefined) throw new Error('結果檔是空的');
  const header = JSON.parse(first) as Partial<L1Header>;
  if (header.type !== 'header' || header.tool !== 'eval:l1')
    throw new Error('不是 eval:l1 的結果檔');
  if (header.formatVersion !== L1_RESULT_FORMAT_VERSION) {
    throw new Error(
      `結果檔格式版號是 ${String(header.formatVersion)}，這份程式只認得 ${L1_RESULT_FORMAT_VERSION}`,
    );
  }
  const trials: (L1Trial & { sample: number })[] = [];
  let footer: { trials: number; requests?: L1RequestAccount } | undefined;
  for (const line of rest) {
    const parsed = JSON.parse(line) as
      TrialLine | { type: 'footer'; trials: number; requests?: L1RequestAccount };
    if (parsed.type === 'trial') {
      const { type: _type, ...trial } = parsed;
      trials.push(trial);
    } else if (parsed.type === 'footer') footer = parsed;
    else throw new Error(`結果檔有認不得的一行：${line.slice(0, 60)}`);
  }
  const requests = footer?.requests;
  return {
    header: header as L1Header,
    trials,
    complete: footer?.trials === trials.length && requests?.stoppedAt === undefined,
    ...(requests === undefined ? {} : { requests }),
  };
}
