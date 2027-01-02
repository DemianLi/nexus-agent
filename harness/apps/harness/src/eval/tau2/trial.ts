import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { AIMessage } from '@langchain/core/messages';
import type { BaseMessage } from '@langchain/core/messages';
import type { LLMResult } from '@langchain/core/outputs';
import type { AgentModel } from '@nexus/core';

import { redactMessage } from '../result-file.js';
import { classify } from '../compare.js';
import { openBenchmarkAgent, THREAD_ID } from '../assembly.js';
import { UsageTally } from '../runner.js';
import type { ModelCallRecord, TokenUsage } from '../runner.js';
import { toAgentInvocation } from '../../messages.js';
import { loadTau2Plugins, policySkillFiles } from './composition.js';
import { policySkillPath } from './domains.js';
import type { Tau2Domain } from './domains.js';
import { agentSideViolations, isZhTw, unconfirmedWrites, writeToolNames } from './metrics.js';
import type { DomainDescription, DriverMessage, Tau2Driver, UserSpec } from './protocol.js';
import { startToolServer, ToolGate } from './tool-server.js';

export const EMPTY_REPLY = '(no response)';

export interface Violations {
  readonly unconfirmedWrites: number;
  readonly textWithToolCall: number;
  readonly parallelToolCalls: number;
}

export function hasViolation(violations: Violations | null): boolean {
  if (violations === null) return false;
  return (
    violations.unconfirmedWrites > 0 ||
    violations.textWithToolCall > 0 ||
    violations.parallelToolCalls > 0
  );
}

export interface Tau2Trial {
  readonly taskId: string;
  readonly status: 'graded' | 'budget' | 'excluded';
  readonly pass: boolean | null;
  readonly terminationReason?: string;
  readonly dbMatch?: boolean | null;
  /** `null`：這個領域不適用。 */
  readonly violations: Violations | null;
  readonly replies: { readonly total: number; readonly nonZhTw: number; readonly empty: number };
  readonly readPolicy: boolean;
  readonly modelCalls: number;
  readonly usage?: TokenUsage;
  readonly seconds: number;
  readonly messages?: readonly unknown[];
  readonly failure?: string;
}

export interface Tau2TrialOptions {
  readonly driver: Tau2Driver;
  readonly spec: Tau2Domain;
  readonly domain: DomainDescription;
  readonly taskId: string;
  readonly seed: number;
  readonly user: UserSpec;
  readonly createModel: () => AgentModel;
  readonly withoutPolicySkill?: boolean;
  readonly deadlineMs?: number;
  readonly maxSteps?: number;
  readonly signal?: AbortSignal;
}

export const TAU2_MAX_STEPS = 200;
export const TAU2_DEADLINE_MS = 900_000;

class AgentSideTap extends BaseCallbackHandler {
  name = 'eval-tau2-agent-side';
  textWithToolCall = 0;
  parallelToolCalls = 0;
  readPolicy = false;

  constructor(private readonly spec: Tau2Domain) {
    super();
    this.awaitHandlers = true;
  }

  override handleLLMEnd(output: LLMResult): void {
    for (const generation of output.generations.flat()) {
      const message = (generation as { message?: BaseMessage }).message;
      if (message === undefined || !AIMessage.isInstance(message)) continue;
      const calls = message.tool_calls ?? [];
      const found = agentSideViolations(
        { text: message.text, toolNames: calls.map((call) => call.name) },
        `mcp__${this.spec.mcpServerName}__`,
      );
      if (found.textWithToolCall) this.textWithToolCall += 1;
      if (found.parallelToolCalls) this.parallelToolCalls += 1;
      for (const call of calls) {
        if (call.name === 'read_file' && call.args?.['file_path'] === policySkillPath(this.spec)) {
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

export async function runTau2Trial(options: Tau2TrialOptions): Promise<Tau2Trial> {
  const started = Date.now();
  const { driver, spec, domain, taskId } = options;
  const writeTools = spec.processViolations ? writeToolNames(domain.tools) : undefined;
  const gate = new ToolGate();
  const tap = new AgentSideTap(spec);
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
  let server: Awaited<ReturnType<typeof startToolServer>> | undefined;
  let running = false;
  let opened: Awaited<ReturnType<typeof openBenchmarkAgent>> | undefined;
  let turn: Promise<{ messages: BaseMessage[] }> | undefined;

  const summary = (messages: Parameters<typeof unconfirmedWrites>[0]) => ({
    taskId,
    violations:
      writeTools === undefined
        ? null
        : {
            unconfirmedWrites: unconfirmedWrites(messages, writeTools),
            textWithToolCall: tap.textWithToolCall,
            parallelToolCalls: tap.parallelToolCalls,
          },
    replies,
    readPolicy: tap.readPolicy,
    modelCalls: calls.length,
    ...(usage === undefined ? {} : { usage }),
    seconds: Number(((Date.now() - started) / 1000).toFixed(1)),
  });

  try {
    server = await startToolServer(domain.tools, () => gate, spec.mcpServerName);
    opened = await openBenchmarkAgent({
      model: options.createModel(),
      plugins: await loadTau2Plugins(spec, server.url),
      sharedFiles: policySkillFiles(spec, domain.policy, options.withoutPolicySkill === true),
    });
    const agent = opened.agent;
    const config = {
      callbacks: [tally, tap],
      configurable: { thread_id: THREAD_ID },
      signal,
    };

    driver.send({
      cmd: 'run',
      domain: spec.name,
      envKwargs: spec.envKwargs,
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
      opened.beginTurn(message.content);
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
          message = outcome;
          ended = true;
          call.resolve({ content: 'The conversation has ended.', isError: true });
        }
      }
    }
    running = false;
    const simulatorFailed = message.terminationReason === 'user_error';
    return {
      ...summary(message.messages),
      status: simulatorFailed ? 'excluded' : 'graded',
      pass: simulatorFailed ? null : message.reward === 1,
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
    await server?.close();
  }
}
