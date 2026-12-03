/**
 * 跑一題：τ² 的 orchestrator 在子行程裡驅動對話，nexus harness 在這裡當 agent。
 *
 * 每則使用者的話是 nexus 的一輪。這一輪裡模型每呼叫一支領域工具，就交一步給 τ²、拿它的環境算出的結果回給模型；
 * 輪末的文字是給使用者的回覆。
 */
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { AIMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type { LLMResult } from '@langchain/core/outputs';
import type { AgentModel } from '@nexus/core';

import { redactMessage } from '../result-file.js';
import { classify } from '../compare.js';
import { openBenchmarkAgent } from '../assembly.js';
import { UsageTally } from '../runner.js';
import type { ModelCallRecord, TokenUsage } from '../runner.js';
import { CompositionProbe } from '../l1/composition.js';
import type { CompositionProbeResult } from '../l1/composition.js';
import { toAgentInvocation } from '../../messages.js';
import {
  loadTau2Plugins,
  MCP_SERVER_NAME,
  POLICY_SKILL_FILE,
  POLICY_SKILL_PATH,
  policySkillText,
} from './composition.js';
import { isZhTw, unconfirmedWrites } from './metrics.js';
import type { DomainDescription, DriverMessage, Tau2Driver, UserSpec } from './protocol.js';
import { startToolServer, ToolGate } from './tool-server.js';

export const EMPTY_REPLY = '(no response)';

export interface Violations {
  readonly unconfirmedWrites: number;
  readonly textWithToolCall: number;
  readonly parallelToolCalls: number;
}

export function hasViolation(violations: Violations): boolean {
  return (
    violations.unconfirmedWrites > 0 ||
    violations.textWithToolCall > 0 ||
    violations.parallelToolCalls > 0
  );
}

export interface Tau2Trial {
  readonly taskId: string;
  /** `graded`：τ² 判完了；`budget`：被迴圈或時間上限切掉，算沒完成；`excluded`：資料損失。 */
  readonly status: 'graded' | 'budget' | 'excluded';
  readonly pass: boolean | null;
  readonly terminationReason?: string;
  readonly dbMatch?: boolean | null;
  readonly violations: Violations;
  readonly replies: { readonly total: number; readonly nonZhTw: number; readonly empty: number };
  /** 讀過政策 skill 的檔。 */
  readonly readPolicy: boolean;
  readonly modelCalls: number;
  readonly usage?: TokenUsage;
  readonly seconds: number;
  readonly messages?: readonly unknown[];
  readonly failure?: string;
  readonly composition?: CompositionProbeResult;
}

export interface Tau2TrialOptions {
  readonly driver: Tau2Driver;
  readonly domain: DomainDescription;
  readonly taskId: string;
  readonly seed: number;
  readonly user: UserSpec;
  readonly createModel: () => AgentModel;
  /** 突變用：不放政策 skill。 */
  readonly withoutPolicySkill?: boolean;
  /** 整題的時間上限（毫秒）。 */
  readonly deadlineMs?: number;
  readonly maxSteps?: number;
  readonly signal?: AbortSignal;
}

export const TAU2_MAX_STEPS = 200;
export const TAU2_DEADLINE_MS = 900_000;

/** 數模型那一側看得到的兩種違規，順便記有沒有讀政策。 */
class AgentSideTap extends BaseCallbackHandler {
  name = 'eval-tau2-agent-side';
  textWithToolCall = 0;
  parallelToolCalls = 0;
  readPolicy = false;

  constructor() {
    super();
    this.awaitHandlers = true;
  }

  override handleLLMEnd(output: LLMResult): void {
    for (const generation of output.generations.flat()) {
      const message = (generation as { message?: BaseMessage }).message;
      if (message === undefined || !AIMessage.isInstance(message)) continue;
      const calls = message.tool_calls ?? [];
      const domain = calls.filter((call) => call.name.startsWith(`mcp__${MCP_SERVER_NAME}__`));
      if (domain.length > 0 && message.text.trim() !== '') this.textWithToolCall += 1;
      if (domain.length > 1) this.parallelToolCalls += 1;
      for (const call of calls) {
        if (call.name === 'read_file' && call.args?.['file_path'] === POLICY_SKILL_PATH) {
          this.readPolicy = true;
        }
      }
    }
  }
}

function lastText(messages: readonly BaseMessage[]): string {
  const last = messages.at(-1);
  return last !== undefined && AIMessage.isInstance(last) ? last.text.trim() : '';
}

class DriverFailed extends Error {}

function expectStep(message: DriverMessage): Exclude<DriverMessage, { type: 'error' }> {
  if (message.type === 'error') throw new DriverFailed(message.message);
  return message;
}

/** 跑一題。**不拋**：失敗都收成 {@link Tau2Trial}。 */
export async function runTau2Trial(options: Tau2TrialOptions): Promise<Tau2Trial> {
  const started = Date.now();
  const { driver, domain, taskId } = options;
  const gate = new ToolGate();
  const tap = new AgentSideTap();
  const probe = new CompositionProbe();
  const calls: ModelCallRecord[] = [];
  let usage: TokenUsage | undefined;
  const tally = new UsageTally((spent) => {
    usage = {
      inputTokens: (usage?.inputTokens ?? 0) + spent.inputTokens,
      outputTokens: (usage?.outputTokens ?? 0) + spent.outputTokens,
      totalTokens: (usage?.totalTokens ?? 0) + spent.totalTokens,
    };
  }, calls);
  const deadline = AbortSignal.timeout(options.deadlineMs ?? TAU2_DEADLINE_MS);
  const turnStop = new AbortController();
  const signal = AbortSignal.any([
    deadline,
    turnStop.signal,
    ...(options.signal === undefined ? [] : [options.signal]),
  ]);
  const replies = { total: 0, nonZhTw: 0, empty: 0 };
  const server = await startToolServer(domain.tools, () => gate);
  let running = false;
  let opened: Awaited<ReturnType<typeof openBenchmarkAgent>> | undefined;
  let turn: Promise<{ messages: BaseMessage[] }> | undefined;

  const summary = (messages: Parameters<typeof unconfirmedWrites>[0]) => ({
    taskId,
    violations: {
      unconfirmedWrites: unconfirmedWrites(messages),
      textWithToolCall: tap.textWithToolCall,
      parallelToolCalls: tap.parallelToolCalls,
    },
    replies,
    readPolicy: tap.readPolicy,
    modelCalls: calls.length,
    ...(usage === undefined ? {} : { usage }),
    seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
    ...(probe.first === undefined ? {} : { composition: probe.first }),
  });

  try {
    opened = await openBenchmarkAgent({
      model: options.createModel(),
      plugins: await loadTau2Plugins(server.url),
      ...(options.withoutPolicySkill === true
        ? {}
        : { sharedFiles: { [POLICY_SKILL_FILE]: policySkillText(domain.policy) } }),
    });
    const agent = opened.agent;
    const config = {
      callbacks: [tally, tap, probe],
      configurable: { thread_id: `tau2-${taskId}` },
      signal,
    };

    driver.send({
      cmd: 'run',
      taskId,
      seed: options.seed,
      maxSteps: options.maxSteps ?? TAU2_MAX_STEPS,
      user: options.user,
    });
    running = true;

    let nextCall = gate.next();
    let message = expectStep(await driver.next());
    while (message.type !== 'end') {
      if (message.type !== 'user') {
        throw new Error(`協定錯位：這時候應該是 user 或 end，收到 ${message.type}`);
      }
      turn = agent.invoke(toAgentInvocation(message.content), config) as Promise<{
        messages: BaseMessage[];
      }>;
      let ended = false;
      while (!ended) {
        const step = await Promise.race([
          nextCall.then((call) => ({ call })),
          turn.then((result) => ({ result })),
        ]);
        if ('result' in step) {
          const text = lastText(step.result.messages);
          replies.total += 1;
          if (text === '') replies.empty += 1;
          else if (!isZhTw(text)) replies.nonZhTw += 1;
          driver.send({ cmd: 'reply', content: text === '' ? EMPTY_REPLY : text });
          message = expectStep(await driver.next());
          ended = true;
          continue;
        }
        nextCall = gate.next();
        const { call } = step;
        driver.send({ cmd: 'tool_call', name: call.name, arguments: call.arguments });
        const outcome = expectStep(await driver.next());
        if (outcome.type === 'tool_result') {
          call.resolve({ content: outcome.content, isError: outcome.error });
        } else {
          // τ² 在模型這一輪還沒收尾時就結束了（步數或錯誤上限）。
          message = outcome;
          ended = true;
          call.resolve({ content: 'The conversation has ended.', isError: true });
        }
      }
    }
    running = false;
    return {
      ...summary(message.messages),
      status: 'graded',
      pass: message.reward === 1,
      terminationReason: message.terminationReason,
      dbMatch: message.dbMatch,
      messages: message.messages,
    };
  } catch (error) {
    const failure = redactMessage(error instanceof Error ? error.message : String(error));
    if (running && !(error instanceof DriverFailed)) {
      driver.send({ cmd: 'abort' });
      await driver.next().catch(() => undefined);
    }
    const budget =
      deadline.aborted || (!(error instanceof DriverFailed) && classify(error).reason === 'budget');
    return {
      ...summary([]),
      status: budget ? 'budget' : 'excluded',
      pass: budget ? false : null,
      failure,
    };
  } finally {
    turnStop.abort();
    gate.close();
    await turn?.catch(() => undefined);
    await opened?.dispose();
    await server.close();
  }
}
